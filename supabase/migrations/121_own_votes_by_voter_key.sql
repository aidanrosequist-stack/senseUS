-- senseUS: the app reads each person's own votes by voter_key
-- (step 4b of the vote pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- Until now, "my votes" meant votes.user_id = auth.uid(). From here on it
-- means votes.voter_key = the voter_key in the caller's signed login
-- token (added by the senseus-keys sign-in hook). votes.user_id is still
-- written, and still used by a few things that need other people's votes
-- (step 5), until step 6 drops it.
--
-- IMPORTANT: from this migration on, the sign-in hook must stay ON.
-- Without it, tokens carry no voter_key and people can't see, change or
-- retract their votes (voting itself asks them to sign in again).
--
--   1. Unique (voter_key, question_id): one vote per voter per question,
--      enforced on the new key as it already is on user_id.
--   2. Row-level security: seeing / updating your own votes and vote
--      changes goes by voter_key. Inserting still requires your own
--      user_id, and now also that the row carries your own voter_key
--      (secure_vote_fields sets it before this check runs). The admin
--      policy is unchanged.
--   3. "Vote before commenting" (080): the vote is found by voter_key.
--   4. Functions, each the latest body with only its vote lookup changed:
--      cast_vote (099)       refuses a vote if the token has no voter_key
--      retract_vote (100)    deletes by voter_key
--      update_streak (000)   previous vote by voter_key; also gains the
--                            search_path it was missing, and the fix below
--      get_candidate_questions (045), get_integrity_progress (111),
--      get_party_voting_state (104), snapshot_comment_edit_history (076)
--
--   5. Fix (found while testing this): voting never raised anyone's
--      streak. update_streak() updates streak_days/longest_streak, but
--      protect_admin_columns() restored the old values for every signed-in
--      caller; only the nightly reset (no login) got through. Now
--      update_streak() sets senseus.bypass_streak_protection for its own
--      update, like cast_vote() already does for answers_count.
--      protect_admin_columns is otherwise the body from 110.
--
-- The frontend's own-vote queries switch to .eq('voter_key', ...) in the
-- same change (src/lib/voterKey.js).

-- ---- 1. One vote per voter_key per question ----
create unique index if not exists votes_voter_key_question_key
  on public.votes (voter_key, question_id);

-- ---- 2. Row-level security ----
DROP POLICY IF EXISTS "Users can view own votes" ON public.votes;
CREATE POLICY "Users can view own votes"
  ON public.votes FOR SELECT
  TO public
  USING (voter_key = (SELECT auth.jwt() ->> 'voter_key'));

DROP POLICY IF EXISTS "Users can update own votes" ON public.votes;
CREATE POLICY "Users can update own votes"
  ON public.votes FOR UPDATE
  TO public
  USING (voter_key = (SELECT auth.jwt() ->> 'voter_key'));

DROP POLICY IF EXISTS "Users can insert own votes" ON public.votes;
CREATE POLICY "Users can insert own votes"
  ON public.votes FOR INSERT
  TO public
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND voter_key = (SELECT auth.jwt() ->> 'voter_key')
  );

DROP POLICY IF EXISTS "Users can view own vote changes" ON public.vote_changes;
CREATE POLICY "Users can view own vote changes"
  ON public.vote_changes FOR SELECT
  TO public
  USING (voter_key = (SELECT auth.jwt() ->> 'voter_key'));

-- ---- 3. Vote before commenting ----
DROP POLICY IF EXISTS "Users can insert own comments" ON public.comments;
CREATE POLICY "Users can insert own comments"
  ON public.comments FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND EXISTS (
      SELECT 1 FROM public.votes
      WHERE votes.voter_key = (SELECT auth.jwt() ->> 'voter_key')
        AND votes.question_id = comments.question_id
    )
    AND EXISTS (
      SELECT 1 FROM public.questions q
      WHERE q.id = comments.question_id AND q.pulled_at IS NULL
    )
  );

-- ---- 4. Functions ----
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
      jsonb_build_object('user_id', v_user_id, 'question_id', p_question_id, 'attempted_choice', p_choice),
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
        'attempted_choice', p_choice,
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

  insert into public.votes (user_id, question_id, choice, updated_at)
  values (v_user_id, p_question_id, p_choice, now())
  on conflict (user_id, question_id)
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

