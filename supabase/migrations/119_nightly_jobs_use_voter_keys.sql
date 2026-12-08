-- senseUS: nightly jobs find each vote's owner through the key project
-- (step 4a of the vote pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- Decision (Aidan, 2026-12-08): the nightly jobs "borrow the keys" each
-- run instead of keeping running tallies, so their rules stay exactly as
-- they are.
--
-- How it works:
--   1. An edge function lists every profile, asks the key project's
--      voter-key-lookup for their voter_keys, and calls
--      run_vote_job(job, keys).
--   2. run_vote_job puts that user_id -> voter_key list in a temporary
--      table (pg_temp.voter_map) that disappears when the call ends. It
--      is never written to a real table, so it isn't in backups or a
--      leaked copy of the database.
--   3. prepare_owned_votes() builds pg_temp.owned_votes and
--      pg_temp.owned_vote_changes: every vote / vote change plus an
--      owner_id column worked out through that list.
--   4. The seven jobs below read owned_votes / owner_id where they used
--      votes / user_id. Nothing else in them changes.
--
-- Transition (until step 6 drops votes.user_id):
--   * If a job runs WITHOUT a key list (e.g. an old cron entry that calls
--     the SQL function directly), prepare_owned_votes() falls back to
--     votes.user_id, so nothing breaks while the schedules are moved
--     over. run_vote_job reports which mode it used.
--   * In key mode it double-checks the key list against votes.user_id
--     and refuses to run at all if any vote would get a different owner,
--     or if any voter's vote has no key (meaning backfill-voter-keys needs
--     another run). A job that sees too few votes could otherwise reset
--     streaks or move resonance scores, so it stops instead.
--
-- Jobs: calculate_all_integrity_weights, calculate_badges,
-- reset_expired_streaks, calculate_all_resonance_scores,
-- detect_fraud_signals, check_supply_health, run_integrity_checks.
-- Each body is the latest version (111, 105, 033, 068, 092, 078, 033)
-- with only the vote reads changed.

-- ---- Owners for every vote, for the current transaction only ----
CREATE OR REPLACE FUNCTION public.prepare_owned_votes()
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  mode text;
  mismatched bigint;
  unkeyed bigint;
begin
  if to_regclass('pg_temp.owned_votes') is not null then
    return current_setting('senseus.vote_owner_mode', true);
  end if;

  if to_regclass('pg_temp.voter_map') is not null then
    mode := 'voter_key';

    create temporary table owned_votes on commit drop as
      select v.*, m.user_id as owner_id
      from public.votes v
      join pg_temp.voter_map m on m.voter_key = v.voter_key;

    create temporary table owned_vote_changes on commit drop as
      select c.*, m.user_id as owner_id
      from public.vote_changes c
      join pg_temp.voter_map m on m.voter_key = c.voter_key;

    -- Transition checks; see header. (Step 6 keeps only the second.)
    select count(*) into mismatched
    from (
      select owner_id, user_id from pg_temp.owned_votes
      union all
      select owner_id, user_id from pg_temp.owned_vote_changes
    ) o
    where o.owner_id is distinct from o.user_id;
    if mismatched > 0 then
      raise exception 'Vote owner check failed: % row(s) would get a different owner through the key list than their stored user_id. Nothing was changed.', mismatched;
    end if;

    select count(*) into unkeyed
    from (
      select v.user_id, v.voter_key from public.votes v
      union all
      select c.user_id, c.voter_key from public.vote_changes c
    ) r
    join public.profiles p on p.id = r.user_id
    where r.voter_key is null
       or not exists (select 1 from pg_temp.voter_map m where m.voter_key = r.voter_key);
    if unkeyed > 0 then
      raise exception '% vote row(s) belonging to existing profiles have no voter_key, or one that is not in the key list. If votes were cast while the sign-in hook was off, run backfill-voter-keys and retry; otherwise the key list is wrong. Nothing was changed.', unkeyed;
    end if;
  else
    mode := 'user_id';

    create temporary table owned_votes on commit drop as
      select v.*, v.user_id as owner_id
      from public.votes v
      where v.user_id is not null;

    create temporary table owned_vote_changes on commit drop as
      select c.*, c.user_id as owner_id
      from public.vote_changes c
      where c.user_id is not null;
  end if;

  create index on pg_temp.owned_votes (owner_id);
  create index on pg_temp.owned_votes (question_id);
  create index on pg_temp.owned_vote_changes (owner_id);
  analyze pg_temp.owned_votes;
  analyze pg_temp.owned_vote_changes;

  perform set_config('senseus.vote_owner_mode', mode, true);
  return mode;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.prepare_owned_votes() FROM PUBLIC, anon, authenticated;

