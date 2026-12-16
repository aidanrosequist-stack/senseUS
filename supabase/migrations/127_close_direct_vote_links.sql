-- senseUS: close the remaining direct links between votes and accounts
--
-- Follow-up to the vote pseudonymization work (117-125), from a security
-- review (2026-12-16). Votes carry only voter_key, but a copy of the
-- database could still connect them to accounts in one step:
--
--   1. Exact timestamps. cast_vote stamped profiles.last_vote_at and the
--      vote with the same now(), so matching them linked each account to
--      its voter_key. The one-second cooldown now lives in
--      vote_cooldowns, keyed by voter_key (no account on it), and
--      profiles.last_vote_at is dropped. Profiles keep only
--      last_vote_week (the Monday of the week of the latest vote), for
--      the admin broadcast's "active" audience. The admin dashboard's
--      active counts come from admin_active_voter_counts(), which counts
--      distinct voter_keys in the votes table and needs no account.
--   2. integrity_weight_at_vote copied the profile's weight to four
--      decimals. It's now rounded to three, on new votes and existing
--      ones (a weighted result moves by at most 0.00005 per vote).
--   3. cast_vote's cooldown-blocked log recorded the account and the
--      question being voted on. It no longer records the question, and
--      existing entries are cleared of it.
--
-- What this doesn't (and can't) remove: totals on each profile that come
-- from that person's votes (answers_count, streaks, integrity weight,
-- badges, resonance) could still be matched against patterns in the votes
-- table by someone with a full copy of the database. Privacy and
-- Transparency now say so plainly. Comments keep showing the commenter's
-- vote by design (Aidan: speaking out makes that vote public), and the
-- comment box says so.

-- ---- 1a. Cooldown by voter_key ----
create table if not exists public.vote_cooldowns (
  voter_key text primary key check (voter_key ~ '^[0-9a-f]{64}$'),
  last_vote_at timestamptz not null
);
alter table public.vote_cooldowns enable row level security;
revoke all on public.vote_cooldowns from anon, authenticated;

-- ---- 1b. Week of the latest vote, replacing the exact time ----
alter table public.profiles add column if not exists last_vote_week date;
update public.profiles
set last_vote_week = date_trunc('week', last_vote_at)::date
where last_vote_at is not null;

-- ---- 1c. Admin dashboard: active voters, counted from votes ----
CREATE OR REPLACE FUNCTION public.admin_active_voter_counts()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.is_admin_user() then
    raise exception 'Unauthorized.';
  end if;
  return (
    select jsonb_build_object(
      'today', count(distinct voter_key) filter (where last_at >= now() - interval '1 day'),
      'week',  count(distinct voter_key) filter (where last_at >= now() - interval '7 days'),
      'month', count(distinct voter_key) filter (where last_at >= now() - interval '30 days'),
      'year',  count(distinct voter_key) filter (where last_at >= now() - interval '365 days')
    )
    from (
      select voter_key, greatest(created_at, coalesce(updated_at, created_at)) as last_at
      from public.votes
      where greatest(created_at, coalesce(updated_at, created_at)) >= now() - interval '365 days'
    ) v
  );
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.admin_active_voter_counts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_active_voter_counts() TO authenticated;
INSERT INTO public.intentionally_public_functions (function_name, note) VALUES
  ('admin_active_voter_counts', 'Admin dashboard RPC -- checks is_admin_user() itself; returns only four counts.')
ON CONFLICT (function_name) DO UPDATE SET note = EXCLUDED.note;

