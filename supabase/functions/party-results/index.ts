// party-results: the ?Party! results breakdown (step 5 of the vote
// pseudonymization plan, migration 122). Same contract as the old
// get_party_results(p_token) RPC, which it replaces in Party.jsx.
//
// POST {"token": "<party invite token>"} with the user's session. Only
// participants get an answer (get_party_results_for checks). Participants'
// voter_keys come from the senseus-keys project for this one request and
// aren't kept.
//
// Response: {"rows": [...]} -- the same rows get_party_results returned.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { callerId, corsHeaders, dbErrorResponse, json, readToken } from "../_shared/userRequest.ts"
import { keyEnv, lookupVoterKeys } from "../_shared/voteJobs.ts"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders })
  if (req.method !== "POST") return json(405, { error: "Method not allowed" })

  const caller = await callerId(req, SUPABASE_URL, SERVICE_ROLE_KEY)
  if (!caller) return json(401, { error: "Unauthorized" })

  const token = await readToken(req)
  if (!token) return json(400, { error: "Missing party token." })

  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

  const { data: party, error: partyError } = await db
    .from("question_parties")
    .select("id")
    .eq("invite_token", token)
    .maybeSingle()
  if (partyError) return dbErrorResponse("question_parties", partyError)
  if (!party) return json(404, { error: "Party not found." })

  const { data: participants, error: pError } = await db
    .from("question_party_participants")
    .select("user_id")
    .eq("party_id", party.id)
  if (pError) return dbErrorResponse("question_party_participants", pError)

  const ids = (participants ?? []).map((p: { user_id: string }) => p.user_id)
  // Don't reveal anything (not even keys being fetched) to a non-participant.
  if (!ids.includes(caller)) return json(403, { error: "You have not joined this party." })

  try {
    const keys = await lookupVoterKeys(ids, keyEnv())
    const { data, error } = await db.rpc("get_party_results_for", { p_caller_id: caller, p_token: token, p_keys: keys })
    if (error) return dbErrorResponse("get_party_results_for", error)
    return json(200, { rows: data ?? [] })
  } catch (err) {
    console.error("party-results:", err)
    return json(500, { error: "Something went wrong." })
  }
})
