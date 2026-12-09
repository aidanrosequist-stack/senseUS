// Shared by browser-called edge functions that act for the signed-in user
// (compare-votes, party-results). The caller is identified from their own
// session token, never from an id in the request body.

import { createClient } from "jsr:@supabase/supabase-js@2"

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

export function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } })
}

export async function callerId(req: Request, supabaseUrl: string, serviceRoleKey: string): Promise<string | null> {
  const authHeader = req.headers.get("Authorization") ?? ""
  if (!authHeader) return null
  const callerClient = createClient(supabaseUrl, serviceRoleKey, { global: { headers: { Authorization: authHeader } } })
  const { data, error } = await callerClient.auth.getUser()
  return error || !data.user ? null : data.user.id
}

// Messages raised on purpose by the SQL functions (RAISE EXCEPTION ->
// code P0001) are safe to show; anything else is logged and hidden.
export function dbErrorResponse(where: string, error: { code?: string; message: string }): Response {
  if (error.code === "P0001") return json(400, { error: error.message })
  console.error(`${where}:`, error)
  return json(500, { error: "Something went wrong." })
}

export async function readToken(req: Request): Promise<string | null> {
  try {
    const body = await req.json()
    const token = body?.token
    return typeof token === "string" && token.length > 0 && token.length <= 200 ? token : null
  } catch {
    return null
  }
}
