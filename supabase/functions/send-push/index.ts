// send-push: delivers pending notifications as Web Push (migration 126).
//
// Called by the database right after notifications are written (a trigger
// pokes it through pg_net) and every 5 minutes by cron as a backstop.
// Each call claims pending notifications in batches with
// claim_pending_pushes(), which already applies each person's
// notification settings, then sends to every device they've turned push
// on for. Subscriptions the push service reports as gone (404/410) are
// deleted; ones that keep failing are dropped after 10 straight failures.
//
//   POST /functions/v1/send-push
//   Authorization: Bearer <service role key>
//
// Secrets (main project): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY,
// VAPID_SUBJECT (e.g. mailto:security@senseus.app).

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"
import { sendWebPush } from "../_shared/webPush.ts"
import { buildPayload, deliverBatch, type Notification, type Subscription } from "./logic.ts"

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
const VAPID = {
  publicKey: Deno.env.get("VAPID_PUBLIC_KEY") ?? "",
  privateKey: Deno.env.get("VAPID_PRIVATE_KEY") ?? "",
  subject: Deno.env.get("VAPID_SUBJECT") ?? "",
}

const BATCH = 200
const MAX_BATCHES = 25

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } })
}

Deno.serve(async (req) => {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim()
  if (!SERVICE_ROLE_KEY || token !== SERVICE_ROLE_KEY) return json(401, { error: "Unauthorized" })
  if (req.method !== "POST") return json(405, { error: "Method not allowed" })
  if (!VAPID.publicKey || !VAPID.privateKey || !VAPID.subject.startsWith("mailto:")) {
    console.error("send-push: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT missing")
    return json(500, { error: "VAPID secrets missing" })
  }

  const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)
  const totals = { notifications: 0, sent: 0, failed: 0, removed: 0 }

  try {
    for (let i = 0; i < MAX_BATCHES; i++) {
      const { data: claimed, error } = await db.rpc("claim_pending_pushes", { p_limit: BATCH })
      if (error) throw new Error(`claim_pending_pushes: ${error.message}`)
      const notifications = (claimed ?? []) as Notification[]
      if (notifications.length === 0) {
        // claim returns only pushable rows; an empty batch can still have
        // consumed non-pushable ones, so check whether anything is left.
        const { count } = await db.from("notifications").select("id", { count: "exact", head: true }).is("push_sent_at", null)
        if (!count) break
        continue
      }

      const userIds = [...new Set(notifications.map((n) => n.user_id))]
      const { data: subs, error: subError } = await db
        .from("push_subscriptions")
        .select("id, user_id, endpoint, p256dh, auth, failure_count")
        .in("user_id", userIds)
      if (subError) throw new Error(`push_subscriptions: ${subError.message}`)

      const result = await deliverBatch(notifications, (subs ?? []) as Subscription[], {
        send: (sub, n) => sendWebPush(sub, buildPayload(n), VAPID, { urgency: n.priority === "high" ? "high" : "normal" }),
      })

      if (result.goneIds.length) {
        await db.from("push_subscriptions").delete().in("id", result.goneIds)
      }
      for (const [id, failures] of Object.entries(result.failureCounts)) {
        if (failures >= 10) await db.from("push_subscriptions").delete().eq("id", id)
        else await db.from("push_subscriptions").update({ failure_count: failures }).eq("id", id)
      }
      if (result.succeededIds.length) {
        await db.from("push_subscriptions").update({ last_success_at: new Date().toISOString(), failure_count: 0 }).in("id", result.succeededIds)
      }

      totals.notifications += notifications.length
      totals.sent += result.sent
      totals.failed += result.failed
      totals.removed += result.goneIds.length
    }

    await db.rpc("record_function_heartbeat", { p_function_name: "send-push", p_details: totals })
    return json(200, totals)
  } catch (err) {
    console.error("send-push:", err)
    return json(500, { error: err instanceof Error ? err.message : String(err) })
  }
})
