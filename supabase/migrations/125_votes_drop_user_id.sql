-- senseUS: votes stop carrying the login ID (step 6, the last step of the
-- vote pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- After this, votes and vote_changes identify their voter only by
-- voter_key = HMAC-SHA256(secret, user_id), with the secret held only in
-- the separate senseus-keys project. Nothing in this database links a
-- vote to an account any more; that link can only be recomputed with
-- access to both projects (Aidan's stated boundary: the account owner, or
-- a subpoena to Supabase).
--
-- THIS CANNOT BE UNDONE except from a backup taken beforehand.
--
--   0. Safety checks first: every vote and vote change must have a
--      voter_key, and each account must map to exactly one key (and each
--      key to one account). If not, this stops and changes nothing.
--   1. Drop what only worked with user_id: the step-3 backfill functions
--      (118) and the user_id versions of Compare / ?Party / comment colors
--      (revoked in 123).
--   2. Vote-time functions use the signed-in caller (auth.uid()) and their
--      voter_key instead of a stored user_id:
--        secure_vote_fields  weight, country and key from the caller; a
--                            vote never changes owner
--        log_vote_change     records voter_key only
--        cast_vote           upserts on (voter_key, question_id); its
--                            blocked-vote logs no longer record the choice
--                            the person tried to make
--        update_streak       updates the caller's profile
--        prepare_owned_votes key list required; 119's user_id fallback and
--                            transition cross-checks removed
--   3. Inserting your own vote: checked by voter_key only.
--   4. The unused public_votes view (no grants since 051) is dropped.
--      voter_key becomes NOT NULL; user_id is dropped from votes and
--      vote_changes (with its foreign keys and unique constraint; the
--      unique (voter_key, question_id) index from 121 takes over).
--   5. Existing blocked-vote log entries lose their "attempted_choice",
--      so the logs don't keep a person-to-vote link either.
--
-- Account deletion already removes votes by voter_key (122's edge
-- function change); without the foreign key there's no cascade from a
-- profile any more.

-- ---- 0. Safety checks ----
do $$
declare
  n_votes_unkeyed bigint;
  n_changes_unkeyed bigint;
  n_users_multi bigint;
  n_keys_multi bigint;
begin
  select count(*) into n_votes_unkeyed from public.votes where voter_key is null;
  select count(*) into n_changes_unkeyed from public.vote_changes where voter_key is null;
  if n_votes_unkeyed > 0 or n_changes_unkeyed > 0 then
    raise exception 'Step 6 stopped: % vote(s) and % vote change(s) have no voter_key. Run backfill-voter-keys first. Nothing was changed.', n_votes_unkeyed, n_changes_unkeyed;
  end if;

  select count(*) into n_users_multi from (
    select user_id from (
      select user_id, voter_key from public.votes where user_id is not null
      union
      select user_id, voter_key from public.vote_changes where user_id is not null
    ) k group by user_id having count(distinct voter_key) > 1
  ) x;
  select count(*) into n_keys_multi from (
    select voter_key from (
      select user_id, voter_key from public.votes where user_id is not null
      union
      select user_id, voter_key from public.vote_changes where user_id is not null
    ) k group by voter_key having count(distinct user_id) > 1
  ) y;
  if n_users_multi > 0 or n_keys_multi > 0 then
    raise exception 'Step 6 stopped: % account(s) have more than one voter_key and % voter_key(s) belong to more than one account. Nothing was changed.', n_users_multi, n_keys_multi;
  end if;
end
$$;

-- ---- 1. Functions that only worked with user_id ----
DROP FUNCTION IF EXISTS public.voter_key_backfill_pending(integer);
DROP FUNCTION IF EXISTS public.voter_key_backfill_status();
DROP FUNCTION IF EXISTS public.voter_key_backfill_apply(jsonb, boolean);
DROP FUNCTION IF EXISTS public.get_comparison(uuid);
DROP FUNCTION IF EXISTS public.get_party_results(text);
DROP FUNCTION IF EXISTS public.get_commenter_vote_choices(uuid, uuid[]);
delete from public.intentionally_public_functions
where function_name in ('get_comparison', 'get_party_results', 'get_commenter_vote_choices');

-- ---- 2. Vote-time functions (latest bodies; only the voter changes) ----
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

    new.integrity_weight_at_vote := coalesce(current_weight, 1.0000);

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

CREATE OR REPLACE FUNCTION public.log_vote_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  insert into vote_changes (question_id, voter_key, previous_choice, new_choice, changed_at)
  values (
    new.question_id,
    old.voter_key,
    old.choice,
    new.choice,
    now()
  );
  new.change_count := coalesce(old.change_count, 0) + 1;
  return new;
end;
$function$;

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

  select p.last_vote_at into v_last_vote_at from public.profiles p where p.id = v_user_id;

  if v_last_vote_at is not null and now() - v_last_vote_at < interval '1 second' then
    perform public.log_anomaly_only(
      'vote_cooldown_blocked',
      'low',
      jsonb_build_object(
        'user_id', v_user_id,
        'question_id', p_question_id,
        'seconds_since_last_vote', extract(epoch from (now() - v_last_vote_at))
      ),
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

  perform set_config('senseus.bypass_last_vote_at_protection', 'true', true);
  update public.profiles set last_vote_at = now() where id = v_user_id;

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

CREATE OR REPLACE FUNCTION public.update_streak()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  last_vote_date date;
  today date := current_date;
  current_streak int;
  longest int;
begin
  -- 121: the voter's earlier votes are found by voter_key. A vote
  -- written without one (not by its voter) leaves the streak alone.
  if NEW.voter_key is null or auth.uid() is null then
    return NEW;
  end if;

  -- Get the date of the user's previous most recent vote (excluding current)
  select date(created_at) into last_vote_date
  from public.votes
  where voter_key = NEW.voter_key
    and id != NEW.id
  order by created_at desc
  limit 1;

  -- Get current streak and longest streak
  select streak_days, longest_streak
  into current_streak, longest
  from public.profiles
  where id = auth.uid();

  if last_vote_date is null then
    -- First ever vote
    current_streak := 1;
  elsif last_vote_date = today then
    -- Already voted today, no change
    return NEW;
  elsif last_vote_date = today - interval '1 day' then
    -- Voted yesterday, increment streak
    current_streak := current_streak + 1;
  else
    -- Missed a day, reset streak
    current_streak := 1;
  end if;

  -- Update longest streak if needed
  if current_streak > longest then
    longest := current_streak;
  end if;

  -- Update profile
  -- 121: without this the column-protection trigger (protect_admin_columns)
  -- put the old values back whenever the voter was a signed-in user, so
  -- streaks never went up from voting.
  perform set_config('senseus.bypass_streak_protection', 'true', true);
  update public.profiles
  set
    streak_days = current_streak,
    longest_streak = longest
  where id = auth.uid();

  return NEW;
end;
$function$;

CREATE OR REPLACE FUNCTION public.prepare_owned_votes()
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  mode text;
begin
  if to_regclass('pg_temp.owned_votes') is not null then
    return current_setting('senseus.vote_owner_mode', true);
  end if;

  -- 125: votes carry only voter_key, so owners can only be found
  -- through a key list from run_vote_job(). (The user_id fallback and the
  -- transition cross-checks from 119 are gone with the column.)
  if to_regclass('pg_temp.voter_map') is null then
    raise exception 'Vote jobs need the voter_key list; run them through run_vote_job() (the run-vote-job edge function).';
  end if;
  mode := 'voter_key';

  create temporary table owned_votes on commit drop as
    select v.*, m.user_id as owner_id
    from public.votes v
    join pg_temp.voter_map m on m.voter_key = v.voter_key;

  create temporary table owned_vote_changes on commit drop as
    select c.*, m.user_id as owner_id
    from public.vote_changes c
    join pg_temp.voter_map m on m.voter_key = c.voter_key;

  create index on pg_temp.owned_votes (owner_id);
  create index on pg_temp.owned_votes (question_id);
  create index on pg_temp.owned_vote_changes (owner_id);
  analyze pg_temp.owned_votes;
  analyze pg_temp.owned_vote_changes;

  perform set_config('senseus.vote_owner_mode', mode, true);
  return mode;
end;
$function$;

-- ---- 3. Inserting your own vote ----
DROP POLICY IF EXISTS "Users can insert own votes" ON public.votes;
CREATE POLICY "Users can insert own votes"
  ON public.votes FOR INSERT
  TO public
  WITH CHECK (voter_key = (SELECT auth.jwt() ->> 'voter_key'));

-- ---- 4. voter_key required; user_id gone ----
-- public_votes (question_id, user_id, choice) has had no grants since 051
-- and nothing uses it; it's the last thing depending on votes.user_id.
DROP VIEW IF EXISTS public.public_votes;
delete from public.intentionally_public_views where view_name = 'public_votes';

alter table public.votes alter column voter_key set not null;
alter table public.vote_changes alter column voter_key set not null;

alter table public.votes drop column user_id;
alter table public.vote_changes drop column user_id;

-- The unique (voter_key, question_id) index covers lookups by voter_key.
drop index if exists public.votes_voter_key_idx;

comment on column public.votes.voter_key is
  'The only link from a vote to its voter: HMAC-SHA256 of the voter''s login ID, keyed with a secret held only in the separate senseus-keys project. votes has no user_id (migration 125).';

-- ---- 5. Blocked-vote logs keep no record of the attempted choice ----
update public.anomaly_log
set details = details - 'attempted_choice'
where details ? 'attempted_choice';
