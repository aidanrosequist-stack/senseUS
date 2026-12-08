// run-vote-job: runs one of the nightly vote jobs with the voter_key list
// from the senseus-keys project (step 4a of the vote pseudonymization
// plan, migration 119). Called by pg_cron for the jobs that used to call
// their SQL function directly: calculate_badges, reset_expired_streaks,
// check_supply_health, run_integrity_checks (migration 120). The other
// three have their own edge functions, which use the same shared helper.
//
//   POST /functions/v1/run-vote-job?job=<name>
//   Authorization: Bearer <service role key>   (as the other cron functions)
//
// Each SQL job still records its own heartbeat, so monitoring is unchanged.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { runVoteJob, VOTE_JOBS, type VoteJob } from "../_shared/voteJobs.ts"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } })
}

Deno.serve(async (req) => {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  if (!SERVICE_ROLE_KEY || token !== SERVICE_ROLE_KEY) return json(401, { error: "Unauthorized" })
  if (req.method !== "POST") return json(405, { error: "Method not allowed" })

  const job = new URL(req.url).searchParams.get("job") ?? ""
  if (!(VOTE_JOBS as readonly string[]).includes(job)) return json(400, { error: `Unknown job "${job}"` })

  try {
    const report = await runVoteJob(createClient(SUPABASE_URL, SERVICE_ROLE_KEY), job as VoteJob, {
      lookupUrl: Deno.env.get("KEY_LOOKUP_URL"),
      serviceSecret: Deno.env.get("KEY_SERVICE_SECRET"),
    })
    return json(200, { success: true, ...report })
  } catch (err) {
    console.error(`run-vote-job ${job}:`, err)
    return json(500, { error: err instanceof Error ? err.message : String(err) })
  }
})