CREATE OR REPLACE FUNCTION public.retract_vote(p_question_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_deleted integer;
  v_pulled_at timestamptz;
  v_archived_at timestamptz;
  v_voter_key text := public.voter_key_for(auth.uid());
begin
  if v_user_id is null then
    raise exception 'Unauthorized: you must be signed in to vote.';
  end if;

  if v_voter_key is null then
    raise exception 'Your sign-in needs refreshing. Please sign out and sign back in, then try again.';
  end if;

  select q.pulled_at, q.archived_at into v_pulled_at, v_archived_at
  from public.questions q where q.id = p_question_id;

  if v_pulled_at is not null then
    raise exception 'This question has been pulled and its votes can no longer be changed.';
  end if;

  if v_archived_at is not null then
    raise exception 'Voting is closed for this question — it has been archived.';
  end if;

  delete from public.votes
  where voter_key = v_voter_key and question_id = p_question_id;

  get diagnostics v_deleted = row_count;

  if v_deleted > 0 then
    perform set_config('senseus.bypass_answers_count_protection', 'true', true);
    update public.profiles p
    set answers_count = greatest(p.answers_count - 1, 0)
    where p.id = v_user_id;
  end if;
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
  if NEW.voter_key is null then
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
  where id = NEW.user_id;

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
  where id = NEW.user_id;

  return NEW;
end;
$function$;

CREATE OR REPLACE FUNCTION public.get_candidate_questions(p_user_id uuid, p_country_code text, p_limit integer DEFAULT 75, p_region text DEFAULT NULL)
 RETURNS SETOF questions
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  with eligible as (
    select q.*
    from questions q
    where p_user_id = auth.uid()
      and q.published_at is not null
      and q.published_at <= now()
      and q.archived_at is null
      and not exists (select 1 from votes v where v.voter_key = public.voter_key_for(p_user_id) and v.question_id = q.id)
      and not exists (select 1 from question_skips s where s.user_id = p_user_id and s.question_id = q.id)
  ),
  sponsored as (
    -- Hard geo filter, not a soft priority: a sponsored question is
    -- only ever a candidate for users within the geo_scope it was
    -- actually scoped to. Guaranteed included (not subject to the
    -- random LIMIT draw below) for everyone who does match -- capped
    -- at p_limit purely as a safety net.
    select *
    from eligible
    where is_sponsored
      and (
        geo_scope in ('global', 'country_own')
        or (geo_scope = 'country' and country_code = p_country_code)
        or (geo_scope = 'regional' and region_code = p_region)
      )
    order by random()
    limit p_limit
  ),
  non_sponsored as (
    -- Same soft geo-tier-then-random logic as before -- 'regional' now
    -- correctly checks region_code instead of being silently treated
    -- as an alias for 'country'.
    select *
    from eligible
    where not is_sponsored
    order by
      case
        when geo_scope in ('global', 'country_own') then 0
        when geo_scope = 'country' and country_code = p_country_code then 0
        when geo_scope = 'regional' and region_code = p_region then 0
        else 1
      end,
      random()
    limit greatest(p_limit - (select count(*) from sponsored), 0)
  )
  select * from sponsored
  union all
  select * from non_sponsored;
$function$;

CREATE OR REPLACE FUNCTION public.get_integrity_progress()
 RETURNS TABLE(
   vote_count integer,
   comment_count integer,
   distinct_vote_days integer,
   distinct_vote_months integer,
   verified_comparison_count integer,
   party_activity integer
 )
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    coalesce((select count(*) from votes v where v.voter_key = public.voter_key_for(auth.uid())), 0)::integer,
    coalesce((select count(*) from comments c where c.user_id = auth.uid() and c.is_deleted = false), 0)::integer,
    coalesce((select count(distinct date(v.created_at)) from votes v where v.voter_key = public.voter_key_for(auth.uid())), 0)::integer,
    coalesce((select count(distinct date_trunc('month', v.created_at)) from votes v where v.voter_key = public.voter_key_for(auth.uid())), 0)::integer,
    coalesce((select count(*) from comparison_tokens ct where ct.sender_id = auth.uid()), 0)::integer,
    -- NEW (111): 1 once the ?Party bonus is earned, else 0. Same rule as
    -- calculate_all_integrity_weights()'s party_planners CTE.
    (case when exists (
       select 1 from party_lists pl
       join party_list_questions plq on plq.list_id = pl.id
       where pl.user_id = auth.uid()
     ) or exists (
       select 1 from question_parties qp where qp.host_id = auth.uid()
     ) then 1 else 0 end)::integer;
$function$;

CREATE OR REPLACE FUNCTION public.get_party_voting_state(p_party_id uuid)
 RETURNS TABLE(
   party_status text,
   party_name text,
   capacity integer,
   participant_count integer,
   expires_at timestamptz,
   already_submitted boolean,
   question_id uuid,
   question_number integer,
   question_text text,
   question_category text,
   my_choice text
 )
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row public.question_parties%rowtype;
  v_submitted_at timestamptz;
begin
  if auth.uid() is null then
    raise exception 'Unauthorized.';
  end if;

  select * into v_row from public.question_parties where id = p_party_id;

  if v_row.id is null then
    raise exception 'Party not found.';
  end if;

  select qpp.submitted_at into v_submitted_at
  from public.question_party_participants qpp
  where qpp.party_id = p_party_id and qpp.user_id = auth.uid();

  if v_submitted_at is null and not exists(
    select 1 from public.question_party_participants
    where question_party_participants.party_id = p_party_id and user_id = auth.uid()
  ) then
    raise exception 'You have not joined this party.';
  end if;

  return query
    select
      case when v_row.status = 'open' and now() >= v_row.expires_at then 'expired' else v_row.status end,
      v_row.party_name,
      v_row.capacity,
      (select count(*)::integer from public.question_party_participants where question_party_participants.party_id = p_party_id),
      v_row.expires_at,
      (v_submitted_at is not null),
      q.id,
      q.question_number,
      q.text,
      q.category,
      v.choice
    from public.question_party_questions qpq
    join public.questions q on q.id = qpq.question_id
    left join public.votes v on v.question_id = qpq.question_id and v.voter_key = public.voter_key_for(auth.uid())
    where qpq.party_id = p_party_id
    order by q.question_number;
end;
$function$;

CREATE OR REPLACE FUNCTION public.snapshot_comment_edit_history()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if tg_op = 'INSERT' then
    -- 121: the author's vote, by their voter_key (null if someone other
    -- than the author is writing the comment).
    select v.choice into new.vote_choice_at_comment
    from public.votes v
    where v.voter_key = public.voter_key_for(new.user_id) and v.question_id = new.question_id;

    new.original_body := null;
    new.original_vote_choice := null;
    new.previous_body := null;
    new.previous_vote_choice := null;
    new.edit_count := 0;
    return new;
  end if;

  -- tg_op = 'UPDATE' from here on.

  -- Branch 1: the soft-delete path -- not a text edit, leave everything
  -- (including the newly-added previous_* columns) alone.
  if new.is_removed = true and old.is_removed = false then
    new.original_body := old.original_body;
    new.original_vote_choice := old.original_vote_choice;
    new.previous_body := old.previous_body;
    new.previous_vote_choice := old.previous_vote_choice;
    new.edit_count := old.edit_count;
    new.vote_choice_at_comment := old.vote_choice_at_comment;
    return new;
  end if;

  -- Branch 2: no real body change -- nothing here to track.
  if new.body is not distinct from old.body then
    new.original_body := old.original_body;
    new.original_vote_choice := old.original_vote_choice;
    new.previous_body := old.previous_body;
    new.previous_vote_choice := old.previous_vote_choice;
    new.edit_count := old.edit_count;
    new.vote_choice_at_comment := old.vote_choice_at_comment;
    return new;
  end if;

  -- Branch 3: a genuine text edit.
  if old.edit_count >= 2 and not (auth.role() = 'service_role' or is_admin_user()) then
    raise exception 'This comment has already been edited twice and cannot be edited again.';
  end if;

  if old.original_body is null then
    -- First-ever edit: freeze the original text/vote stance (as before),
    -- AND previous_body/previous_vote_choice start out identical to it --
    -- there's nothing else to show yet, so the frontend renders just one
    -- struck-through block until a second edit actually happens.
    new.original_body := old.body;
    new.original_vote_choice := old.vote_choice_at_comment;
  else
    -- A second (or later, for admins) edit must not overwrite the
    -- already-frozen true original.
    new.original_body := old.original_body;
    new.original_vote_choice := old.original_vote_choice;
  end if;

  -- previous_body/previous_vote_choice always capture what's being
  -- superseded by THIS edit -- updated on every genuine edit, not just
  -- the first, so a second edit's struck-through "what it said right
  -- before this" is preserved instead of silently vanishing.
  new.previous_body := old.body;
  new.previous_vote_choice := old.vote_choice_at_comment;

  new.edit_count := old.edit_count + 1;

  -- 121: re-read the author's current vote by their voter_key. When the
  -- author isn't the one editing (an admin), keep the recorded choice.
  if public.voter_key_for(new.user_id) is not null then
    select v.choice into new.vote_choice_at_comment
    from public.votes v
    where v.voter_key = public.voter_key_for(new.user_id) and v.question_id = new.question_id;
  else
    new.vote_choice_at_comment := old.vote_choice_at_comment;
  end if;

  return new;
end;
$function$;

-- ---- 5. Let update_streak() through the column protection ----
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
      new.last_vote_at := null;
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
      if coalesce(current_setting('senseus.bypass_last_vote_at_protection', true), '') <> 'true' then
        new.last_vote_at := old.last_vote_at;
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
