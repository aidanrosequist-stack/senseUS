// Results-by-country data for the admin report (AdminCountryResults.jsx)
// and AdminQuestionTrend's XLSX/PDF exports. Backed by
// get_question_country_results() (migration 114).

import { countryName } from "./countries";

export const VERIFIED_EXPLANATION =
  "Verified = the respondent's chosen country matches the country of their verified phone number.";

// Exports never show a group smaller than this (Aidan, 2026-12-04):
// smaller countries fold into "Other countries", and verified figures
// under it are left blank. Enforced in the database by
// get_question_country_results_for_export() (migration 116).
export const EXPORT_MIN_GROUP = 10;

export const SUPPRESSION_NOTE =
  `To protect individuals, groups smaller than ${EXPORT_MIN_GROUP} are not shown: countries with fewer than ${EXPORT_MIN_GROUP} respondents are combined into "Other countries", and verified figures are left blank where fewer than ${EXPORT_MIN_GROUP} respondents are verified.`;

export function countryLabel(code) {
  if (code === "OTHER") return `Other countries (under ${EXPORT_MIN_GROUP} each)`;
  return code ? countryName(code) : "Not set";
}

// Shared with AdminQuestionTrend's exports. asOf (a Date, optional)
// limits the counts to votes cast up to that moment.
export async function fetchCountryResults(supabase, questionId, asOf) {
  const { data, error } = await supabase.rpc("get_question_country_results", {
    p_question_id: questionId,
    p_as_of: asOf ? asOf.toISOString() : null,
  });
  if (error) throw new Error(error.message);
  return (data || []).map(toNumbers);
}

// Same report for exports to businesses: small groups folded or blanked
// server-side (see EXPORT_MIN_GROUP). Blanked figures come back as null.
export async function fetchCountryResultsForExport(supabase, questionId, asOf) {
  const { data, error } = await supabase.rpc("get_question_country_results_for_export", {
    p_question_id: questionId,
    p_as_of: asOf ? asOf.toISOString() : null,
    p_min_group: EXPORT_MIN_GROUP,
  });
  if (error) throw new Error(error.message);
  return (data || []).map(toNumbers);
}

const NUMERIC_FIELDS = [
  "respondents", "verified_respondents",
  "yes_count", "ly_count", "ln_count", "no_count",
  "verified_yes_count", "verified_ly_count", "verified_ln_count", "verified_no_count",
  "pct_yes_side", "verified_pct_yes_side",
];

// Postgres bigint/numeric arrive as strings; null stays null.
function toNumbers(row) {
  const out = { ...row };
  for (const k of NUMERIC_FIELDS) out[k] = row[k] == null ? null : Number(row[k]);
  return out;
}

// Picks the "all" or "verified" figures out of a row.
export function rowFigures(row, verifiedOnly) {
  return verifiedOnly
    ? {
        respondents: row.verified_respondents,
        yes: row.verified_yes_count,
        ly: row.verified_ly_count,
        ln: row.verified_ln_count,
        no: row.verified_no_count,
        pctYesSide: row.verified_pct_yes_side,
      }
    : {
        respondents: row.respondents,
        yes: row.yes_count,
        ly: row.ly_count,
        ln: row.ln_count,
        no: row.no_count,
        pctYesSide: row.pct_yes_side,
      };
}
