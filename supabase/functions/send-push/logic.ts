// Pure logic for send-push, tested with plain Node
// (supabase/tests/send-push.test.mjs).

export interface Notification {
  id: string
  user_id: string
  type: string
  priority: string
  title: string
  body: string
  action_url: string | null
}

export interface Subscription {
  id: string
  user_id: string
  endpoint: string
  p256dh: string
  auth: string
  failure_count: number
}

// What the service worker (public/sw.js) receives. Only same-site paths
// are passed as the tap target.
export function buildPayload(n: Notification) {
  const url = typeof n.action_url === "string" && n.action_url.startsWith("/") && !n.action_url.startsWith("//")
    ? n.action_url
    : "/"
  return {
    title: (n.title || "senseUS").slice(0, 120),
    body: (n.body || "").slice(0, 300),
    url,
    tag: `${n.type}:${n.id}`,
  }
}

export async function deliverBatch(
  notifications: Notification[],
  subs: Subscription[],
  deps: { send: (sub: Subscription, n: Notification) => Promise<{ ok: boolean; status: number; gone: boolean }>; concurrency?: number },
) {
  const byUser = new Map<string, Subscription[]>()
  for (const s of subs) {
    const list = byUser.get(s.user_id) ?? []
    list.push(s)
    byUser.set(s.user_id, list)
  }

  const jobs: Array<[Subscription, Notification]> = []
  for (const n of notifications) for (const s of byUser.get(n.user_id) ?? []) jobs.push([s, n])

  let sent = 0
  let failed = 0
  const gone = new Set<string>()
  const succeeded = new Set<string>()
  const failures = new Map<string, number>()

  let next = 0
  async function worker() {
    while (next < jobs.length) {
      const [s, n] = jobs[next++]
      if (gone.has(s.id)) continue
      try {
        const r = await deps.send(s, n)
        if (r.ok) {
          sent++
          succeeded.add(s.id)
        } else if (r.gone) {
          gone.add(s.id)
          failed++
        } else {
          failed++
          failures.set(s.id, (failures.get(s.id) ?? s.failure_count) + 1)
        }
      } catch {
        failed++
        failures.set(s.id, (failures.get(s.id) ?? s.failure_count) + 1)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? 10, Math.max(jobs.length, 1)) }, worker))

  for (const id of gone) { succeeded.delete(id); failures.delete(id) }
  for (const id of failures.keys()) succeeded.delete(id)

  return {
    sent,
    failed,
    goneIds: [...gone],
    succeededIds: [...succeeded],
    failureCounts: Object.fromEntries(failures),
  }
}
