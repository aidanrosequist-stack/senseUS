// AdminQuestionTrend.jsx
//
// "Question Trend" — per-question vote-stance history, from publication
// to today, in either a 4-line (yes/ly/ln/no) or 2-line (yes+ly vs ln+no)
// view, plus an embedded per-question export tool (XLSX/PDF, with
// date-range presets including a custom start/end). Moved as-is out of
// the old "Reports" tab (AdminReports.jsx) into its own component,
// rendered at the top of the Questions tab.
//
// Backed by question_snapshots, which take_question_snapshots() populates
// daily and never prunes (see migration 000).
//
// Usage: import into Admin.jsx and render at the top of the Questions
// tab, e.g.
//   {tab === 'questions' && (
//     <div>
//       <AdminQuestionTrend supabase={supabase} />
//       ...existing Questions tab content...
//     </div>
//   )}

import { useEffect, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { jsPDF } from "jspdf";
import "jspdf-autotable"; // side-effect import: patches doc.autoTable(...) onto jsPDF's prototype
import * as XLSX from "xlsx";
import AdminCountryResults from "./AdminCountryResults";
import { EXPORT_MIN_GROUP, SUPPRESSION_NOTE, VERIFIED_EXPLANATION, countryLabel, fetchCountryResultsForExport } from "../lib/countryResults";

const EXPORT_MIN_GROUP_LABEL = String(EXPORT_MIN_GROUP);

// Same palette Activity.jsx uses for the 4 vote choices (VOTE_COLORS), so
// a stance reads the same color here as it does on the voting UI itself.
const STANCE_COLORS = {
  yes: "#6d8a1c",
  ly: "#d9c01a",
  ln: "#c2731f",
  no: "#c21f1f",
};
// Combined-mode colors: same green/red family as the individual yes/no
// stances above, just for the merged (yes+ly) vs (ln+no) split.
const COMBINED_COLORS = {
  yes: "#4d621d",
  no: "#7a1313",
};

// question_snapshots stores yes_votes/ly_votes/ln_votes/no_votes as raw
// counts (see take_question_snapshots() in migration 000) — this turns a
// day's raw counts into a percentage of that day's total, matching how
// pct_yes/pct_no are already computed server-side.
function pctOf(count, total) {
  if (!total) return 0;
  return Math.round((Number(count) / Number(total)) * 1000) / 10; // 1 decimal
}

export default function AdminQuestionTrend({ supabase }) {
  const [trendSearch, setTrendSearch] = useState("");
  const [trendResults, setTrendResults] = useState([]);
  const [trendSearching, setTrendSearching] = useState(false);
  const [trendQuestion, setTrendQuestion] = useState(null);
  const [trendSnapshots, setTrendSnapshots] = useState([]);
  const [trendMode, setTrendMode] = useState("4"); // "4" = all stances, "2" = yes+ly vs ln+no
  const [trendUnit, setTrendUnit] = useState("pct"); // "pct" = % of day's votes, "count" = raw vote counts
  const [trendLoading, setTrendLoading] = useState(false);
  const [trendError, setTrendError] = useState(null);
  const [exportFormat, setExportFormat] = useState("xlsx"); // "xlsx" | "pdf"
  const [exportLoading, setExportLoading] = useState(false);
  // "all" | "7d" | "30d" | "365d" | "custom" — scopes both the daily
  // history rows/chart and the live vote/comment totals (as-of the
  // range's end date) to a window, so a report can match "since last
  // month" instead of always being a lifetime snapshot.
  const [exportRangePreset, setExportRangePreset] = useState("all");
  const [exportCustomStart, setExportCustomStart] = useState("");
  const [exportCustomEnd, setExportCustomEnd] = useState("");

  // Debounced question search — queries `questions` directly (same
  // "Authenticated users can view published questions" / "Admins can do
  // everything" policies every other page already relies on) rather than
  // a dedicated search RPC, since none of the ones referenced elsewhere
  // in the schema (admin_search_questions, search_questions) are
  // actually called from anywhere in src/ today and this is already
  // admin-only.
  useEffect(() => {
    const q = trendSearch.trim();
    if (q.length < 2) {
      setTrendResults([]);
      return;
    }
    setTrendSearching(true);
    const handle = setTimeout(async () => {
      const { data, error: searchErr } = await supabase
        .from("questions")
        .select("id, text, domain, category, question_number, created_at, published_at, human_moderation_required, is_sponsored")
        .not("published_at", "is", null)
        .ilike("text", `%${q}%`)
        .order("published_at", { ascending: false })
        .limit(15);
      if (!searchErr) setTrendResults(data || []);
      setTrendSearching(false);
    }, 300);
    return () => clearTimeout(handle);
  }, [trendSearch, supabase]);

  async function selectTrendQuestion(question) {
    setTrendQuestion(question);
    setTrendResults([]);
    setTrendSearch("");
    setTrendError(null);
    setTrendLoading(true);
    // Full un-pruned history for this one question, oldest first — daily
    // snapshots have accumulated since its publish date (see
    // take_question_snapshots() in migration 000; nothing here is ever
    // pruned).
    const { data, error: snapErr } = await supabase
      .from("question_snapshots")
      .select("snapshot_date, pct_yes, pct_no, total_votes, yes_votes, ly_votes, ln_votes, no_votes")
      .eq("question_id", question.id)
      .order("snapshot_date", { ascending: true });
    if (snapErr) {
      setTrendError("Couldn't load snapshot history: " + snapErr.message);
      setTrendSnapshots([]);
    } else {
      setTrendSnapshots(
        (data || []).map((s) => ({
          date: s.snapshot_date,
          // Percentage of that day's votes, per stance.
          yesPct: pctOf(s.yes_votes, s.total_votes),
          lyPct: pctOf(s.ly_votes, s.total_votes),
          lnPct: pctOf(s.ln_votes, s.total_votes),
          noPct: pctOf(s.no_votes, s.total_votes),
          // Raw vote counts, per stance — straight from the snapshot row.
          yesCount: Number(s.yes_votes) || 0,
          lyCount: Number(s.ly_votes) || 0,
          lnCount: Number(s.ln_votes) || 0,
          noCount: Number(s.no_votes) || 0,
          // Combined yes+ly vs ln+no, both units. Percentage uses the
          // already-rounded pct_yes/pct_no columns (same values
          // Activity.jsx's trend indicator uses); count is summed here
          // since question_snapshots only stores the combined percentage,
          // not a combined count column.
          combinedYesPct: s.pct_yes,
          combinedNoPct: s.pct_no,
          combinedYesCount: (Number(s.yes_votes) || 0) + (Number(s.ly_votes) || 0),
          combinedNoCount: (Number(s.ln_votes) || 0) + (Number(s.no_votes) || 0),
          total_votes: s.total_votes,
        }))
      );
    }
    setTrendLoading(false);
  }

  // Converts a "#rrggbb" string (all the STANCE_COLORS/COMBINED_COLORS
  // values already use this format) into the [r, g, b] triple
  // jsPDF's setDrawColor/setFillColor/setTextColor expect.
  function hexToRgb(hex) {
    const clean = hex.replace("#", "");
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }

  // Draws the same trend line(s) currently shown on screen directly
  // into the PDF with jsPDF's own vector line-drawing primitives —
  // deliberately not a rasterized snapshot of the on-screen recharts
  // SVG (no html2canvas dependency, no tainted-canvas/CORS surface,
  // and the output stays crisp at any zoom since it's real vector
  // content, not a bitmap).
  function drawTrendChartOnPdf(doc, x, y, width, height, snapshots, mode, unit, font) {
    if (font) doc.setFont(font, "normal");
    const series =
      mode === "4"
        ? [
            { key: unit === "pct" ? "yesPct" : "yesCount", name: "Yes", color: STANCE_COLORS.yes },
            { key: unit === "pct" ? "lyPct" : "lyCount", name: "Leaning yes", color: STANCE_COLORS.ly },
            { key: unit === "pct" ? "lnPct" : "lnCount", name: "Leaning no", color: STANCE_COLORS.ln },
            { key: unit === "pct" ? "noPct" : "noCount", name: "No", color: STANCE_COLORS.no },
          ]
        : [
            { key: unit === "pct" ? "combinedYesPct" : "combinedYesCount", name: "Yes + Leaning yes", color: COMBINED_COLORS.yes },
            { key: unit === "pct" ? "combinedNoPct" : "combinedNoCount", name: "No + Leaning no", color: COMBINED_COLORS.no },
          ];

    const chartH = height - 14; // reserve room for the legend row below the plot
    const allValues = series.flatMap((s) => snapshots.map((p) => Number(p[s.key]) || 0));
    const maxVal = unit === "pct" ? 100 : Math.max(1, ...allValues);
    const minVal = 0;

    const plotX = (i) => x + (snapshots.length <= 1 ? 0 : (i / (snapshots.length - 1)) * width);
    const plotY = (v) => y + chartH - ((v - minVal) / (maxVal - minVal || 1)) * chartH;

    // Axes
    doc.setDrawColor(200, 200, 200);
    doc.setLineWidth(0.2);
    doc.line(x, y, x, y + chartH);
    doc.line(x, y + chartH, x + width, y + chartH);

    // Y-axis ticks (min/mid/max)
    doc.setFontSize(7);
    doc.setTextColor(140, 140, 140);
    [minVal, (minVal + maxVal) / 2, maxVal].forEach((v) => {
      const yy = plotY(v);
      doc.text(`${Math.round(v)}${unit === "pct" ? "%" : ""}`, x - 2, yy, { align: "right", baseline: "middle" });
    });

    // X-axis ticks — first, middle, last date, so a dense history doesn't overlap
    const tickIdxs = snapshots.length <= 1 ? [0] : [0, Math.floor((snapshots.length - 1) / 2), snapshots.length - 1];
    [...new Set(tickIdxs)].forEach((i) => {
      doc.text(String(snapshots[i]?.date ?? ""), plotX(i), y + chartH + 5, { align: "center" });
    });

    // One polyline per series
    series.forEach((s) => {
      const [r, g, b] = hexToRgb(s.color);
      doc.setDrawColor(r, g, b);
      doc.setLineWidth(0.5);
      for (let i = 1; i < snapshots.length; i++) {
        const v0 = Number(snapshots[i - 1][s.key]) || 0;
        const v1 = Number(snapshots[i][s.key]) || 0;
        doc.line(plotX(i - 1), plotY(v0), plotX(i), plotY(v1));
      }
    });

    // Legend row, wrapped left-to-right beneath the plot
    let legendX = x;
    const legendY = y + height - 3;
    doc.setFontSize(8);
    series.forEach((s) => {
      const [r, g, b] = hexToRgb(s.color);
      doc.setFillColor(r, g, b);
      doc.rect(legendX, legendY - 2.5, 3, 3, "F");
      doc.setTextColor(60, 60, 60);
      doc.text(s.name, legendX + 4.5, legendY);
      legendX += doc.getTextWidth(s.name) + 14;
    });
  }

  // Turns the export range control into either null ("all time" — no
  // filtering at all, the original behavior) or a concrete
  // { start, end, label } window. "end" always gets pushed to the last
  // millisecond of its day so an inclusive day-granularity pick (e.g.
  // "custom end = 2026-09-18") doesn't clip that day's own snapshot/
  // votes/comments.
  function resolveExportRange() {
    const now = new Date();
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    function daysBack(n) {
      const start = new Date(endOfToday);
      start.setDate(start.getDate() - (n - 1));
      start.setHours(0, 0, 0, 0);
      return start;
    }

    switch (exportRangePreset) {
      case "7d":
        return { start: daysBack(7), end: endOfToday, label: "Last 7 days" };
      case "30d":
        return { start: daysBack(30), end: endOfToday, label: "Last 30 days" };
      case "365d":
        return { start: daysBack(365), end: endOfToday, label: "Last year" };
      case "custom": {
        if (!exportCustomStart || !exportCustomEnd) return "invalid";
        const start = new Date(exportCustomStart + "T00:00:00");
        const end = new Date(exportCustomEnd + "T23:59:59.999");
        if (end < start) return "invalid";
        return { start, end, label: `${exportCustomStart} to ${exportCustomEnd}` };
      }
      default:
        return null; // "all"
    }
  }

  function filterSnapshotsByRange(snapshots, range) {
    if (!range) return snapshots;
    return snapshots.filter((s) => {
      const d = new Date(s.date + "T00:00:00");
      return d >= range.start && d <= range.end;
    });
  }

  // Filesystem-safe slug for a range label, used in export filenames.
  function rangeFileSuffix(range) {
    if (!range) return "";
    if (range.label === "Last 7 days") return "-last-7-days";
    if (range.label === "Last 30 days") return "-last-30-days";
    if (range.label === "Last year") return "-last-year";
    return `-${exportCustomStart}_to_${exportCustomEnd}`;
  }

  // Converts a fetched Response's body into a base64 string — used for
  // both the logo image and the two Merriweather font files, all pulled
  // in as same-origin static assets (no external network call, so this
  // works the same in dev, in this sandbox's build, and in prod).
  async function fetchAsBase64(url) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`${url} responded ${resp.status}`);
    const buf = await resp.arrayBuffer();
    let binary = "";
    const bytes = new Uint8Array(buf);
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  // Registers Merriweather (regular + bold) on this jsPDF instance from
  // two static font files, so the exported PDF's type matches the rest
  // of the app instead of jsPDF's default Helvetica. jsPDF's font
  // embedding only accepts raw TrueType/OpenType data, not the woff2
  // Google Fonts serves browsers by default, so this reads two local
  // .ttf files under public/fonts/ rather than fetching Google's CDN —
  // see the delivery notes for how to add them. Falls back to jsPDF's
  // built-in "times" (a serif, so still closer to Merriweather than the
  // Helvetica default) if either the files are missing OR jsPDF can't
  // actually use them once registered — some jsPDF builds throw deep
  // inside their own font-metrics code ("Cannot read properties of
  // undefined (reading 'widths')") for a custom embedded font that
  // addFont() accepted without error, so registering successfully isn't
  // proof the font is safe to hand to autoTable/getTextWidth. The canary
  // below actually exercises both weights the same way the real export
  // will, right after loading, so that failure mode gets caught here —
  // in a spot with an obvious fallback — instead of mid-export with a
  // half-drawn PDF. Either way this function never throws.
  async function loadPdfFont(doc) {
    try {
      const [regular, bold] = await Promise.all([
        fetchAsBase64("/fonts/Merriweather-Regular.ttf"),
        fetchAsBase64("/fonts/Merriweather-Bold.ttf"),
      ]);
      doc.addFileToVFS("Merriweather-Regular.ttf", regular);
      doc.addFileToVFS("Merriweather-Bold.ttf", bold);
      doc.addFont("Merriweather-Regular.ttf", "Merriweather", "normal");
      doc.addFont("Merriweather-Bold.ttf", "Merriweather", "bold");

      // Canary: do the same thing autoTable/getTextWidth will do later
      // (measure text in both weights) right now, while a failure is
      // still cheap to recover from.
      doc.setFont("Merriweather", "normal");
      doc.getTextWidth("senseUS export canary 0123456789");
      doc.setFont("Merriweather", "bold");
      doc.getTextWidth("senseUS export canary 0123456789");

      return "Merriweather";
    } catch (err) {
      console.warn(
        "senseUS PDF export: Merriweather isn't usable in this build of jsPDF (" +
          err.message +
          ") — falling back to Times."
      );
      return "times";
    }
  }

  // Pulls the two pieces of data this screen doesn't already have loaded:
  // live, exact vote tallies by choice (the snapshot history is daily and
  // by stance percentage/count, not a single up-to-the-second total) and
  // comment counts. Both are simple client queries against tables every
  // signed-in user can already read a scoped slice of — nothing new
  // needed at the database layer. "asOf", when given, caps both to rows
  // created by that instant, so a scoped export (e.g. "last month") reads
  // as of that window's end rather than always pulling today's live
  // totals.
  async function fetchExportExtras(questionId, asOf) {
    // Each of these is its own independent query-builder chain (not
    // reused/derived from another) on purpose — postgrest-js's filter
    // methods mutate and return `this`, so branching off a shared
    // builder (e.g. adding is_flagged onto a copy of the comment-count
    // query) would silently mutate the original too.
    const asOfIso = asOf ? asOf.toISOString() : null;

    let voteQuery = supabase.from("votes").select("choice").eq("question_id", questionId);
    if (asOfIso) voteQuery = voteQuery.lte("created_at", asOfIso);

    let commentQuery = supabase
      .from("comments")
      .select("*", { count: "exact", head: true })
      .eq("question_id", questionId)
      .eq("is_deleted", false);
    if (asOfIso) commentQuery = commentQuery.lte("created_at", asOfIso);

    let flaggedQuery = supabase
      .from("comments")
      .select("*", { count: "exact", head: true })
      .eq("question_id", questionId)
      .eq("is_deleted", false)
      .eq("is_flagged", true);
    if (asOfIso) flaggedQuery = flaggedQuery.lte("created_at", asOfIso);

    const [{ data: voteRows, error: voteErr }, { count: commentCount, error: commentErr }, { count: flaggedCount, error: flagErr }] =
      await Promise.all([voteQuery, commentQuery, flaggedQuery]);
    if (voteErr || commentErr || flagErr) {
      throw new Error((voteErr || commentErr || flagErr).message);
    }
    const tallies = { yes: 0, ly: 0, ln: 0, no: 0, dec: 0 };
    (voteRows || []).forEach((v) => {
      if (tallies[v.choice] !== undefined) tallies[v.choice] += 1;
    });
    const totalVotes = (voteRows || []).length;
    // Exports go to businesses, so small groups are folded/blanked (migration 116).
    const countryRows = await fetchCountryResultsForExport(supabase, questionId, asOf);
    return { tallies, totalVotes, commentCount: commentCount || 0, flaggedCount: flaggedCount || 0, countryRows };
  }

  async function exportQuestionReport() {
    if (!trendQuestion) return;
    const range = resolveExportRange();
    if (range === "invalid") {
      setTrendError("Pick both a start and end date for a custom range (end can't be before start).");
      return;
    }
    setExportLoading(true);
    setTrendError(null);
    try {
      const scopedSnapshots = filterSnapshotsByRange(trendSnapshots, range);
      const extras = await fetchExportExtras(trendQuestion.id, range ? range.end : null);
      if (exportFormat === "xlsx") {
        exportQuestionXlsx(trendQuestion, scopedSnapshots, extras, range);
      } else {
        await exportQuestionPdf(trendQuestion, scopedSnapshots, extras, trendMode, trendUnit, range);
      }
    } catch (err) {
      setTrendError("Couldn't build export: " + err.message);
    } finally {
      setExportLoading(false);
    }
  }

  function questionFileBase(question, range) {
    const numberPart = question.question_number != null ? `q${question.question_number}` : question.id.slice(0, 8);
    return `senseus-${numberPart}${rangeFileSuffix(range)}`;
  }

  // "By Country" sheet: every respondent and verified-only, side by side,
  // so a B2B report can lead with the verified figures.
  function countryResultsSheet(countryRows) {
    const header = [
      "Country", "Respondents", "Verified respondents",
      "Yes", "Leaning yes", "Leaning no", "No", "Yes side %",
      "Verified yes", "Verified leaning yes", "Verified leaning no", "Verified no", "Verified yes side %",
    ];
    const small = `<${EXPORT_MIN_GROUP_LABEL}`;
    const body = countryRows.map((r) => [
      countryLabel(r.country_code), r.respondents, r.verified_respondents ?? small,
      r.yes_count, r.ly_count, r.ln_count, r.no_count, r.pct_yes_side ?? "",
      r.verified_yes_count ?? small, r.verified_ly_count ?? small, r.verified_ln_count ?? small, r.verified_no_count ?? small,
      r.verified_respondents == null ? small : (r.verified_pct_yes_side ?? ""),
    ]);
    const sheet = XLSX.utils.aoa_to_sheet([
      header,
      ...body,
      [],
      [VERIFIED_EXPLANATION],
      ["Yes side % = yes + leaning yes as a share of all four stances, integrity-weighted."],
      [SUPPRESSION_NOTE],
    ]);
    sheet["!cols"] = [{ wch: 20 }, ...header.slice(1).map(() => ({ wch: 14 }))];
    return sheet;
  }

  function exportQuestionXlsx(question, snapshots, extras, range) {
    const summaryRows = [
      ["Question", question.text],
      ["Question #", question.question_number ?? "—"],
      ["Category", question.category ?? "—"],
      ["Domain", question.domain ?? "—"],
      ["Created", question.created_at ? new Date(question.created_at).toLocaleString() : "—"],
      ["Published", question.published_at ? new Date(question.published_at).toLocaleString() : "—"],
      ["Human moderation required", question.human_moderation_required ? "Yes" : "No"],
      ["Sponsored", question.is_sponsored ? "Yes" : "No"],
      ["Range", range ? range.label : "All time"],
      [],
      [range ? `Total votes (as of ${range.label})` : "Total votes (live)", extras.totalVotes],
      ["Yes", extras.tallies.yes],
      ["Leaning yes", extras.tallies.ly],
      ["Leaning no", extras.tallies.ln],
      ["No", extras.tallies.no],
      ["Declined to answer", extras.tallies.dec],
      [],
      ["Total comments", extras.commentCount],
      ["Flagged comments", extras.flaggedCount],
      [],
      ["Exported", new Date().toLocaleString()],
    ];
    const summarySheet = XLSX.utils.aoa_to_sheet(summaryRows);
    summarySheet["!cols"] = [{ wch: 28 }, { wch: 60 }];

    const historyHeader = [
      "Date",
      "Yes votes",
      "Leaning-yes votes",
      "Leaning-no votes",
      "No votes",
      "Total votes",
      "Yes %",
      "Leaning-yes %",
      "Leaning-no %",
      "No %",
      "Combined Yes+LY %",
      "Combined No+LN %",
    ];
    const historyRows = snapshots.map((s) => [
      s.date,
      s.yesCount,
      s.lyCount,
      s.lnCount,
      s.noCount,
      s.total_votes,
      s.yesPct,
      s.lyPct,
      s.lnPct,
      s.noPct,
      s.combinedYesPct,
      s.combinedNoPct,
    ]);
    const historySheet = XLSX.utils.aoa_to_sheet([historyHeader, ...historyRows]);
    historySheet["!cols"] = historyHeader.map(() => ({ wch: 14 }));

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, summarySheet, "Summary");
    XLSX.utils.book_append_sheet(workbook, historySheet, "Daily History");
    XLSX.utils.book_append_sheet(workbook, countryResultsSheet(extras.countryRows), "By Country");
    XLSX.writeFile(workbook, `${questionFileBase(question, range)}.xlsx`);
  }

  async function exportQuestionPdf(question, snapshots, extras, mode, unit, range) {
    const doc = new jsPDF({ unit: "mm", format: "a4" });
    const pageWidth = doc.internal.pageSize.getWidth();
    const margin = 15;

    // "Merriweather" if the two font files are present under public/fonts
    // (see delivery notes), else jsPDF's built-in "times" as a serif
    // fallback that never fails.
    const font = await loadPdfFont(doc);
    doc.setFont(font, "normal");

    // Header: logo top-left, "sense"/"US" in the site's real two colors
    // (black "sense", green "US" — matches Header.jsx; the export used to
    // render the whole wordmark in green).
    const logoTop = 8;
    const logoSize = 16;
    let wordmarkX = margin;
    try {
      const logoDataUrl = "data:image/png;base64," + (await fetchAsBase64("/senseUS-logo.png"));
      doc.addImage(logoDataUrl, "PNG", margin, logoTop, logoSize, logoSize);
      wordmarkX = margin + logoSize + 4;
    } catch (err) {
      console.warn("senseUS PDF export: couldn't load the logo image (" + err.message + ")");
    }

    const wordmarkBaseline = logoTop + logoSize / 2 + 2;
    doc.setFontSize(15);
    doc.setFont(font, "normal");
    doc.setTextColor(26, 26, 26); // #1A1A1A — matches Header.jsx's "sense"
    doc.text("sense", wordmarkX, wordmarkBaseline);
    const senseWidth = doc.getTextWidth("sense");
    doc.setFont(font, "bold");
    doc.setTextColor(109, 166, 39); // #6da627 — matches Header.jsx's "US"
    doc.text("US", wordmarkX + senseWidth, wordmarkBaseline);

    doc.setFont(font, "normal");
    doc.setFontSize(7);
    doc.setTextColor(107, 114, 128); // #6B7280 — same gray as Header.jsx's tagline
    doc.text("THE societal media platform", wordmarkX, wordmarkBaseline + 5);

    let cursorY = logoTop + logoSize + 8;

    doc.setFont(font, "bold");
    doc.setFontSize(14);
    doc.setTextColor(30, 30, 30);
    const titleLines = doc.splitTextToSize(question.text, pageWidth - margin * 2);
    doc.text(titleLines, margin, cursorY);
    cursorY += titleLines.length * 6 + 4;

    doc.setFont(font, "normal");
    doc.setFontSize(9);
    doc.setTextColor(120, 120, 120);
    const meta = [
      question.category ? `Category: ${question.category}` : null,
      question.domain ? `Domain: ${question.domain}` : null,
      question.question_number != null ? `Question #${question.question_number}` : null,
      question.published_at ? `Published: ${new Date(question.published_at).toLocaleDateString()}` : null,
      range ? `Range: ${range.label}` : null,
    ].filter(Boolean).join("   ·   ");
    doc.text(meta, margin, cursorY);
    cursorY += 8;

    if (snapshots.length > 0) {
      doc.setFontSize(9);
      doc.setTextColor(120, 120, 120);
      doc.text(`Vote trend (${mode === "4" ? "4 stances" : "Yes vs No"}, ${unit === "pct" ? "% of day's votes" : "vote count"})`, margin, cursorY);
      cursorY += 3;
      drawTrendChartOnPdf(doc, margin + 10, cursorY, pageWidth - margin * 2 - 10, 55, snapshots, mode, unit, font);
      cursorY += 55 + 8;
    } else {
      doc.setFontSize(9);
      doc.setTextColor(150, 150, 150);
      doc.text("No snapshot history yet for this question.", margin, cursorY);
      cursorY += 8;
    }

    doc.setFont(font, "normal");
    doc.autoTable({
      startY: cursorY,
      margin: { left: margin, right: margin },
      head: [["Stance", "Votes", "% of total"]],
      body: [
        ["Yes", extras.tallies.yes, pctOf(extras.tallies.yes, extras.totalVotes) + "%"],
        ["Leaning yes", extras.tallies.ly, pctOf(extras.tallies.ly, extras.totalVotes) + "%"],
        ["Leaning no", extras.tallies.ln, pctOf(extras.tallies.ln, extras.totalVotes) + "%"],
        ["No", extras.tallies.no, pctOf(extras.tallies.no, extras.totalVotes) + "%"],
        ["Declined to answer", extras.tallies.dec, pctOf(extras.tallies.dec, extras.totalVotes) + "%"],
      ],
      foot: [["Total", extras.totalVotes, "—"]],
      styles: { fontSize: 9, font },
      headStyles: { fillColor: [45, 61, 202], font, fontStyle: "bold" },
      theme: "striped",
    });

    const afterTableY = doc.lastAutoTable.finalY + 8;
    doc.setFont(font, "normal");
    doc.setFontSize(9);
    doc.setTextColor(60, 60, 60);
    doc.text(`Total comments: ${extras.commentCount}  (${extras.flaggedCount} flagged)`, margin, afterTableY);

    const countryRows = extras.countryRows.filter((r) => r.respondents > 0);
    if (countryRows.length > 0) {
      doc.setFontSize(9);
      doc.setTextColor(120, 120, 120);
      doc.text("Results by country", margin, afterTableY + 10);
      doc.autoTable({
        startY: afterTableY + 13,
        margin: { left: margin, right: margin },
        head: [["Country", "Respondents", "Verified", "Yes side (all)", "Yes side (verified)"]],
        body: countryRows.map((r) => [
          countryLabel(r.country_code),
          r.respondents,
          r.verified_respondents ?? `<${EXPORT_MIN_GROUP_LABEL}`,
          r.pct_yes_side == null ? "—" : `${r.pct_yes_side}%`,
          r.verified_respondents == null ? `<${EXPORT_MIN_GROUP_LABEL}` : (r.verified_pct_yes_side == null ? "—" : `${r.verified_pct_yes_side}%`),
        ]),
        styles: { fontSize: 9, font },
        headStyles: { fillColor: [45, 61, 202], font, fontStyle: "bold" },
        theme: "striped",
      });
      doc.setFontSize(7);
      doc.setTextColor(140, 140, 140);
      doc.text(VERIFIED_EXPLANATION, margin, doc.lastAutoTable.finalY + 5);
      doc.text(doc.splitTextToSize(SUPPRESSION_NOTE, doc.internal.pageSize.getWidth() - margin * 2), margin, doc.lastAutoTable.finalY + 9);
    }

    doc.setFontSize(7);
    doc.setTextColor(160, 160, 160);
    doc.text(
      `Exported ${new Date().toLocaleString()} · full daily history available in the spreadsheet export`,
      margin,
      doc.internal.pageSize.getHeight() - 10
    );

    doc.save(`${questionFileBase(question, range)}.pdf`);
  }

  return (
    <div style={{ background: "#fff", borderRadius: 8, padding: 20, border: "1px solid #E5E7EB", marginBottom: 24 }}>
      <div style={{ fontSize: 13, color: "#6B7280", marginBottom: 12 }}>Question Trend</div>

      <div style={{ position: "relative", marginBottom: 16 }}>
        <input
          type="text"
          value={trendSearch}
          onChange={(e) => setTrendSearch(e.target.value)}
          placeholder="Search a published question by text…"
          style={{
            width: "100%",
            padding: "8px 12px",
            fontSize: 13,
            border: "1px solid #D1D5DB",
            borderRadius: 6,
            boxSizing: "border-box",
            fontFamily: "Merriweather, Georgia, serif",
          }}
        />
        {trendSearch.trim().length >= 2 && (trendResults.length > 0 || trendSearching) && (
          <div
            style={{
              position: "absolute",
              top: "calc(100% + 4px)",
              left: 0,
              right: 0,
              background: "#fff",
              border: "1px solid #D1D5DB",
              borderRadius: 6,
              boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
              zIndex: 5,
              maxHeight: 280,
              overflowY: "auto",
            }}
          >
            {trendSearching ? (
              <div style={{ padding: "8px 12px", fontSize: 12, color: "#9CA3AF" }}>Searching…</div>
            ) : (
              trendResults.map((q) => (
                <div
                  key={q.id}
                  onClick={() => selectTrendQuestion(q)}
                  style={{
                    padding: "8px 12px",
                    fontSize: 13,
                    cursor: "pointer",
                    borderBottom: "1px solid #F3F4F6",
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {q.text}
                  {q.domain && <span style={{ color: "#9CA3AF", fontSize: 11 }}> — {q.domain}</span>}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {!trendQuestion && (
        <div style={{ color: "#9CA3AF", fontSize: 13 }}>Search for a question above to see its vote trend.</div>
      )}

      {trendQuestion && (
        <div>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#1a1a1a", marginBottom: 12 }}>
            {trendQuestion.text}
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
            {/* Primary toggle: percentage of that day's votes, or raw
                vote counts. */}
            <div style={{ display: "flex", gap: 4 }}>
              <button
                onClick={() => setTrendUnit("pct")}
                style={{
                  fontSize: 11, padding: "4px 10px", borderRadius: 6, cursor: "pointer",
                  border: "1px solid #2D3DCA",
                  background: trendUnit === "pct" ? "#2D3DCA" : "white",
                  color: trendUnit === "pct" ? "white" : "#2D3DCA",
                  fontWeight: 600,
                }}
              >
                Percentage
              </button>
              <button
                onClick={() => setTrendUnit("count")}
                style={{
                  fontSize: 11, padding: "4px 10px", borderRadius: 6, cursor: "pointer",
                  border: "1px solid #2D3DCA",
                  background: trendUnit === "count" ? "#2D3DCA" : "white",
                  color: trendUnit === "count" ? "white" : "#2D3DCA",
                  fontWeight: 600,
                }}
              >
                Vote Count
              </button>
            </div>

            {/* Secondary toggle: all 4 stances, or the combined 2-line
                view — applies under either unit above. */}
            <div style={{ display: "flex", gap: 4 }}>
              <button
                onClick={() => setTrendMode("4")}
                style={{
                  fontSize: 11, padding: "4px 10px", borderRadius: 6, cursor: "pointer",
                  border: "1px solid #6B7280",
                  background: trendMode === "4" ? "#6B7280" : "white",
                  color: trendMode === "4" ? "white" : "#6B7280",
                  fontWeight: 600,
                }}
              >
                4 stances
              </button>
              <button
                onClick={() => setTrendMode("2")}
                style={{
                  fontSize: 11, padding: "4px 10px", borderRadius: 6, cursor: "pointer",
                  border: "1px solid #6B7280",
                  background: trendMode === "2" ? "#6B7280" : "white",
                  color: trendMode === "2" ? "white" : "#6B7280",
                  fontWeight: 600,
                }}
              >
                Yes vs No
              </button>
            </div>
          </div>

          {/* Export — pulls this question's full report (metadata, live
              vote tallies, comment counts, and the daily history above)
              into a downloadable file. The spreadsheet always includes
              the full daily history; the PDF mirrors whatever unit/mode
              toggle is currently selected for its chart. The range
              picker scopes the daily-history rows/chart and the vote/
              comment totals (as-of the range's end) to a window instead
              of always exporting the question's full lifetime. */}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 16, paddingTop: 12, borderTop: "1px solid #F3F4F6" }}>
            <span style={{ fontSize: 12, color: "#6B7280" }}>Export this question:</span>
            <select
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value)}
              style={{ fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid #D1D5DB" }}
            >
              <option value="xlsx">Spreadsheet (.xlsx)</option>
              <option value="pdf">PDF report</option>
            </select>
            <select
              value={exportRangePreset}
              onChange={(e) => setExportRangePreset(e.target.value)}
              style={{ fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid #D1D5DB" }}
            >
              <option value="all">All time</option>
              <option value="7d">Last week</option>
              <option value="30d">Last month</option>
              <option value="365d">Last year</option>
              <option value="custom">Custom range…</option>
            </select>
            {exportRangePreset === "custom" && (
              <>
                <input
                  type="date"
                  value={exportCustomStart}
                  onChange={(e) => setExportCustomStart(e.target.value)}
                  style={{ fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "1px solid #D1D5DB" }}
                />
                <span style={{ fontSize: 12, color: "#6B7280" }}>to</span>
                <input
                  type="date"
                  value={exportCustomEnd}
                  onChange={(e) => setExportCustomEnd(e.target.value)}
                  style={{ fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "1px solid #D1D5DB" }}
                />
              </>
            )}
            <button
              onClick={exportQuestionReport}
              disabled={exportLoading || trendSnapshots.length === 0 && trendLoading}
              style={{
                fontSize: 11, padding: "5px 12px", borderRadius: 6, cursor: exportLoading ? "default" : "pointer",
                border: "1px solid #4d621d", background: exportLoading ? "#E5E7EB" : "#4d621d", color: exportLoading ? "#9CA3AF" : "white",
                fontWeight: 600,
              }}
            >
              {exportLoading ? "Building…" : "Export"}
            </button>
          </div>

          {trendLoading ? (
            <div style={{ color: "#9CA3AF", fontSize: 13 }}>Loading history…</div>
          ) : trendError ? (
            <div style={{ color: "#c21f1f", fontSize: 13 }}>{trendError}</div>
          ) : trendSnapshots.length === 0 ? (
            <div style={{ color: "#9CA3AF", fontSize: 13 }}>No snapshot history yet for this question.</div>
          ) : (
            <ResponsiveContainer width="100%" height={280}>
              <LineChart data={trendSnapshots}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E5E7EB" />
                <XAxis dataKey="date" tick={{ fontSize: 10 }} />
                {trendUnit === "pct" ? (
                  <YAxis tick={{ fontSize: 10 }} unit="%" domain={[0, 100]} />
                ) : (
                  <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                )}
                <Tooltip formatter={(value) => (trendUnit === "pct" ? `${value}%` : value)} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {trendMode === "4" ? (
                  <>
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "yesPct" : "yesCount"} name="Yes" stroke={STANCE_COLORS.yes} strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "lyPct" : "lyCount"} name="Leaning yes" stroke={STANCE_COLORS.ly} strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "lnPct" : "lnCount"} name="Leaning no" stroke={STANCE_COLORS.ln} strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "noPct" : "noCount"} name="No" stroke={STANCE_COLORS.no} strokeWidth={2} dot={false} />
                  </>
                ) : (
                  <>
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "combinedYesPct" : "combinedYesCount"} name="Yes + Leaning yes" stroke={COMBINED_COLORS.yes} strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey={trendUnit === "pct" ? "combinedNoPct" : "combinedNoCount"} name="No + Leaning no" stroke={COMBINED_COLORS.no} strokeWidth={2} dot={false} />
                  </>
                )}
              </LineChart>
            </ResponsiveContainer>
          )}

          <AdminCountryResults supabase={supabase} question={trendQuestion} />
        </div>
      )}
    </div>
  );
}
