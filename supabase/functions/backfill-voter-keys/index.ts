// backfill-voter-keys: step 3 of the vote pseudonymization plan
// (claude/senseUS-vote-pseudonymization-plan.md in the project notes).
//
// Fills voter_key on votes and vote changes that don't have one, by
// asking the senseus-keys project's voter-key-lookup function for the
// keys and writing them with voter_key_backfill_apply() (migration 118).
// Safe to run again: it only touches rows still missing a key.
//
// Run by hand, not on a schedule. The caller must send KEY_SERVICE_SECRET
// in the "x-key-service-secret" header (deploy with --no-verify-jwt).
//   POST ?dry_run=1   check secrets and counts, write nothing
//   POST              do it
// (A query parameter rather than a JSON body, because Windows PowerShell
// mangles quotes in JSON typed on the command line.)
//
// Secrets (main project): KEY_SERVICE_SECRET (same value as the key
// project's LOOKUP_SECRET), KEY_LOOKUP_URL
// (https://<KEY_PROJECT_REF>.supabase.co/functions/v1/voter-key-lookup).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { runBackfill } from "./logic.ts"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
const KEY_SERVICE_SECRET = Deno.env.get("KEY_SERVICE_SECRET") ?? ""
const KEY_LOOKUP_URL = Deno.env.get("KEY_LOOKUP_URL") ?? ""

const encoder = new TextEncoder()

async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ])
  const x = new Uint8Array(a), y = new Uint8Array(b)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json" } })
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" })
  if (KEY_SERVICE_SECRET.length < 32 || !KEY_LOOKUP_URL.startsWith("https://")) {
    return json(500, { error: "KEY_SERVICE_SECRET or KEY_LOOKUP_URL is missing in this project's Edge Function secrets" })
  }
  if (!(await secretsMatch(req.headers.get("x-key-service-secret") ?? "", KEY_SERVICE_SECRET))) {
    return json(401, { error: "Unauthorized" })
  }

  const dryRun = new URL(req.url).searchParams.get("dry_run") === "1"

  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

  try {
    const result = await runBackfill({
      async status() {
        const { data, error } = await db.rpc("voter_key_backfill_status")
        if (error) throw new Error(`voter_key_backfill_status: ${error.message}`)
        return data
      },
      async pending(limit) {
        const { data, error } = await db.rpc("voter_key_backfill_pending", { p_limit: limit })
        if (error) throw new Error(`voter_key_backfill_pending: ${error.message}`)
        return (data ?? []).map((r: { user_id: string }) => r.user_id)
      },
      async lookup(userIds) {
        const res = await fetch(KEY_LOOKUP_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-key-service-secret": KEY_SERVICE_SECRET },
          body: JSON.stringify({ user_ids: userIds }),
        })
        const out = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(`voter-key-lookup answered ${res.status}: ${out?.error ?? "no details"}`)
        return out.voter_keys ?? {}
      },
      async apply(keys, dry) {
        const { data, error } = await db.rpc("voter_key_backfill_apply", { p_keys: keys, p_dry_run: dry })
        if (error) throw new Error(`voter_key_backfill_apply: ${error.message}`)
        return data
      },
    }, dryRun)
    return json(200, result)
  } catch (err) {
    console.error("backfill-voter-keys:", err)
    return json(500, { error: err instanceof Error ? err.message : String(err) })
  }
})
