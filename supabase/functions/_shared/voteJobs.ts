// Shared by the nightly vote jobs (step 4a of the vote pseudonymization
// plan, migration 119). Lists every profile, asks the senseus-keys
// project's voter-key-lookup for their voter_keys, and runs one job with
// run_vote_job(job, keys). The user_id -> voter_key list exists only in
// this function's memory and in a temporary table for that one database
// call; it is never stored.
//
// Needs the main project's Edge Function secrets KEY_SERVICE_SECRET and
// KEY_LOOKUP_URL (both set in steps 2-3).
//
// No Deno or Supabase imports here, so it can be tested with plain Node
// (supabase/tests/vote-jobs.test.mjs).

export const VOTE_JOBS = [
  "calculate_all_integrity_weights",
  "calculate_badges",
  "reset_expired_streaks",
  "calculate_all_resonance_scores",
  "detect_fraud_signals",
  "check_supply_health",
  "run_integrity_checks",
] as const
export type VoteJob = typeof VOTE_JOBS[number]

export const PROFILE_PAGE = 1000
export const LOOKUP_BATCH = 500
const KEY = /^[0-9a-f]{64}$/

// deno-lint-ignore no-explicit-any
type Db = any

export interface KeyDeps {
  listProfileIds(offset: number, limit: number): Promise<string[]>
  lookup(userIds: string[]): Promise<Record<string, string>>
}

export async function collectVoterKeys(deps: KeyDeps): Promise<Record<string, string>> {
  const ids: string[] = []
  for (let offset = 0; ; offset += PROFILE_PAGE) {
    const page = await deps.listProfileIds(offset, PROFILE_PAGE)
    ids.push(...page.map((id) => id.toLowerCase()))
    if (page.length < PROFILE_PAGE) break
  }
  if (ids.length === 0) throw new Error("No profiles found; refusing to run a vote job with an empty key list.")
  if (new Set(ids).size !== ids.length) throw new Error("Profile list had duplicates (it changed while paging); try again.")

  const keys: Record<string, string> = {}
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
    const batch = ids.slice(i, i + LOOKUP_BATCH)
    const got = await deps.lookup(batch)
    for (const id of batch) {
      const k = got[id]
      if (typeof k !== "string" || !KEY.test(k)) {
        throw new Error(`Key project returned no valid voter_key for ${id.slice(0, 8)}…; job not run.`)
      }
      keys[id] = k
    }
  }
  return keys
}

export function keyDepsFor(db: Db, lookupUrl: string, serviceSecret: string): KeyDeps {
  return {
    async listProfileIds(offset, limit) {
      const { data, error } = await db.from("profiles").select("id").order("id").range(offset, offset + limit - 1)
      if (error) throw new Error(`listing profiles: ${error.message}`)
      return (data ?? []).map((r: { id: string }) => r.id)
    },
    async lookup(userIds) {
      const res = await fetch(lookupUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-key-service-secret": serviceSecret },
        body: JSON.stringify({ user_ids: userIds }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(`voter-key-lookup answered ${res.status}: ${out?.error ?? "no details"}`)
      return out.voter_keys ?? {}
    },
  }
}

// Runs one job. Returns run_vote_job's report: {job, mode, result, ...};
// `result` is what the job's own function returns (a count, or null).
export async function runVoteJob(
  db: Db,
  job: VoteJob,
  env: { lookupUrl: string | undefined; serviceSecret: string | undefined },
): Promise<{ job: string; mode: string; result: unknown; votes_with_owner: number; vote_changes_with_owner: number }> {
  if (!env.lookupUrl?.startsWith("https://") || !env.serviceSecret || env.serviceSecret.length < 32) {
    throw new Error("KEY_LOOKUP_URL or KEY_SERVICE_SECRET is missing in this project's Edge Function secrets")
  }
  const keys = await collectVoterKeys(keyDepsFor(db, env.lookupUrl, env.serviceSecret))
  const { data, error } = await db.rpc("run_vote_job", { p_job: job, p_keys: keys })
  if (error) throw new Error(`run_vote_job(${job}): ${error.message}`)
  return data
}

// For request-time features that need specific people's voter_keys
// (Compare, ?Party! results, account deletion, data exports; step 5,
// migration 122). Throws unless every id gets a valid key.
export async function lookupVoterKeys(
  userIds: string[],
  env: { lookupUrl: string | undefined; serviceSecret: string | undefined },
): Promise<Record<string, string>> {
  if (!env.lookupUrl?.startsWith("https://") || !env.serviceSecret || env.serviceSecret.length < 32) {
    throw new Error("KEY_LOOKUP_URL or KEY_SERVICE_SECRET is missing in this project's Edge Function secrets")
  }
  const ids = [...new Set(userIds.map((id) => id.toLowerCase()))]
  const keys: Record<string, string> = {}
  if (ids.length === 0) return keys
  const lookup = keyDepsFor(null, env.lookupUrl, env.serviceSecret).lookup
  for (let i = 0; i < ids.length; i += LOOKUP_BATCH) {
    const batch = ids.slice(i, i + LOOKUP_BATCH)
    const got = await lookup(batch)
    for (const id of batch) {
      const k = got[id]
      if (typeof k !== "string" || !KEY.test(k)) {
        throw new Error(`Key project returned no valid voter_key for ${id.slice(0, 8)}…`)
      }
      keys[id] = k
    }
  }
  return keys
}

export function keyEnv() {
  // deno-lint-ignore no-explicit-any
  const env = (globalThis as any).Deno?.env
  return { lookupUrl: env?.get("KEY_LOOKUP_URL"), serviceSecret: env?.get("KEY_SERVICE_SECRET") }
}
