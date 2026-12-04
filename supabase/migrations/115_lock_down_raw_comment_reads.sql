-- senseUS: stop exposing comment authors and likers through the raw tables
--
-- Found in an external security review (2026-12-04), confirmed:
-- migrations 061 and 109 moved the comment feed onto
-- get_conversation_comments(), which never sends another user's account
-- ID and resolves "anonymous" names server-side. But the raw tables were
-- still readable around it. Any signed-in user could query
--   comments            -> every comment's user_id, plus the author's
--                          vote at comment time (vote_choice_at_comment,
--                          original/previous_vote_choice)
--   comment_resonances  -> which account liked which comment
-- directly through the API. That links all of an "anonymous" person's
-- comments and stances across the site by account ID, and shows anyone's
-- likes.
--
-- Nothing in the app needs those direct reads for other people's rows:
-- the feed, pins, reply counts and awards all go through SECURITY
-- DEFINER functions, and the app's own direct queries are only for the
-- signed-in user's own comments and likes (Conversation.jsx) or admin
-- screens. No realtime subscription uses these tables.
--
--   1. comments: SELECT limited to your own rows, plus admins.
--   2. comment_resonances: SELECT limited to your own likes, plus admins.
--   3. Liking a comment: the INSERT policy used to check, by reading
--      comments as the liker, that the comment exists and isn't their
--      own. With (1) in place that read would only ever see the liker's
--      own comments, so liking anyone else's comment would fail. The
--      check moves into can_resonate_with_comment(), SECURITY DEFINER,
--      with the same rule as before: the comment exists, isn't yours,
--      and isn't on a pulled question (the old read applied the comments
--      SELECT policy, which hid pulled questions from non-admins).

-- ---- 1. comments ----
DROP POLICY IF EXISTS "Authenticated users can view comments" ON public.comments;
CREATE POLICY "Users can view own comments" ON public.comments
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = user_id OR public.is_admin_user());

-- ---- 2. comment_resonances ----
DROP POLICY IF EXISTS "Authenticated users can view resonances" ON public.comment_resonances;
CREATE POLICY "Users can view own resonances" ON public.comment_resonances
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = user_id OR public.is_admin_user());

-- ---- 3. Liking: same rule, checked with definer rights ----
CREATE OR REPLACE FUNCTION public.can_resonate_with_comment(p_comment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select exists (
    select 1
    from public.comments c
    join public.questions q on q.id = c.question_id
    where c.id = p_comment_id
      and c.user_id <> auth.uid()
      and q.pulled_at is null
  );
$function$;

-- Policies run with the caller's privileges, so the liker needs EXECUTE.
GRANT EXECUTE ON FUNCTION public.can_resonate_with_comment(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.can_resonate_with_comment(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.can_resonate_with_comment(uuid) FROM anon;

INSERT INTO public.intentionally_public_functions (function_name, note) VALUES
  ('can_resonate_with_comment', 'Used by the "Users can insert own resonances" policy on comment_resonances (migration 115). Returns only true/false for one comment id: whether it exists, is not the caller''s own, and is not on a pulled question. Reveals nothing about the comment''s author.')
ON CONFLICT (function_name) DO UPDATE SET note = EXCLUDED.note;

DROP POLICY IF EXISTS "Users can insert own resonances" ON public.comment_resonances;
CREATE POLICY "Users can insert own resonances" ON public.comment_resonances
  FOR INSERT TO public
  WITH CHECK (auth.uid() = user_id AND public.can_resonate_with_comment(comment_id));