-- ---- Entry point for the nightly edge functions ----
-- p_keys: {"<user_id>": "<64 hex voter_key>", ...} for every profile.
CREATE OR REPLACE FUNCTION public.run_vote_job(p_job text, p_keys jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n_bad integer;
  mode text;
  result jsonb;
  n_int integer;
begin
  if p_job not in ('calculate_all_integrity_weights', 'calculate_badges', 'reset_expired_streaks',
                   'calculate_all_resonance_scores', 'detect_fraud_signals', 'check_supply_health',
                   'run_integrity_checks') then
    raise exception 'Unknown vote job: %', p_job;
  end if;

  if to_regclass('pg_temp.owned_votes') is not null or to_regclass('pg_temp.voter_map') is not null then
    raise exception 'run_vote_job must be called on its own, once per transaction';
  end if;

  if p_keys is null or jsonb_typeof(p_keys) <> 'object' or p_keys = '{}'::jsonb then
    raise exception 'p_keys must be a non-empty JSON object of user_id -> voter_key';
  end if;

  select count(*) into n_bad
  from jsonb_each(p_keys) e
  where e.key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or jsonb_typeof(e.value) <> 'string'
     or (e.value #>> '{}') !~ '^[0-9a-f]{64}$';
  if n_bad > 0 then
    raise exception '% entries in p_keys are not a lowercase user_id -> 64-hex voter_key', n_bad;
  end if;

  create temporary table voter_map (
    user_id uuid primary key,
    voter_key text not null unique
  ) on commit drop;
  insert into pg_temp.voter_map (user_id, voter_key)
  select e.key::uuid, e.value #>> '{}' from jsonb_each(p_keys) e;

  mode := public.prepare_owned_votes();

  case p_job
    when 'calculate_all_integrity_weights' then
      n_int := public.calculate_all_integrity_weights(); result := to_jsonb(n_int);
    when 'calculate_all_resonance_scores' then
      n_int := public.calculate_all_resonance_scores(); result := to_jsonb(n_int);
    when 'detect_fraud_signals' then
      n_int := public.detect_fraud_signals(); result := to_jsonb(n_int);
    when 'calculate_badges' then
      perform public.calculate_badges();
    when 'reset_expired_streaks' then
      perform public.reset_expired_streaks();
    when 'check_supply_health' then
      perform public.check_supply_health();
    when 'run_integrity_checks' then
      perform public.run_integrity_checks();
  end case;

  return jsonb_build_object(
    'job', p_job,
    'mode', mode,
    'result', result,
    'votes_with_owner', (select count(*) from pg_temp.owned_votes),
    'vote_changes_with_owner', (select count(*) from pg_temp.owned_vote_changes)
  );
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.run_vote_job(text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_vote_job(text, jsonb) TO service_role;

-- ---- The seven jobs ----
CREATE OR REPLACE FUNCTION public.calculate_all_integrity_weights()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  updated_count integer;
begin
  perform public.prepare_owned_votes();

  with vote_counts as (
    select owner_id as user_id, count(*) as vote_count
    from pg_temp.owned_votes
    group by owner_id
  ),
  distinct_vote_days as (
    select owner_id as user_id, count(distinct date(created_at)) as day_count
    from pg_temp.owned_votes
    group by owner_id
  ),
  distinct_vote_months as (
    -- 3+ distinct calendar months with at least one vote, lifetime,
    -- gaps allowed — a materially higher bar than the 7-distinct-days
    -- bonus since it requires sticking around across real wall-clock
    -- time, not just a single busy week.
    select owner_id as user_id, count(distinct date_trunc('month', created_at)) as month_count
    from pg_temp.owned_votes
    group by owner_id
  ),
  comment_counts as (
    select user_id, count(*) as comment_count
    from comments
    where is_deleted = false
    group by user_id
  ),
  comparison_counts as (
    -- See migration 096: credited the
    -- moment you send a comparison invite, any status, no acceptance
    -- required.
    select sender_id as user_id, count(*) as verified_comparison_count
    from comparison_tokens
    group by sender_id
  ),
  party_planners as (
    -- NEW (111): anyone with at least one question in one of their ?Party
    -- lists, or who has ever hosted a ?Party (hosting needs a list with at
    -- least one question, and party rows outlive later list edits, so the
    -- bonus doesn't flicker if someone empties a list after using it).
    select pl.user_id
    from party_lists pl
    join party_list_questions plq on plq.list_id = pl.id
    union
    select host_id from question_parties
  ),
  new_weights as (
    select
      p.id,
      case
        when p.voip_flagged_at is not null
          and (
            now() < p.voip_flagged_at + interval '30 days'
            or coalesce(vc.vote_count, 0) < 20
          )
          then 1.0000
        else
          least(
            1.0000
            + case when coalesce(vc.vote_count, 0) >= 10 then 0.0005 else 0 end
            + case when coalesce(vc.vote_count, 0) >= 25 then 0.0010 else 0 end
            + case when coalesce(vc.vote_count, 0) >= 50 then 0.0020 else 0 end
            + case when coalesce(cc.comment_count, 0) >= 5 then 0.0005 else 0 end
            + case when coalesce(cc.comment_count, 0) >= 10 then 0.0010 else 0 end
            + case when coalesce(dvd.day_count, 0) >= 7 then 0.0010 else 0 end
            + case when coalesce(dvm.month_count, 0) >= 3 then 0.0020 else 0 end
            + case when coalesce(cp.verified_comparison_count, 0) >= 1 then 0.0010 else 0 end
            + case when pp.user_id is not null then 0.0010 else 0 end,
            1.0100
          )
      end as calculated_weight
    from profiles p
    left join vote_counts vc on vc.user_id = p.id
    left join comment_counts cc on cc.user_id = p.id
    left join distinct_vote_days dvd on dvd.user_id = p.id
    left join distinct_vote_months dvm on dvm.user_id = p.id
    left join comparison_counts cp on cp.user_id = p.id
    left join party_planners pp on pp.user_id = p.id
  )
  update profiles p
  set integrity_weight = greatest(p.integrity_weight, nw.calculated_weight)
  from new_weights nw
  where p.id = nw.id;

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$function$;

create or replace function public.reset_expired_streaks()
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform public.prepare_owned_votes();

  update public.profiles
  set streak_days = 0
  where id in (
    select p.id
    from public.profiles p
    where p.streak_days > 0
    and not exists (
      select 1 from pg_temp.owned_votes v
      where v.owner_id = p.id
      and date(v.created_at) >= current_date - interval '1 day'
    )
  );

  perform public.record_function_heartbeat('reset_expired_streaks');
end;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_all_resonance_scores()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  updated_count integer;
  min_scoreable_votes constant integer := 5;
begin
  perform public.prepare_owned_votes();

  with scored_votes as (
    select
      v.owner_id as user_id,
      case when v.choice in ('yes','ly') then 'yes'
           when v.choice in ('no','ln') then 'no'
           else null end as voter_side,
      case when v.pct_yes_at_vote > 50 then 'yes'
           when v.pct_yes_at_vote < 50 then 'no'
           else null end as majority_side
    from pg_temp.owned_votes v
    where v.pct_yes_at_vote is not null
      and v.choice in ('yes','ly','ln','no')
  ),
  per_user as (
    select
      user_id,
      count(*) filter (where majority_side is not null) as scoreable_count,
      count(*) filter (where majority_side is not null and voter_side = majority_side) as matched_count
    from scored_votes
    group by user_id
  ),
  new_scores as (
    select
      user_id,
      round((matched_count::numeric / scoreable_count) * 100)::integer as calculated_score
    from per_user
    where scoreable_count >= min_scoreable_votes
  )
  update public.profiles p
  set
    resonance_score = ns.calculated_score,
    resonance_tier = case
      when ns.calculated_score <= 9 then 'Trailblazer'
      when ns.calculated_score <= 24 then 'Contrarian'
      when ns.calculated_score <= 49 then 'Independent'
      when ns.calculated_score <= 74 then 'Aligned'
      when ns.calculated_score <= 90 then 'Resonant'
      else 'Chorus'
    end
  from new_scores ns
  where p.id = ns.user_id;

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$function$;

CREATE OR REPLACE FUNCTION public.detect_fraud_signals()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  total_logged integer := 0;
  v_count integer;
  velocity_threshold constant integer := 40;
  velocity_window constant interval := interval '3 minutes';
  velocity_lookback constant interval := interval '48 hours';
  coordination_threshold constant integer := 5;
  coordination_window constant interval := interval '2 minutes';
  coordination_lookback constant interval := interval '48 hours';
  surge_threshold constant integer := 10;
  surge_window constant interval := interval '1 hour';
  surge_lookback constant interval := interval '48 hours';
  single_question_min_age constant interval := interval '14 days';
begin
  perform public.prepare_owned_votes();

  -- ----------------------------------------------------------------
  -- 1. velocity_spike
  -- ----------------------------------------------------------------
  with recent_votes as (
    select owner_id as user_id, created_at
    from pg_temp.owned_votes
    where created_at >= now() - velocity_lookback
  ),
  windowed as (
    select user_id, created_at,
      count(*) over (
        partition by user_id
        order by created_at
        range between velocity_window preceding and current row
      ) as votes_in_window
    from recent_votes
  ),
  flagged_users as (
    select user_id, max(votes_in_window) as peak_count
    from windowed
    group by user_id
    having max(votes_in_window) >= velocity_threshold
  )
  insert into public.integrity_events (user_id, event_type, details, action_taken)
  select f.user_id, 'velocity_spike',
    jsonb_build_object(
      'peak_votes_in_window', f.peak_count,
      'window', velocity_window::text,
      'scanned', velocity_lookback::text
    ),
    'flagged'
  from flagged_users f
  where not exists (
    select 1 from public.integrity_events ie
    where ie.user_id = f.user_id
      and ie.event_type = 'velocity_spike'
      and ie.reviewed = false
  );
  get diagnostics v_count = row_count;
  total_logged := total_logged + v_count;

  -- ----------------------------------------------------------------
  -- 2. coordinated_voting (unchanged from 069/091)
  -- ----------------------------------------------------------------
  with recent_votes as (
    select owner_id as user_id, question_id, choice, created_at
    from pg_temp.owned_votes
    where created_at >= now() - coordination_lookback
      and choice in ('yes','ly','ln','no')
  ),
  clusters as (
    select v1.question_id, v1.choice,
      array_agg(distinct v2.user_id) as cluster_users,
      count(distinct v2.user_id) as cluster_size
    from recent_votes v1
    join recent_votes v2
      on v2.question_id = v1.question_id
     and v2.choice = v1.choice
     and v2.created_at between v1.created_at and v1.created_at + coordination_window
    group by v1.question_id, v1.choice, v1.created_at
    having count(distinct v2.user_id) >= coordination_threshold
  ),
  flagged as (
    select distinct question_id, cluster_size, unnest(cluster_users) as user_id
    from clusters
  )
  insert into public.integrity_events (user_id, event_type, details, action_taken)
  select f.user_id, 'coordinated_voting',
    jsonb_build_object('question_id', f.question_id, 'cluster_size', f.cluster_size),
    'flagged'
  from flagged f
  where not exists (
    select 1 from public.integrity_events ie
    where ie.user_id = f.user_id
      and ie.event_type = 'coordinated_voting'
      and ie.details->>'question_id' = f.question_id::text
  );
  get diagnostics v_count = row_count;
  total_logged := total_logged + v_count;

  -- ----------------------------------------------------------------
  -- 3. new_account_surge (unchanged from 069/091)
  -- ----------------------------------------------------------------
  with recent_profiles as (
    select id, created_at
    from public.profiles
    where created_at >= now() - surge_lookback
  ),
  clusters as (
    select p1.id as anchor_id,
      array_agg(distinct p2.id) as cluster_users,
      count(distinct p2.id) as cluster_size
    from recent_profiles p1
    join recent_profiles p2
      on p2.created_at between p1.created_at and p1.created_at + surge_window
    group by p1.id, p1.created_at
    having count(distinct p2.id) >= surge_threshold
  ),
  flagged as (
    select distinct cluster_size, unnest(cluster_users) as user_id
    from clusters
  )
  insert into public.integrity_events (user_id, event_type, details, action_taken)
  select f.user_id, 'new_account_surge',
    jsonb_build_object('cluster_size', f.cluster_size, 'window', surge_window::text),
    'flagged'
  from flagged f
  where not exists (
    select 1 from public.integrity_events ie
    where ie.user_id = f.user_id
      and ie.event_type = 'new_account_surge'
  );
  get diagnostics v_count = row_count;
  total_logged := total_logged + v_count;

  -- ----------------------------------------------------------------
  -- 4. single_question_account (unchanged from 069/091)
  -- ----------------------------------------------------------------
  with candidates as (
    select p.id, p.created_at
    from public.profiles p
    where p.answers_count = 1
      and p.created_at <= now() - single_question_min_age
      and p.is_admin = false
  )
  insert into public.integrity_events (user_id, event_type, details, action_taken)
  select c.id, 'single_question_account',
    jsonb_build_object('account_age_days', extract(day from now() - c.created_at)::int),
    'flagged'
  from candidates c
  where not exists (
    select 1 from public.integrity_events ie
    where ie.user_id = c.id
      and ie.event_type = 'single_question_account'
  );
  get diagnostics v_count = row_count;
  total_logged := total_logged + v_count;

  return total_logged;
end;
$function$;

create or replace function public.check_supply_health()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_active_question_count int;
  v_engaged_user_count int;
  v_users_at_75pct_count int;
  v_pct_users_at_75pct numeric;
  -- Both floated by Aidan as a starting point when this was designed —
  -- adjust here if experience shows a different pair works better.
  v_user_completion_threshold numeric := 0.75;
  v_alert_pct_threshold numeric := 0.25;
begin
  perform public.prepare_owned_votes();

  select count(*) into v_active_question_count
  from public.questions
  where published_at is not null
    and published_at <= now()
    and archived_at is null;

  select count(*) into v_engaged_user_count
  from public.profiles
  where answers_count > 0;

  if v_active_question_count > 0 and v_engaged_user_count > 0 then
    select count(*) into v_users_at_75pct_count
    from public.profiles p
    where p.answers_count > 0
      and (
        select count(*)
        from pg_temp.owned_votes v
        join public.questions q on q.id = v.question_id
        where v.owner_id = p.id
          and q.published_at is not null
          and q.published_at <= now()
          and q.archived_at is null
      )::numeric >= v_user_completion_threshold * v_active_question_count;

    v_pct_users_at_75pct := v_users_at_75pct_count::numeric / v_engaged_user_count;

    if v_pct_users_at_75pct >= v_alert_pct_threshold then
      perform call_alert_function(
        'question_supply_low',
        'warning',
        format(
          '%s%% of engaged users (%s of %s) have answered at least %s%% of the %s currently active questions — worth publishing more.',
          round(v_pct_users_at_75pct * 100, 1),
          v_users_at_75pct_count,
          v_engaged_user_count,
          round(v_user_completion_threshold * 100, 1),
          v_active_question_count
        ),
        jsonb_build_object(
          'active_question_count', v_active_question_count,
          'engaged_user_count', v_engaged_user_count,
          'users_at_75pct_count', v_users_at_75pct_count,
          'pct_users_at_75pct', v_pct_users_at_75pct,
          'user_completion_threshold', v_user_completion_threshold,
          'alert_pct_threshold', v_alert_pct_threshold
        )
      );
    end if;
  else
    v_users_at_75pct_count := 0;
    v_pct_users_at_75pct := 0;
  end if;

  perform public.record_function_heartbeat(
    'check_supply_health',
    jsonb_build_object(
      'active_question_count', v_active_question_count,
      'engaged_user_count', v_engaged_user_count,
      'users_at_75pct_count', v_users_at_75pct_count,
      'pct_users_at_75pct', v_pct_users_at_75pct
    )
  );
end;
$function$;

create or replace function public.run_integrity_checks()
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  answers_count_issues integer;
  invalid_choices integer;
  duplicate_votes integer;
  pct_sum_issues integer;
  orphaned_changes integer;
begin
  perform public.prepare_owned_votes();

  select count(*) into answers_count_issues
  from (
    select p.id
    from profiles p
    left join pg_temp.owned_votes v on v.owner_id = p.id
    group by p.id, p.answers_count
    having p.answers_count != count(v.id)
  ) t;

  select count(*) into invalid_choices
  from votes
  where choice not in ('yes', 'ly', 'ln', 'no', 'dec');

  select count(*) into duplicate_votes
  from (
    select owner_id, question_id
    from pg_temp.owned_votes
    group by owner_id, question_id
    having count(*) > 1
  ) t;

  select count(*) into pct_sum_issues
  from votes
  where pct_yes_at_vote is not null
  and pct_no_at_vote is not null
  and pct_yes_at_vote + pct_no_at_vote != 100;

  select count(*) into orphaned_changes
  from pg_temp.owned_vote_changes vc
  left join pg_temp.owned_votes v on v.owner_id = vc.owner_id
  and v.question_id = vc.question_id
  where v.id is null;

  if answers_count_issues > 0 then
    perform log_anomaly_only(
      'integrity_check_failed', 'critical',
      jsonb_build_object('check', 'answers_count_mismatch', 'affected_rows', answers_count_issues)
    );
  end if;

  if invalid_choices > 0 then
    perform log_anomaly_only(
      'integrity_check_failed', 'critical',
      jsonb_build_object('check', 'invalid_choice_values', 'affected_rows', invalid_choices)
    );
  end if;

  if duplicate_votes > 0 then
    perform log_anomaly_only(
      'integrity_check_failed', 'critical',
      jsonb_build_object('check', 'duplicate_votes', 'affected_rows', duplicate_votes)
    );
  end if;

  if pct_sum_issues > 0 then
    perform log_anomaly_only(
      'integrity_check_failed', 'critical',
      jsonb_build_object('check', 'pct_sum_not_100', 'affected_rows', pct_sum_issues)
    );
  end if;

  if orphaned_changes > 0 then
    perform log_anomaly_only(
      'integrity_check_failed', 'critical',
      jsonb_build_object('check', 'orphaned_vote_changes', 'affected_rows', orphaned_changes)
    );
  end if;

  perform public.record_function_heartbeat('run_integrity_checks');
end;
$function$;

CREATE OR REPLACE FUNCTION public.calculate_badges()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  profile_record record;
  total_votes int;
  leaning_votes int;
  leaning_pct float;
  distinct_domains int;
  total_domains int;
  consecutive_definitive int;
  max_consecutive int;
  vote_record record;
  new_badges text[];
  old_badges text[];
  final_badges text[];
  added_badge text;
  comment_count int;
  max_replies_on_one_comment int;
  distinct_changed_questions int;
  distinct_resonated int;
  distinct_flagged int;
  distinct_articles_read int;
  founding_rank int;
  first_responder_count int;
  party_completed_count int;
  awards_given_count int;
  awards_received_count int;
  gold_stars_received_count int;
  already_notified boolean;
  notif_title text;
  notif_body text;
begin
  perform public.prepare_owned_votes();

  select count(distinct domain) into total_domains
  from public.questions
  where published_at is not null;

  for profile_record in select id, badges, created_at, longest_streak from public.profiles loop
    new_badges := '{}';
    old_badges := coalesce(profile_record.badges, '{}');

    -- Votes: total, leaning pct, and domain coverage
    select
      count(*),
      count(*) filter (where v.choice in ('ly', 'ln')),
      count(distinct q.domain)
    into total_votes, leaning_votes, distinct_domains
    from pg_temp.owned_votes v
    join public.questions q on q.id = v.question_id
    where v.owner_id = profile_record.id;

    -- Ultra-Definitive: 100+ votes, less than 10% leaning
    if total_votes >= 100 then
      leaning_pct := leaning_votes::float / total_votes::float;
      if leaning_pct < 0.10 then
        new_badges := array_append(new_badges, 'ultra-definitive');
      end if;
    end if;

    -- Civically Engaged / Voice of the People: total votes cast
    if total_votes >= 100 then
      new_badges := array_append(new_badges, 'civically-engaged');
    end if;
    if total_votes >= 500 then
      new_badges := array_append(new_badges, 'voice-of-the-people');
    end if;

    -- Well-Rounded: voted in every domain currently published
    if total_domains > 0 and distinct_domains >= total_domains then
      new_badges := array_append(new_badges, 'well-rounded');
    end if;

    -- Calculate max consecutive definitive votes (unchanged from before)
    consecutive_definitive := 0;
    max_consecutive := 0;

    for vote_record in
      select choice from pg_temp.owned_votes
      where owner_id = profile_record.id
      order by created_at asc
    loop
      if vote_record.choice in ('yes', 'no') then
        consecutive_definitive := consecutive_definitive + 1;
        if consecutive_definitive > max_consecutive then
          max_consecutive := consecutive_definitive;
        end if;
      else
        consecutive_definitive := 0;
      end if;
    end loop;

    if max_consecutive >= 20 then
      new_badges := array_append(new_badges, 'decisive-streak');
    end if;
    if max_consecutive >= 50 then
      new_badges := array_append(new_badges, 'super-decisive-streak');
    end if;

    -- Conversationalist / Town Crier: comments + replies posted
    select count(*) into comment_count
    from public.comments
    where user_id = profile_record.id and is_deleted = false;

    if comment_count >= 50 then
      new_badges := array_append(new_badges, 'conversationalist');
    end if;
    if comment_count >= 100 then
      new_badges := array_append(new_badges, 'town-crier');
    end if;

    -- Conversation Starter / Lightning Rod: most direct replies on any
    -- one comment the user wrote
    select coalesce(max(reply_count), 0) into max_replies_on_one_comment
    from (
      select count(*) as reply_count
      from public.comments r
      join public.comments c on c.id = r.parent_id
      where c.user_id = profile_record.id and r.is_deleted = false
      group by r.parent_id
    ) reply_counts;

    if max_replies_on_one_comment >= 10 then
      new_badges := array_append(new_badges, 'conversation-starter');
    end if;
    if max_replies_on_one_comment >= 50 then
      new_badges := array_append(new_badges, 'lightning-rod');
    end if;

    -- On a Roll / Unstoppable / Constant as the Sun: longest_streak is a
    -- high-water mark (protected elsewhere from ever decreasing), so
    -- these are safe against today's streak resetting to 0.
    if coalesce(profile_record.longest_streak, 0) >= 7 then
      new_badges := array_append(new_badges, 'on-a-roll');
    end if;
    if coalesce(profile_record.longest_streak, 0) >= 30 then
      new_badges := array_append(new_badges, 'unstoppable');
    end if;
    if coalesce(profile_record.longest_streak, 0) >= 100 then
      new_badges := array_append(new_badges, 'constant-as-the-sun');
    end if;

    -- Open Minded: changed vote on N distinct questions (not N total
    -- change events — someone flip-flopping on one question shouldn't
    -- count the same as genuine reconsideration across many)
    select count(distinct question_id) into distinct_changed_questions
    from pg_temp.owned_vote_changes
    where owner_id = profile_record.id;

    if distinct_changed_questions >= 10 then
      new_badges := array_append(new_badges, 'open-minded');
    end if;

    -- Ripple Maker / Amplifier: resonated with N distinct comments
    select count(distinct comment_id) into distinct_resonated
    from public.comment_resonances
    where user_id = profile_record.id;

    if distinct_resonated >= 20 then
      new_badges := array_append(new_badges, 'ripple-maker');
    end if;
    if distinct_resonated >= 50 then
      new_badges := array_append(new_badges, 'amplifier');
    end if;

    -- Watchful Eye / Guardian of Truth: flagged N distinct comments
    select count(distinct comment_id) into distinct_flagged
    from public.comment_flags
    where user_id = profile_record.id;

    if distinct_flagged >= 10 then
      new_badges := array_append(new_badges, 'watchful-eye');
    end if;
    if distinct_flagged >= 50 then
      new_badges := array_append(new_badges, 'guardian-of-truth');
    end if;

    -- Diligent Researcher / Master Researcher: read the Make Up My Mind
    -- articles behind N distinct questions
    select count(distinct question_id) into distinct_articles_read
    from public.article_views
    where user_id = profile_record.id;

    if distinct_articles_read >= 10 then
      new_badges := array_append(new_badges, 'diligent-researcher');
    end if;
    if distinct_articles_read >= 50 then
      new_badges := array_append(new_badges, 'diligent-researcher-2');
    end if;

    -- Founding Member: one of the first 500 accounts by signup order.
    -- Fixed by created_at, so this rank never changes retroactively.
    select count(*) into founding_rank
    from public.profiles p2
    where p2.created_at <= profile_record.created_at;

    if founding_rank <= 500 then
      new_badges := array_append(new_badges, 'founding-member');
    end if;

    -- First Responder: among the first 10 voters on a question, on 10
    -- different questions. Ranks each voter on every question this user
    -- voted on, then counts how many of THIS user's own votes landed in
    -- the top 10 for their question.
    select count(*) into first_responder_count
    from (
      select v.owner_id,
             row_number() over (partition by v.question_id order by v.created_at asc) as vote_rank
      from pg_temp.owned_votes v
      where v.question_id in (
        select question_id from pg_temp.owned_votes where owner_id = profile_record.id
      )
    ) ranked
    where ranked.owner_id = profile_record.id
      and ranked.vote_rank <= 10;

    if first_responder_count >= 10 then
      new_badges := array_append(new_badges, 'first-responder');
    end if;

    -- Party Starter: completed at least one ?Party! (as host or guest --
    -- both roles are rows in question_party_participants, and only a
    -- party that's actually reached 'completed' counts, not one that
    -- merely expired with some answers in it).
    select count(*) into party_completed_count
    from public.question_party_participants qpp
    join public.question_parties qp on qp.id = qpp.party_id
    where qpp.user_id = profile_record.id and qp.status = 'completed';

    if party_completed_count >= 1 then
      new_badges := array_append(new_badges, 'party-starter');
    end if;

    -- Award-Giver: given 25+ Comment Awards (any type/cost mix).
    select count(*) into awards_given_count
    from public.comment_awards
    where giver_id = profile_record.id;

    if awards_given_count >= 25 then
      new_badges := array_append(new_badges, 'award-giver');
    end if;

    -- Well-Regarded: received 25+ Comment Awards on your own comments
    -- (any type/cost mix -- see migration 105's header for why this
    -- deliberately doesn't exclude the negative award types).
    select count(*) into awards_received_count
    from public.comment_awards ca
    join public.comments c on c.id = ca.comment_id
    where c.user_id = profile_record.id;

    if awards_received_count >= 25 then
      new_badges := array_append(new_badges, 'well-regarded');
    end if;

    -- Gold Standard: received at least one Gold Star specifically.
    select count(*) into gold_stars_received_count
    from public.comment_awards ca
    join public.comments c on c.id = ca.comment_id
    where c.user_id = profile_record.id and ca.award_type = 'gold-star';

    if gold_stars_received_count >= 1 then
      new_badges := array_append(new_badges, 'gold-standard');
    end if;


    -- Merge additively: once earned, a badge stays earned even if the
    -- activity that earned it is later partially undone (see header).
    select array(
      select distinct b from unnest(old_badges || new_badges) as b order by b
    ) into final_badges;

    update public.profiles
    set badges = final_badges
    where id = profile_record.id;

    -- Notify only for badges that are newly present versus before this
    -- run (unchanged logic, now covering all 25 badges) — and only if a
    -- badge_earned notification with this exact title doesn't already
    -- exist for this user. That second check matters on this migration's
    -- first run specifically: several accounts (this app's own included)
    -- already have real badge_earned notifications for badges that
    -- profiles.badges never actually contained, from whatever produced
    -- those before this fix existed. Without the check, backfilling
    -- profiles.badges for the first time would read as "all of these are
    -- newly earned" and re-notify for every one of them.
    foreach added_badge in array new_badges loop
      if not (old_badges @> array[added_badge]) then
        notif_title := case added_badge
            when 'ultra-definitive' then '🎯 You earned Ultra-Definitive!'
            when 'decisive-streak' then '🔥 You earned Decisive Streak!'
            when 'super-decisive-streak' then '⚡ You earned Super Decisive Streak!'
            when 'civically-engaged' then '🗳️ You earned Civically Engaged!'
            when 'voice-of-the-people' then '🌍 You earned Voice of the People!'
            when 'conversationalist' then '💬 You earned Conversationalist!'
            when 'town-crier' then '📢 You earned Town Crier!'
            when 'conversation-starter' then '🗣️ You earned Conversation Starter!'
            when 'lightning-rod' then '⚡ You earned Lightning Rod!'
            when 'on-a-roll' then '🔥 You earned On a Roll!'
            when 'unstoppable' then '🌋 You earned Unstoppable!'
            when 'constant-as-the-sun' then '☀️ You earned Constant as the Sun!'
            when 'ripple-maker' then '🌊 You earned Ripple Maker!'
            when 'amplifier' then '🔊 You earned Amplifier!'
            when 'watchful-eye' then '🛡️ You earned Watchful Eye!'
            when 'guardian-of-truth' then '⚖️ You earned Guardian of Truth!'
            when 'founding-member' then '🏛️ You earned Founding Member!'
            when 'well-rounded' then '🧭 You earned Well-Rounded!'
            when 'open-minded' then '🔄 You earned Open Minded!'
            when 'first-responder' then '⏱️ You earned First Responder!'
            when 'diligent-researcher' then '📚 You earned Diligent Researcher!'
            when 'diligent-researcher-2' then '📖 You earned Master Researcher!'
            when 'party-starter' then '🎉 You earned Party Starter!'
            when 'award-giver' then '🎁 You earned Award-Giver!'
            when 'well-regarded' then '🏅 You earned Well-Regarded!'
            when 'gold-standard' then '🌟 You earned Gold Standard!'
            else 'You earned a new badge!'
          end;
        notif_body := case added_badge
            when 'ultra-definitive' then 'You''ve cast 100+ votes with less than 10% leaning. Your conviction is unmatched.'
            when 'decisive-streak' then 'You''ve cast 20 consecutive definitive yes/no votes. That''s real conviction.'
            when 'super-decisive-streak' then '50 consecutive definitive votes. You are in rare company.'
            when 'civically-engaged' then 'You''ve voted on 100 questions. Your voice is being heard.'
            when 'voice-of-the-people' then 'You''ve voted on 500 questions. Your reach is remarkable.'
            when 'conversationalist' then 'You''ve shared 50 comments or replies. You''re part of the conversation.'
            when 'town-crier' then 'You''ve shared 100 comments or replies. Your voice carries far.'
            when 'conversation-starter' then 'One of your comments has 10 direct replies. You started something.'
            when 'lightning-rod' then 'One of your comments has 50 direct replies. You really struck a nerve.'
            when 'on-a-roll' then 'You''ve kept a 7-day voting streak going.'
            when 'unstoppable' then 'You''ve kept a 30-day voting streak going.'
            when 'constant-as-the-sun' then 'You''ve kept a 100-day voting streak going. Reliable as sunrise.'
            when 'ripple-maker' then 'You''ve resonated with 20 different comments.'
            when 'amplifier' then 'You''ve resonated with 50 different comments.'
            when 'watchful-eye' then 'You''ve flagged 10 comments for review. Thanks for helping keep things honest.'
            when 'guardian-of-truth' then 'You''ve flagged 50 comments for review.'
            when 'founding-member' then 'You were one of the first 500 people to join senseUS.'
            when 'well-rounded' then 'You''ve voted in every domain on the platform.'
            when 'open-minded' then 'You''ve changed your mind on 10 different questions — genuine reconsideration.'
            when 'first-responder' then 'You''ve been among the first 10 voters on 10 different questions.'
            when 'diligent-researcher' then 'You''ve read the articles behind 10 questions.'
            when 'diligent-researcher-2' then 'You''ve read the articles behind 50 questions.'
            when 'party-starter' then 'You completed your first ?Party! -- nice work getting everyone to the finish line.'
            when 'award-giver' then 'You''ve given 25 Comment Awards. Thanks for recognizing good conversation.'
            when 'well-regarded' then 'Your comments have received 25 Comment Awards from other people.'
            when 'gold-standard' then 'Someone gave one of your comments a Gold Star -- the highest Comment Award there is.'
            else 'Keep voting to unlock more badges.'
          end;

        select exists(
          select 1 from public.notifications
          where user_id = profile_record.id
            and type = 'badge_earned'
            and title = notif_title
        ) into already_notified;

        if not already_notified then
          insert into public.notifications (user_id, type, priority, title, body, action_url)
          values (profile_record.id, 'badge_earned', 'high', notif_title, notif_body, '/profile');
        end if;
      end if;
    end loop;

  end loop;

  perform public.record_function_heartbeat('calculate_badges');
end;
$function$;
