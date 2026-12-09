// compare-votes: the Compare page's shared-question breakdown (step 5 of
// the vote pseudonymization plan, migration 122).
//
// POST {"token": "<comparison token>"} with the user's session. Only the
// sender or recipient of an ACCEPTED comparison gets an answer, and only
// about the other person on it. Both voter_keys come from the senseus-keys
// project for this one request and aren't kept.
//
// Response: {"rows": [{question_id, mine, theirs, question_text, domain}]}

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
  if (!token) return json(400, { error: "Missing comparison token." })

  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

  // Who's on this comparison. get_comparison_for() repeats every check;
  // this is only to know whose keys to fetch.
  const { data: tok, error: tokError } = await db
    .from("comparison_tokens")
    .select("sender_id, recipient_id, status")
    .eq("token", token)
    .maybeSingle()
  if (tokError) return dbErrorResponse("comparison_tokens", tokError)
  if (!tok || tok.status !== "accepted" || !tok.recipient_id || (caller !== tok.sender_id && caller !== tok.recipient_id)) {
    return json(404, { error: "Comparison not found." })
  }

  try {
    const keys = await lookupVoterKeys([tok.sender_id, tok.recipient_id], keyEnv())
    const { data, error } = await db.rpc("get_comparison_for", { p_caller_id: caller, p_token: token, p_keys: keys })
    if (error) return dbErrorResponse("get_comparison_for", error)
    return json(200, { rows: data ?? [] })
  } catch (err) {
    console.error("compare-votes:", err)
    return json(500, { error: "Something went wrong." })
  }
})
