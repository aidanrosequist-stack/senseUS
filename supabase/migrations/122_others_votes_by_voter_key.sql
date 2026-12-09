-- senseUS: features that need other people's votes find them by voter_key
-- (step 5 of the vote pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- After step 6, votes won't carry user_id, so anything that needs
-- SOMEONE ELSE's votes has to get their voter_key from the senseus-keys
-- project at the moment it's needed. Like the nightly jobs (119), a
-- main-project edge function fetches the keys and passes them to a
-- service_role-only function for that one call; nothing is stored.
--
--   1. get_comparison_for(caller, token, keys)  -- Compare. Replaces
--      get_comparison(p_other_id), which showed any signed-in user the
--      votes of ANY account whose ID they passed (noted as an accepted
--      risk in 051). This one only answers the sender or recipient of an
--      ACCEPTED comparison, for the other person on that comparison.
--      Called by the compare-votes edge function.
--   2. get_party_results_for(caller, token, keys)  -- ?Party! results.
--      get_party_results (104) with auth.uid() replaced by the caller the
--      edge function verified, and participants' votes found by their
--      voter_key. Called by the party-results edge function.
--   3. broadcast_admin_notification (040): "active" now means
--      profiles.last_vote_at within 30 days (set by cast_vote on every
--      vote or change) instead of reading votes.user_id.
--
-- Account deletion and data exports (edge functions) look up the
-- person's voter_key and delete / export their votes by it; no SQL needed.
-- The old get_comparison / get_party_results stay callable until the
-- frontend has switched (next migration revokes them).

-- ---- 1. Compare ----
CREATE OR REPLACE FUNCTION public.get_comparison_for(p_caller_id uuid, p_token text, p_keys jsonb)
 RETURNS TABLE(question_id uuid, mine text, theirs text, question_text text, domain text)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_tok public.comparison_tokens%rowtype;
  v_other uuid;
  v_my_key text;
  v_their_key text;
begin
  select * into v_tok from public.comparison_tokens ct where ct.token = p_token;

  if v_tok.id is null or v_tok.status <> 'accepted' or p_caller_id is null
     or p_caller_id not in (v_tok.sender_id, v_tok.recipient_id) then
    raise exception 'Comparison not found.';
  end if;

  v_other := case when v_tok.sender_id = p_caller_id then v_tok.recipient_id else v_tok.sender_id end;
  v_my_key := p_keys ->> p_caller_id::text;
  v_their_key := p_keys ->> v_other::text;

  if v_my_key !~ '^[0-9a-f]{64}$' or v_their_key !~ '^[0-9a-f]{64}$' or v_my_key is null or v_their_key is null then
    raise exception 'Missing voter_key for one side of the comparison.';
  end if;

  return query
    select
      mv.question_id,
      mv.choice as mine,
      tv.choice as theirs,
      q.text as question_text,
      q.domain
    from public.votes mv
    join public.votes tv
      on tv.question_id = mv.question_id
     and tv.voter_key = v_their_key
    join public.questions q
      on q.id = mv.question_id
    where mv.voter_key = v_my_key
      and mv.choice <> 'dec'
      and tv.choice <> 'dec';
end;
$function$;

-- ---- 2. ?Party! results ----
CREATE OR REPLACE FUNCTION public.get_party_results_for(p_caller_id uuid, p_token text, p_keys jsonb)
 RETURNS TABLE(
   party_id uuid,
   party_status text,
   party_name text,
   expires_at timestamptz,
   completed_at timestamptz,
   participant_number integer,
   display_name text,
   is_host boolean,
   is_mine boolean,
   question_id uuid,
   question_number integer,
   question_text text,
   question_category text,
   choice text
 )
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_row public.question_parties%rowtype;
  v_all_answered boolean;
  v_effective_status text;
begin
  if p_caller_id is null then
    raise exception 'Unauthorized.';
  end if;
  if p_keys is null or jsonb_typeof(p_keys) <> 'object' then
    raise exception 'p_keys must be a JSON object of user_id -> voter_key';
  end if;

  select * into v_row from public.question_parties where invite_token = p_token;

  if v_row.id is null then
    raise exception 'Party not found.';
  end if;

  if not exists(
    select 1 from public.question_party_participants
    where question_party_participants.party_id = v_row.id and user_id = p_caller_id
  ) then
    raise exception 'You have not joined this party.';
  end if;

  -- Lazy completion check -- only matters while still nominally open; an
  -- already-completed or already-expired party can't un-complete.
  if v_row.status = 'open' then
    select
      (select count(*) from public.question_party_participants qpp3 where qpp3.party_id = v_row.id) >= v_row.capacity
      and not exists(
        select 1 from public.question_party_participants qpp
        where qpp.party_id = v_row.id and qpp.submitted_at is null
      )
    into v_all_answered;

    if v_all_answered then
      update public.question_parties
      set status = 'completed', completed_at = now()
      where id = v_row.id
      returning * into v_row;

      insert into public.notifications (user_id, type, priority, title, body, action_url)
      select
        qpp.user_id,
        'party_completed',
        'normal',
        '🎊 Your ?Party! results are in',
        'Everyone has answered — see how your group compares.',
        '/party/' || p_token
      from public.question_party_participants qpp
      where qpp.party_id = v_row.id;
    end if;
  end if;

  v_effective_status := case when v_row.status = 'open' and now() >= v_row.expires_at then 'expired' else v_row.status end;

  -- Still genuinely in progress -- withhold the question-level breakdown
  -- entirely rather than trust the caller not to ask early.
  if v_effective_status = 'open' then
    return query
      select
        v_row.id,
        v_effective_status,
        v_row.party_name,
        v_row.expires_at,
        v_row.completed_at,
        null::integer,
        null::text,
        null::boolean,
        null::boolean,
        null::uuid,
        null::integer,
        null::text,
        null::text,
        null::text;
    return;
  end if;

  return query
    with ranked_participants as (
      select
        qpp.user_id,
        qpp.is_host,
        (row_number() over (order by qpp.is_host desc, qpp.joined_at asc))::integer as participant_number
      from public.question_party_participants qpp
      where qpp.party_id = v_row.id
    )
    select
      v_row.id as party_id,
      v_effective_status as party_status,
      v_row.party_name,
      v_row.expires_at,
      v_row.completed_at,
      rp.participant_number,
      case
        when p.display_preference = 'anon' then coalesce(p.anon_name, 'Someone')
        when p.display_preference = 'first_only' then coalesce(p.first_name, 'Someone')
        else coalesce(p.first_name || ' ' || p.last_initial || '.', 'Someone')
      end as display_name,
      rp.is_host,
      (rp.user_id = p_caller_id) as is_mine,
      q.id as question_id,
      q.question_number,
      q.text as question_text,
      q.category as question_category,
      v.choice
    from ranked_participants rp
    join public.profiles p on p.id = rp.user_id
    cross join public.question_party_questions qpq
    join public.questions q on q.id = qpq.question_id
    left join public.votes v on v.question_id = qpq.question_id and v.voter_key = (p_keys ->> rp.user_id::text)
    where qpq.party_id = v_row.id
    order by q.question_number, rp.participant_number;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.get_comparison_for(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_party_results_for(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_comparison_for(uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_party_results_for(uuid, text, jsonb) TO service_role;

-- ---- 3. Broadcast audience "active" ----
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
      (p_audience <> 'active' or p.last_vote_at >= now() - interval '30 days')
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
    (p_audience <> 'active' or p.last_vote_at >= now() - interval '30 days')
    and (p_audience not in ('country', 'country_age') or p_country_code is null or p.country_code = p_country_code)
    and (p_audience not in ('age', 'country_age') or p_age_min is null or p.birth_year <= v_current_year - p_age_min)
    and (p_audience not in ('age', 'country_age') or p_age_max is null or p.birth_year >= v_current_year - p_age_max);

  get diagnostics v_count = row_count;

  return query select v_count;
end;
$function$;
