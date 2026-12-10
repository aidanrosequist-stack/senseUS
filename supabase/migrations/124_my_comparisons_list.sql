-- senseUS: list your comparisons in the ?Party! tab
--
-- Aidan (2026-12-09): old comparisons were hard to find -- there was no
-- list, only the notification or the original link. Compare moves from
-- the History tab to the ?Party! tab, under its own heading, with a list
-- of your comparisons.
--
-- get_my_comparisons(): the caller's comparisons that are worth showing:
--   * accepted ones, whether you sent or received them
--   * ones you sent that are still waiting (not expired)
-- Declined and expired ones are left out. For accepted ones, the other
-- person's display fields are returned with the same masking as
-- get_public_profiles (109): no first name for anonymous accounts, no
-- last initial for anonymous / first-name-only ones.

CREATE OR REPLACE FUNCTION public.get_my_comparisons()
 RETURNS TABLE(
   token text,
   status text,
   i_sent boolean,
   created_at timestamptz,
   expires_at timestamptz,
   other_first_name text,
   other_last_initial character(1),
   other_display_preference text,
   other_anon_name text,
   other_avatar text
 )
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select
    ct.token,
    ct.status,
    ct.sender_id = auth.uid() as i_sent,
    ct.created_at,
    ct.expires_at,
    case when p.display_preference = 'anon' then null else p.first_name end,
    case when p.display_preference in ('anon', 'first_only') then null else p.last_initial end,
    p.display_preference,
    p.anon_name,
    p.avatar
  from public.comparison_tokens ct
  left join public.profiles p
    on p.id = case when ct.sender_id = auth.uid() then ct.recipient_id else ct.sender_id end
  where auth.uid() is not null
    and (
      (ct.status = 'accepted' and auth.uid() in (ct.sender_id, ct.recipient_id))
      or (ct.status = 'pending' and ct.sender_id = auth.uid() and ct.expires_at > now())
    )
  order by ct.created_at desc
  limit 200;
$function$;

GRANT EXECUTE ON FUNCTION public.get_my_comparisons() TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_my_comparisons() FROM PUBLIC, anon;

INSERT INTO public.intentionally_public_functions (function_name, note) VALUES
  ('get_my_comparisons', 'Client RPC (Activity ?Party! tab) -- only the caller''s own comparisons via auth.uid(); the other person''s name masked like get_public_profiles.')
ON CONFLICT (function_name) DO UPDATE SET note = EXCLUDED.note;
