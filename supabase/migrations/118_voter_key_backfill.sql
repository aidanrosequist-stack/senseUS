-- senseUS: fill voter_key on existing votes (step 3 of the vote
-- pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- Since 117, new votes and vote changes record voter_key from the
-- voter's own login token. Older rows have none. The main database can't
-- compute voter_key itself (the secret lives only in the senseus-keys
-- project), so the backfill-voter-keys edge function does it:
--
--   loop: voter_key_backfill_pending()  -> up to 500 login IDs missing a key
--         key project voter-key-lookup  -> their voter_keys
--         voter_key_backfill_apply()     -> writes them
--
-- The functions are service_role only. Nothing reads voter_key yet;
-- user_id stays on every row until step 6. Safe to run again any time:
-- it only fills rows whose voter_key is null (e.g. votes cast while the
-- sign-in hook was off).
--
-- Safety check: if a login ID already has a voter_key on some row (from
-- its own token since 117) and the key project returns a DIFFERENT key
-- for it, the whole batch is refused and nothing is written. That would
-- mean the hook and the lookup function aren't using the same
-- VOTER_KEY_SECRET.
--
-- Writing a voter_key must skip two vote triggers:
--   secure_vote_fields_trigger: would replace the key (it only trusts
--     the voter's own token) and recompute pct_yes/no_at_vote.
--   block_archived_votes: would refuse rows on archived questions.
-- They're disabled only inside the apply transaction, as 114's backfill
-- did. ALTER TABLE holds a lock until that transaction ends, so a vote
-- cast at the same moment waits a fraction of a second and then runs
-- with both triggers back on; no vote can slip through without them.
-- on_vote_change_log only fires when choice changes, and vote_changes'
-- only trigger is AFTER INSERT, so neither is affected.

-- ---- Which login IDs still need a key ----
CREATE OR REPLACE FUNCTION public.voter_key_backfill_pending(p_limit integer DEFAULT 500)
 RETURNS TABLE(user_id uuid)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select u.user_id
  from (
    select v.user_id from public.votes v where v.voter_key is null and v.user_id is not null
    union
    select c.user_id from public.vote_changes c where c.voter_key is null and c.user_id is not null
  ) u
  order by u.user_id
  limit least(greatest(coalesce(p_limit, 500), 1), 500);
$function$;

-- ---- Progress / verification counts ----
CREATE OR REPLACE FUNCTION public.voter_key_backfill_status()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'votes_total',            (select count(*) from public.votes),
    'votes_with_key',         (select count(*) from public.votes where voter_key is not null),
    'votes_missing_key',      (select count(*) from public.votes where voter_key is null and user_id is not null),
    'vote_changes_total',     (select count(*) from public.vote_changes),
    'vote_changes_with_key',  (select count(*) from public.vote_changes where voter_key is not null),
    'vote_changes_missing_key', (select count(*) from public.vote_changes where voter_key is null and user_id is not null),
    'voters_missing_key',     (select count(*) from public.voter_key_backfill_pending(500)),
    -- Must be 0: one login ID should only ever have one voter_key.
    'voters_with_conflicting_keys', (
      select count(*) from (
        select user_id from (
          select user_id, voter_key from public.votes where voter_key is not null
          union
          select user_id, voter_key from public.vote_changes where voter_key is not null
        ) k
        group by user_id
        having count(distinct voter_key) > 1
      ) bad
    )
  );
$function$;

-- ---- Write a batch of keys ----
-- p_keys: {"<user_id>": "<64 hex voter_key>", ...}, at most 500.
CREATE OR REPLACE FUNCTION public.voter_key_backfill_apply(p_keys jsonb, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  n_keys integer;
  n_bad integer;
  n_conflicts integer;
  votes_updated integer := 0;
  changes_updated integer := 0;
begin
  if p_keys is null or jsonb_typeof(p_keys) <> 'object' then
    raise exception 'p_keys must be a JSON object of user_id -> voter_key';
  end if;

  select count(*) into n_keys from jsonb_object_keys(p_keys);
  if n_keys = 0 or n_keys > 500 then
    raise exception 'p_keys must hold 1 to 500 entries (got %)', n_keys;
  end if;

  select count(*) into n_bad
  from jsonb_each(p_keys) e
  where e.key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or jsonb_typeof(e.value) <> 'string'
     or (e.value #>> '{}') !~ '^[0-9a-f]{64}$';
  if n_bad > 0 then
    raise exception '% entries in p_keys are not a lowercase user_id -> 64-hex voter_key', n_bad;
  end if;

  create temporary table if not exists _voter_key_batch (user_id uuid primary key, voter_key text not null) on commit drop;
  truncate _voter_key_batch;
  insert into _voter_key_batch (user_id, voter_key)
  select e.key::uuid, e.value #>> '{}' from jsonb_each(p_keys) e;

  -- Safety check against keys already recorded from login tokens.
  select count(*) into n_conflicts
  from _voter_key_batch b
  where exists (select 1 from public.votes v where v.user_id = b.user_id and v.voter_key is not null and v.voter_key <> b.voter_key)
     or exists (select 1 from public.vote_changes c where c.user_id = b.user_id and c.voter_key is not null and c.voter_key <> b.voter_key);
  if n_conflicts > 0 then
    raise exception 'voter_key mismatch for % login ID(s): the key project returned a different key than their sign-in token carried. Nothing was written. Check that voter-key-hook and voter-key-lookup use the same VOTER_KEY_SECRET.', n_conflicts;
  end if;

  if p_dry_run then
    select count(*) into votes_updated from public.votes v join _voter_key_batch b using (user_id) where v.voter_key is null;
    select count(*) into changes_updated from public.vote_changes c join _voter_key_batch b using (user_id) where c.voter_key is null;
    return jsonb_build_object('dry_run', true, 'keys', n_keys, 'votes_would_update', votes_updated, 'vote_changes_would_update', changes_updated);
  end if;

  alter table public.votes disable trigger secure_vote_fields_trigger;
  alter table public.votes disable trigger block_archived_votes;

  update public.votes v
  set voter_key = b.voter_key
  from _voter_key_batch b
  where v.user_id = b.user_id and v.voter_key is null;
  get diagnostics votes_updated = row_count;

  alter table public.votes enable trigger secure_vote_fields_trigger;
  alter table public.votes enable trigger block_archived_votes;

  update public.vote_changes c
  set voter_key = b.voter_key
  from _voter_key_batch b
  where c.user_id = b.user_id and c.voter_key is null;
  get diagnostics changes_updated = row_count;

  return jsonb_build_object('dry_run', false, 'keys', n_keys, 'votes_updated', votes_updated, 'vote_changes_updated', changes_updated);
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.voter_key_backfill_pending(integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.voter_key_backfill_status() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.voter_key_backfill_apply(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.voter_key_backfill_pending(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.voter_key_backfill_status() TO service_role;
GRANT EXECUTE ON FUNCTION public.voter_key_backfill_apply(jsonb, boolean) TO service_role;
