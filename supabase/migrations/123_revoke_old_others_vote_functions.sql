-- senseUS: switch off the old functions that read other people's votes
-- by user_id (follow-up to 122, step 5 of the vote pseudonymization plan)
--
-- The app now uses the compare-votes and party-results edge functions
-- (verified live by Aidan, 2026-12-09), so these are no longer called:
--   get_comparison(uuid)        let any signed-in user read the votes of
--                               ANY account whose ID they passed (the gap
--                               122 closed for the app; this closes it
--                               for direct calls too)
--   get_party_results(text)     replaced by get_party_results_for (122)
--   get_commenter_vote_choices  unused since comments store the author's
--                               vote (vote_choice_at_comment)
-- They're only revoked here, and dropped with votes.user_id in step 6.

REVOKE EXECUTE ON FUNCTION public.get_comparison(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_party_results(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_commenter_vote_choices(uuid, uuid[]) FROM PUBLIC, anon, authenticated;

delete from public.intentionally_public_functions
where function_name in ('get_comparison', 'get_party_results', 'get_commenter_vote_choices');