-- ---- Functions (latest bodies; only the parts above change) ----
-- cast_vote (125), secure_vote_fields (125), protect_admin_columns (121),
-- broadcast_admin_notification (122)
CREATE OR REPLACE FUNCTION public.cast_vote(p_question_id uuid, p_choice text)
 RETURNS TABLE(yes bigint, ly bigint, ln bigint, no bigint, total bigint, rejected_reason text, was_new_vote boolean, answers_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_was_insert boolean;
  v_last_vote_at timestamptz;
  v_pulled_at timestamptz;
  v_answers_count integer;
  v_voter_key text := public.voter_key_for(auth.uid());
begin
  if v_user_id is null then
    raise exception 'Unauthorized: you must be signed in to vote.';
  end if;

  -- 121: votes are read back by voter_key, so a vote cast without one
  -- would be invisible to its own voter. Only happens with a login token
  -- issued while the sign-in hook was off.
  if v_voter_key is null then
    raise exception 'Your sign-in needs refreshing. Please sign out and sign back in, then vote again.';
  end if;

  if p_choice not in ('yes','ly','ln','no') then
    raise exception 'Invalid vote choice.';
  end if;

  select q.pulled_at into v_pulled_at from public.questions q where q.id = p_question_id;

  if v_pulled_at is not null then
    perform public.log_anomaly_only(
      'vote_on_pulled_question_blocked',
      'low',
      jsonb_build_object('user_id', v_user_id, 'question_id', p_question_id),
      p_question_id
    );

    select p.answers_count into v_answers_count from public.profiles p where p.id = v_user_id;

    return query
    select
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'yes'), 0))::bigint as yes,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ly'), 0))::bigint as ly,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ln'), 0))::bigint as ln,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'no'), 0))::bigint as no,
      count(*) as total,
      'question_pulled'::text as rejected_reason,
      false as was_new_vote,
      v_answers_count as answers_count
    from public.votes v
    where v.question_id = p_question_id;
    return;
  end if;

  -- 127: the cooldown is kept per voter_key, not on the profile, so no
  -- profile timestamp matches a vote's timestamp.
  select c.last_vote_at into v_last_vote_at from public.vote_cooldowns c where c.voter_key = v_voter_key;

  if v_last_vote_at is not null and now() - v_last_vote_at < interval '1 second' then
    perform public.log_anomaly_only(
      'vote_cooldown_blocked',
      'low',
      jsonb_build_object(
        'user_id', v_user_id,
        'seconds_since_last_vote', extract(epoch from (now() - v_last_vote_at))
      ),
      null
    );

    select p.answers_count into v_answers_count from public.profiles p where p.id = v_user_id;

    return query
    select
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'yes'), 0))::bigint as yes,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ly'), 0))::bigint as ly,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ln'), 0))::bigint as ln,
      round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'no'), 0))::bigint as no,
      count(*) as total,
      'cooldown'::text as rejected_reason,
      false as was_new_vote,
      v_answers_count as answers_count
    from public.votes v
    where v.question_id = p_question_id;
    return;
  end if;

  insert into public.votes (voter_key, question_id, choice, updated_at)
  values (v_voter_key, p_question_id, p_choice, now())
  on conflict (voter_key, question_id)
  do update set choice = excluded.choice, updated_at = now()
  returning (xmax = 0) into v_was_insert;

  insert into public.vote_cooldowns (voter_key, last_vote_at)
  values (v_voter_key, now())
  on conflict (voter_key) do update set last_vote_at = excluded.last_vote_at;

  -- Only the week of the latest vote is kept on the profile (admin
  -- broadcast's "active" audience).
  perform set_config('senseus.bypass_last_vote_week_protection', 'true', true);
  update public.profiles set last_vote_week = date_trunc('week', now())::date
  where id = v_user_id and last_vote_week is distinct from date_trunc('week', now())::date;

  if v_was_insert then
    perform set_config('senseus.bypass_answers_count_protection', 'true', true);
    update public.profiles p
    set answers_count = p.answers_count + 1
    where p.id = v_user_id;
  end if;

  select p.answers_count into v_answers_count from public.profiles p where p.id = v_user_id;

  return query
  select
    round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'yes'), 0))::bigint as yes,
    round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ly'), 0))::bigint as ly,
    round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'ln'), 0))::bigint as ln,
    round(coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice = 'no'), 0))::bigint as no,
    count(*) as total,
    null::text as rejected_reason,
    v_was_insert as was_new_vote,
    v_answers_count as answers_count
  from public.votes v
  where v.question_id = p_question_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.secure_vote_fields()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  current_weight numeric;
  current_country text;
  yes_side numeric;
  no_side numeric;
  total numeric;
  v_uid uuid := auth.uid();
