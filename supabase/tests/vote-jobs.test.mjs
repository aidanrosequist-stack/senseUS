// Tests for supabase/functions/_shared/voteJobs.ts.
// Run (Node 22+):  node --experimental-strip-types --test supabase/tests/vote-jobs.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { collectVoterKeys, runVoteJob, PROFILE_PAGE, LOOKUP_BATCH } from "../functions/_shared/voteJobs.ts"

const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const key = (id) => (id.replace(/-/g, "") + "f".repeat(64)).slice(0, 64)

function deps(n, { lookup } = {}) {
  const ids = Array.from({ length: n }, (_, i) => uid(i))
  const calls = { pages: 0, lookups: [] }
  return {
    calls,
    deps: {
      async listProfileIds(offset, limit) { calls.pages++; return ids.slice(offset, offset + limit) },
      lookup: lookup ?? (async (batch) => { calls.lookups.push(batch.length); return Object.fromEntries(batch.map((id) => [id, key(id)])) }),
    },
  }
}

test("pages through every profile and looks keys up in batches of 500", async () => {
  const { deps: d, calls } = deps(2345)
  const keys = await collectVoterKeys(d)
  assert.equal(Object.keys(keys).length, 2345)
  assert.equal(keys[uid(2344)], key(uid(2344)))
  assert.equal(calls.pages, Math.ceil(2345 / PROFILE_PAGE) + (2345 % PROFILE_PAGE === 0 ? 1 : 0))
  assert.deepEqual(calls.lookups, [500, 500, 500, 500, 345])
  assert.equal(LOOKUP_BATCH, 500)
})

test("an exact multiple of the page size still ends", async () => {
  const { deps: d, calls } = deps(2000)
  assert.equal(Object.keys(await collectVoterKeys(d)).length, 2000)
  assert.equal(calls.pages, 3)
})

test("refuses an empty profile list", async () => {
  await assert.rejects(collectVoterKeys(deps(0).deps), /No profiles/)
})

test("refuses if the key project leaves anyone out or sends a bad key", async () => {
  await assert.rejects(collectVoterKeys(deps(3, { lookup: async (b) => Object.fromEntries(b.slice(1).map((id) => [id, key(id)])) }).deps), /no valid voter_key/)
  await assert.rejects(collectVoterKeys(deps(3, { lookup: async (b) => Object.fromEntries(b.map((id) => [id, "XYZ"])) }).deps), /no valid voter_key/)
})

test("refuses duplicates from a profile list that shifted while paging", async () => {
  const d = { async listProfileIds(o) { return o === 0 ? Array.from({ length: 1000 }, (_, i) => uid(i)) : [uid(999)] }, lookup: async () => ({}) }
  await assert.rejects(collectVoterKeys(d), /duplicates/)
})

test("runVoteJob refuses to start without its secrets", async () => {
  const db = { rpc() { throw new Error("should not be called") } }
  await assert.rejects(runVoteJob(db, "calculate_badges", { lookupUrl: undefined, serviceSecret: "x".repeat(40) }), /KEY_LOOKUP_URL/)
  await assert.rejects(runVoteJob(db, "calculate_badges", { lookupUrl: "https://k.example/f", serviceSecret: "short" }), /KEY_SERVICE_SECRET/)
})

test("runVoteJob sends the full key list to run_vote_job and returns its report", async () => {
  const ids = [uid(1), uid(2)]
  let sent
  const db = {
    from() { return { select() { return { order() { return { range: async (a) => ({ data: a === 0 ? ids.map((id) => ({ id })) : [], error: null }) } } } } } },
    async rpc(name, args) { sent = { name, args }; return { data: { job: args.p_job, mode: "voter_key", result: 2 }, error: null } },
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers["x-key-service-secret"], "s".repeat(40))
    const { user_ids } = JSON.parse(init.body)
    return new Response(JSON.stringify({ voter_keys: Object.fromEntries(user_ids.map((id) => [id, key(id)])) }), { status: 200 })
  }
  try {
    const out = await runVoteJob(db, "calculate_all_integrity_weights", { lookupUrl: "https://k.example/f", serviceSecret: "s".repeat(40) })
    assert.equal(sent.name, "run_vote_job")
    assert.equal(sent.args.p_job, "calculate_all_integrity_weights")
    assert.deepEqual(sent.args.p_keys, { [ids[0]]: key(ids[0]), [ids[1]]: key(ids[1]) })
    assert.equal(out.mode, "voter_key")
    assert.equal(out.result, 2)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("runVoteJob passes on a key-project refusal", async () => {
  const db = { from() { return { select() { return { order() { return { range: async () => ({ data: [{ id: uid(1) }], error: null }) } } } } } }, async rpc() { throw new Error("no") } }
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })
  try {
    await assert.rejects(runVoteJob(db, "calculate_badges", { lookupUrl: "https://k.example/f", serviceSecret: "s".repeat(40) }), /401: Unauthorized/)
  } finally {
    globalThis.fetch = realFetch
  }
})

import { lookupVoterKeys } from "../functions/_shared/voteJobs.ts"

test("lookupVoterKeys returns every key, deduplicated and lowercased", async () => {
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (_url, init) => {
    const { user_ids } = JSON.parse(init.body)
    seen.push(user_ids.length)
    return new Response(JSON.stringify({ voter_keys: Object.fromEntries(user_ids.map((id) => [id, key(id)])) }), { status: 200 })
  }
  try {
    const a = uid(1), b = uid(2)
    const out = await lookupVoterKeys([a, b, a.toUpperCase()], { lookupUrl: "https://k.example/f", serviceSecret: "s".repeat(40) })
    assert.deepEqual(out, { [a]: key(a), [b]: key(b) })
    assert.deepEqual(seen, [2])
    assert.deepEqual(await lookupVoterKeys([], { lookupUrl: "https://k.example/f", serviceSecret: "s".repeat(40) }), {})
  } finally {
    globalThis.fetch = realFetch
  }
})

test("lookupVoterKeys refuses partial answers and missing secrets", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ voter_keys: {} }), { status: 200 })
  try {
    await assert.rejects(lookupVoterKeys([uid(1)], { lookupUrl: "https://k.example/f", serviceSecret: "s".repeat(40) }), /no valid voter_key/)
    await assert.rejects(lookupVoterKeys([uid(1)], { lookupUrl: undefined, serviceSecret: "s".repeat(40) }), /KEY_LOOKUP_URL/)
  } finally {
    globalThis.fetch = realFetch
  }
})
