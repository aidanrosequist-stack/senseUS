-- senseUS: minimum group size for country breakdowns in exports
--
-- Found in an external security review (2026-12-04): the results-by-
-- country report (migration 114) shows every country, however few
-- respondents it has. In an export handed to a business, a row like
-- "Iceland: 1 respondent, voted No" could point to a specific person.
--
-- Aidan's decision: a minimum group of 10. This adds an export version
-- of the report; the admin screen keeps using
-- get_question_country_results() with full detail, since only admins
-- see it.
--
-- Rules, applied in this order:
--   1. A country (including "not set") with fewer than p_min_group
--      respondents is folded into one 'OTHER' row.
--   2. If that 'OTHER' row itself has fewer than p_min_group
--      respondents, it is left out entirely.
--   3. Verified-only figures are blanked (null) for any row with fewer
--      than p_min_group verified respondents, since that is a small
--      group too. Its "all respondents" figures still show.
-- Percentages use the same weighted-over-weighted formula as 114.
--
-- Also fixes 114's get_question_country_results(): a group with no yes or
-- leaning-yes votes showed its yes-side % as blank instead of 0%, because
-- the sum over zero rows is null. Both functions now treat it as 0. The
-- body below is 114's, unchanged apart from that.

CREATE OR REPLACE FUNCTION public.get_question_country_results_for_export(
  p_question_id uuid,
  p_as_of timestamp with time zone DEFAULT NULL,
  p_min_group integer DEFAULT 10
)
 RETURNS TABLE(
   country_code text,
   respondents bigint,
   verified_respondents bigint,
   yes_count bigint,
   ly_count bigint,
   ln_count bigint,
   no_count bigint,
   verified_yes_count bigint,
   verified_ly_count bigint,
   verified_ln_count bigint,
   verified_no_count bigint,
   pct_yes_side numeric,
   verified_pct_yes_side numeric
 )
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.is_admin_user() then
    raise exception 'Unauthorized.';
  end if;

  if p_min_group is null or p_min_group < 1 then
    raise exception 'p_min_group must be at least 1.';
  end if;

  return query
  with scoped as (
    select v.country_code::text as cc, v.choice, v.country_verified, v.integrity_weight_at_vote as w
    from public.votes v
    where v.question_id = p_question_id
      and (p_as_of is null or v.created_at <= p_as_of)
  ),
  sizes as (
    select s.cc, count(*) as n
    from scoped s
    group by s.cc
  ),
  grouped as (
    select case when z.n >= p_min_group then s.cc else 'OTHER' end as grp, s.*
    from scoped s
    join sizes z on z.cc is not distinct from s.cc
  ),
  agg as (
    select
      g.grp,
      count(*) as n_all,
      count(*) filter (where g.country_verified) as n_ver,
      count(*) filter (where g.choice = 'yes') as y,
      count(*) filter (where g.choice = 'ly') as ly,
      count(*) filter (where g.choice = 'ln') as ln,
      count(*) filter (where g.choice = 'no') as n,
      count(*) filter (where g.choice = 'yes' and g.country_verified) as vy,
      count(*) filter (where g.choice = 'ly' and g.country_verified) as vly,
      count(*) filter (where g.choice = 'ln' and g.country_verified) as vln,
      count(*) filter (where g.choice = 'no' and g.country_verified) as vn,
      round(100 * coalesce(sum(g.w) filter (where g.choice in ('yes', 'ly')), 0)
        / nullif(sum(g.w) filter (where g.choice in ('yes', 'ly', 'ln', 'no')), 0), 1) as pct,
      round(100 * coalesce(sum(g.w) filter (where g.choice in ('yes', 'ly') and g.country_verified), 0)
        / nullif(sum(g.w) filter (where g.choice in ('yes', 'ly', 'ln', 'no') and g.country_verified), 0), 1) as vpct
    from grouped g
    group by g.grp
  )
  select
    a.grp,
    a.n_all,
    case when a.n_ver >= p_min_group then a.n_ver end,
    a.y, a.ly, a.ln, a.n,
    case when a.n_ver >= p_min_group then a.vy end,
    case when a.n_ver >= p_min_group then a.vly end,
    case when a.n_ver >= p_min_group then a.vln end,
    case when a.n_ver >= p_min_group then a.vn end,
    a.pct,
    case when a.n_ver >= p_min_group then a.vpct end
  from agg a
  where a.grp is distinct from 'OTHER' or a.n_all >= p_min_group
  order by case when a.grp = 'OTHER' then 2 when a.grp is null then 1 else 0 end, a.n_all desc, a.grp;
end;
$function$;

GRANT EXECUTE ON FUNCTION public.get_question_country_results_for_export(uuid, timestamp with time zone, integer) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_question_country_results_for_export(uuid, timestamp with time zone, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_question_country_results_for_export(uuid, timestamp with time zone, integer) FROM anon;

INSERT INTO public.intentionally_public_functions (function_name, note) VALUES
  ('get_question_country_results_for_export', 'Admin-only results-by-country report for exports (AdminQuestionTrend XLSX/PDF), with small groups folded or blanked so no row describes fewer than p_min_group (default 10) respondents. Granted to authenticated so the admin''s own session can call it; raises Unauthorized for anyone who isn''t is_admin_user(). Migration 116 (2026-12-04).')
ON CONFLICT (function_name) DO UPDATE SET note = EXCLUDED.note;

-- ---- Fix for 114's on-screen report: 0% instead of blank ----
CREATE OR REPLACE FUNCTION public.get_question_country_results(p_question_id uuid, p_as_of timestamp with time zone DEFAULT NULL)
 RETURNS TABLE(
   country_code text,
   respondents bigint,
   verified_respondents bigint,
   yes_count bigint,
   ly_count bigint,
   ln_count bigint,
   no_count bigint,
   verified_yes_count bigint,
   verified_ly_count bigint,
   verified_ln_count bigint,
   verified_no_count bigint,
   pct_yes_side numeric,
   verified_pct_yes_side numeric
 )
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.is_admin_user() then
    raise exception 'Unauthorized.';
  end if;

  return query
  select
    v.country_code::text,
    count(*),
    count(*) filter (where v.country_verified),
    count(*) filter (where v.choice = 'yes'),
    count(*) filter (where v.choice = 'ly'),
    count(*) filter (where v.choice = 'ln'),
    count(*) filter (where v.choice = 'no'),
    count(*) filter (where v.choice = 'yes' and v.country_verified),
    count(*) filter (where v.choice = 'ly' and v.country_verified),
    count(*) filter (where v.choice = 'ln' and v.country_verified),
    count(*) filter (where v.choice = 'no' and v.country_verified),
    round(100 * coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice in ('yes', 'ly')), 0)
      / nullif(sum(v.integrity_weight_at_vote) filter (where v.choice in ('yes', 'ly', 'ln', 'no')), 0), 1),
    round(100 * coalesce(sum(v.integrity_weight_at_vote) filter (where v.choice in ('yes', 'ly') and v.country_verified), 0)
      / nullif(sum(v.integrity_weight_at_vote) filter (where v.choice in ('yes', 'ly', 'ln', 'no') and v.country_verified), 0), 1)
  from public.votes v
  where v.question_id = p_question_id
    and (p_as_of is null or v.created_at <= p_as_of)
  group by v.country_code
  order by count(*) desc, v.country_code nulls last;
end;
$function$;