begin
  if new.choice not in ('yes','ly','ln','no','dec') then
    raise exception 'Invalid vote choice.';
  end if;

  -- integrity_weight_at_vote is set from the server only, at first
  -- vote, from the voter's own current weight. Changing a vote never
  -- updates it — documented behavior, see AUDIT_NOTES.md. The client
  -- has no influence over this value at all now.
  if tg_op = 'INSERT' then
    -- 125: votes no longer store user_id; the voter is the signed-in
    -- caller, and the vote is stored under their voter_key only.
    new.voter_key := public.voter_key_for(v_uid);
    if v_uid is null or new.voter_key is null then
      raise exception 'Your sign-in needs refreshing. Please sign out and sign back in, then vote again.';
    end if;

    select integrity_weight, country_code into current_weight, current_country
    from public.profiles
    where id = v_uid;

    -- 127: rounded to 3 decimals so it no longer matches the profile's weight exactly.
    new.integrity_weight_at_vote := round(coalesce(current_weight, 1.0000), 3);

    -- NEW (114): the voter's country at the moment they vote, and whether
    -- it matches the country their verified phone number belongs to.
    -- Never trusted from the client, same as integrity_weight_at_vote.
    new.country_code := current_country;
    new.country_verified := public.vote_country_verified(v_uid, current_country);

  else
    new.integrity_weight_at_vote := old.integrity_weight_at_vote;
    -- A changed vote keeps the country it was first cast under.
    new.country_code := old.country_code;
    new.country_verified := old.country_verified;
    -- A vote never changes owner.
    new.voter_key := old.voter_key;
  end if;

  -- pct_yes_at_vote / pct_no_at_vote are recomputed server-side from
  -- the live weighted tally (excluding this row itself) — never
  -- trusted from the client. Matches the canonical weighted-over-
  -- weighted formula documented in AUDIT_NOTES.md.
  select
    coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice in ('yes','ly')), 0),
    coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice in ('ln','no')), 0)
  into yes_side, no_side
  from public.votes v
  where v.question_id = new.question_id
    and v.id is distinct from new.id;

  total := yes_side + no_side;

  if total > 0 then
    new.pct_yes_at_vote := round((yes_side / total) * 100);
    new.pct_no_at_vote := 100 - new.pct_yes_at_vote;
  else
    new.pct_yes_at_vote := null;
    new.pct_no_at_vote := null;
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.protect_admin_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if auth.role() != 'service_role' then
    if tg_op = 'INSERT' then
      new.is_admin := false;
      new.integrity_weight := 1.0000;
      new.answers_count := 0;
      new.resonance_score := 50;
      new.resonance_tier := 'Independent';
      new.streak_days := 0;
      new.longest_streak := 0;
      new.replies_count := 0;
      new.likes_received := 0;
      new.tier := 'newcomer';
      new.badges := '{}';
      new.voip_flagged_at := null;
      new.country_changed_at := null;
      new.created_at := now();
      new.last_vote_week := null;
      new.welcome_sms_sent_at := null;
      new.checked_line_type_at := null;
      new.last_comparison_attempt_at := null;
      new.last_party_attempt_at := null;
      new.award_points_remaining := 5;
      new.award_points_reset_month := date_trunc('month', now())::date;
    else
      if coalesce(current_setting('senseus.bypass_answers_count_protection', true), '') <> 'true' then
        new.answers_count := old.answers_count;
      end if;
      if coalesce(current_setting('senseus.bypass_last_vote_week_protection', true), '') <> 'true' then
        new.last_vote_week := old.last_vote_week;
      end if;
      if coalesce(current_setting('senseus.bypass_welcome_sms_sent_at_protection', true), '') <> 'true' then
        new.welcome_sms_sent_at := old.welcome_sms_sent_at;
      end if;
      if coalesce(current_setting('senseus.bypass_checked_line_type_at_protection', true), '') <> 'true' then
        new.checked_line_type_at := old.checked_line_type_at;
      end if;
      if coalesce(current_setting('senseus.bypass_comparison_attempt_protection', true), '') <> 'true' then
        new.last_comparison_attempt_at := old.last_comparison_attempt_at;
      end if;
      if coalesce(current_setting('senseus.bypass_party_attempt_protection', true), '') <> 'true' then
        new.last_party_attempt_at := old.last_party_attempt_at;
      end if;
      if coalesce(current_setting('senseus.bypass_award_points_protection', true), '') <> 'true' then
        new.award_points_remaining := old.award_points_remaining;
        new.award_points_reset_month := old.award_points_reset_month;
      end if;
      new.is_admin := old.is_admin;
      new.integrity_weight := old.integrity_weight;
      new.resonance_score := old.resonance_score;
      new.resonance_tier := old.resonance_tier;
      -- 121: update_streak() (run when someone votes) sets this bypass;
      -- before, every streak increment from a vote was silently undone.
      if coalesce(current_setting('senseus.bypass_streak_protection', true), '') <> 'true' then
        new.streak_days := old.streak_days;
        new.longest_streak := old.longest_streak;
      end if;
      new.replies_count := old.replies_count;
      new.likes_received := old.likes_received;
      new.tier := old.tier;
      new.badges := old.badges;
      new.voip_flagged_at := old.voip_flagged_at;
      new.country_changed_at := old.country_changed_at;
      new.created_at := old.created_at;
      new.id := old.id;
    end if;
  end if;

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.broadcast_admin_notification(
  p_title text,
  p_body text,
  p_priority text,
  p_action_url text,
  p_audience text,
  p_country_code text DEFAULT NULL,
  p_age_min int DEFAULT NULL,
  p_age_max int DEFAULT NULL,
  p_dry_run boolean DEFAULT false
)
 RETURNS TABLE(notified_count bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_current_year int := date_part('year', now())::int;
  v_count bigint;
begin
  if not is_admin_user() then
    raise exception 'Unauthorized.';
  end if;

  if p_audience not in ('all', 'active', 'country', 'age', 'country_age') then
    raise exception 'Invalid audience: %', p_audience;
  end if;

  if not p_dry_run and (p_title is null or btrim(p_title) = '' or p_body is null or btrim(p_body) = '') then
    raise exception 'Title and message are required.';
  end if;

  if p_dry_run then
    select count(*) into v_count
    from public.profiles p
    where
      (p_audience <> 'active' or p.last_vote_week >= date_trunc('week', now() - interval '30 days')::date)
      and (p_audience not in ('country', 'country_age') or p_country_code is null or p.country_code = p_country_code)
      and (p_audience not in ('age', 'country_age') or p_age_min is null or p.birth_year <= v_current_year - p_age_min)
      and (p_audience not in ('age', 'country_age') or p_age_max is null or p.birth_year >= v_current_year - p_age_max);

    return query select v_count;
    return;
  end if;

  insert into public.notifications (user_id, type, priority, title, body, action_url)
  select
    p.id,
    'admin_broadcast',
    p_priority,
    p_title,
    p_body,
    p_action_url
  from public.profiles p
  where
    (p_audience <> 'active' or p.last_vote_week >= date_trunc('week', now() - interval '30 days')::date)
    and (p_audience not in ('country', 'country_age') or p_country_code is null or p.country_code = p_country_code)
    and (p_audience not in ('age', 'country_age') or p_age_min is null or p.birth_year <= v_current_year - p_age_min)
    and (p_audience not in ('age', 'country_age') or p_age_max is null or p.birth_year >= v_current_year - p_age_max);

  get diagnostics v_count = row_count;

  return query select v_count;
end;
$function$;

-- ---- 1d. Drop the exact time ----
drop index if exists public.idx_profiles_last_vote_at;
alter table public.profiles drop column if exists last_vote_at;

-- ---- 2. Round existing vote weights (vote triggers off for this only) ----
do $$
begin
  alter table public.votes disable trigger secure_vote_fields_trigger;
  alter table public.votes disable trigger block_archived_votes;
  update public.votes
  set integrity_weight_at_vote = round(integrity_weight_at_vote, 3)
  where integrity_weight_at_vote is distinct from round(integrity_weight_at_vote, 3);
  alter table public.votes enable trigger secure_vote_fields_trigger;
  alter table public.votes enable trigger block_archived_votes;
end
$$;

-- ---- 3. Cooldown logs keep no question ----
update public.anomaly_log
set details = details - 'question_id', related_question_id = null
where alert_type = 'vote_cooldown_blocked'
  and (details ? 'question_id' or related_question_id is not null);
