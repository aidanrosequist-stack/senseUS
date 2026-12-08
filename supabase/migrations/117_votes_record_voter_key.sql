-- senseUS: votes start recording the scrambled voter_key (step 2 of the
-- vote pseudonymization plan)
--
-- Plan: claude/senseUS-vote-pseudonymization-plan.md (project notes).
-- Step 1 (key-project/, voter-key-hook) puts
--   voter_key = HMAC-SHA256(secret, user_id)
-- into every login token. This migration starts storing it on votes and
-- vote changes, ALONGSIDE user_id. Nothing reads voter_key yet and no
-- behavior changes: votes work exactly as before. Existing votes get
-- theirs in step 3 (a one-time conversion through the key project);
-- after that, reads switch to voter_key and user_id is dropped.
--
--   1. votes.voter_key, vote_changes.voter_key: 64 lowercase hex
--      characters or null, indexed for the later read switch.
--   2. voter_key_for(user_id): the voter_key claim from the current
--      request's signed token, but ONLY when the token belongs to that
--      same user (auth.uid() = user_id) and the claim is well-formed;
--      otherwise null. So a vote written for someone else (an admin or
--      service job) never gets the writer's key, and a token issued
--      before the hook existed simply yields null.
--   3. secure_vote_fields(): 114's body (the latest) plus: a new vote
--      takes voter_key_for(user_id); a changed vote keeps its key, or
--      gets one if it had none and its own voter is the one changing it.
--      A client-supplied voter_key is always overwritten.
--   4. log_vote_change(): 004's body (the latest) plus voter_key on each
--      vote_changes row. This trigger runs before secure_vote_fields
--      (trigger names sort that way), so it resolves the key itself the
--      same way rather than relying on NEW.voter_key.
--
-- Note for step 3: because (3) overwrites voter_key on every write that
-- isn't the voter's own, the one-time conversion of existing votes must
-- run with the vote triggers disabled (as 114's backfill did).

-- ---- 1. Columns ----
alter table public.votes
  add column if not exists voter_key text
    constraint votes_voter_key_format check (voter_key ~ '^[0-9a-f]{64}$');
alter table public.vote_changes
  add column if not exists voter_key text
    constraint vote_changes_voter_key_format check (voter_key ~ '^[0-9a-f]{64}$');

create index if not exists votes_voter_key_idx on public.votes (voter_key);
create index if not exists vote_changes_voter_key_idx on public.vote_changes (voter_key);

comment on column public.votes.voter_key is
  'HMAC-SHA256 of the voter''s login ID, keyed with a secret held only in the separate senseus-keys project. Set server-side from the voter''s signed token (migration 117).';

-- ---- 2. voter_key from the current token, for that user only ----
CREATE OR REPLACE FUNCTION public.voter_key_for(p_user_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  claim text;
begin
  if p_user_id is null or auth.uid() is distinct from p_user_id then
    return null;
  end if;
  claim := auth.jwt() ->> 'voter_key';
  if claim ~ '^[0-9a-f]{64}$' then
    return claim;
  end if;
  return null;
exception when others then
  return null;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.voter_key_for(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.voter_key_for(uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.voter_key_for(uuid) FROM authenticated;

-- ---- 3. Stamp voter_key on votes ----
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
begin
  if new.choice not in ('yes','ly','ln','no','dec') then
    raise exception 'Invalid vote choice.';
  end if;

  -- integrity_weight_at_vote is set from the server only, at first
  -- vote, from the voter's own current weight. Changing a vote never
  -- updates it — documented behavior, see AUDIT_NOTES.md. The client
  -- has no influence over this value at all now.
  if tg_op = 'INSERT' then
    select integrity_weight, country_code into current_weight, current_country
    from public.profiles
    where id = new.user_id;

    new.integrity_weight_at_vote := coalesce(current_weight, 1.0000);

    -- NEW (114): the voter's country at the moment they vote, and whether
    -- it matches the country their verified phone number belongs to.
    -- Never trusted from the client, same as integrity_weight_at_vote.
    new.country_code := current_country;
    new.country_verified := public.vote_country_verified(new.user_id, current_country);

    -- NEW (117): the voter's scrambled voter_key, from their own signed
    -- login token. Never trusted from the client.
    new.voter_key := public.voter_key_for(new.user_id);
  else
    new.integrity_weight_at_vote := old.integrity_weight_at_vote;
    -- A changed vote keeps the country it was first cast under.
    new.country_code := old.country_code;
    new.country_verified := old.country_verified;
    -- NEW (117): keep it; if this vote predates voter_key, fill it in when
    -- its own voter changes it (their token carries the key).
    new.voter_key := coalesce(old.voter_key, public.voter_key_for(new.user_id));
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

-- ---- 4. Record voter_key on vote changes ----
CREATE OR REPLACE FUNCTION public.log_vote_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  insert into vote_changes (question_id, user_id, voter_key, previous_choice, new_choice, changed_at)
  values (
    new.question_id,
    new.user_id,
    coalesce(old.voter_key, public.voter_key_for(new.user_id)),
    old.choice,
    new.choice,
    now()
  );
  new.change_count := coalesce(old.change_count, 0) + 1;
  return new;
end;
$function$;
