// Tests for supabase/functions/backfill-voter-keys/logic.ts.
// Run (Node 22+):  node --experimental-strip-types --test supabase/tests/backfill-voter-keys.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { runBackfill } from "../functions/backfill-voter-keys/logic.ts"

const key = (id) => id.replace(/-/g, "").padEnd(64, "a").slice(0, 64)
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

// Fake database: a list of voters missing keys.
function fakeDeps(nMissing, { lookup, applyNoop = false } = {}) {
  let missing = Array.from({ length: nMissing }, (_, i) => uid(i))
  const applied = []
  return {
    applied,
    deps: {
      async status() { return { votes_missing_key: missing.length, vote_changes_missing_key: 0 } },
      async pending(limit) { return missing.slice(0, limit) },
      lookup: lookup ?? (async (ids) => Object.fromEntries(ids.map((id) => [id, key(id)]))),
      async apply(keys, dry) {
        applied.push({ n: Object.keys(keys).length, dry })
        if (!dry && !applyNoop) missing = missing.filter((id) => !(id in keys))
        return { keys: Object.keys(keys).length }
      },
    },
  }
}

test("converts everyone in batches of 500 and reports done", async () => {
  const { deps, applied } = fakeDeps(1234)
  const out = await runBackfill(deps, false)
  assert.deepEqual(applied.map((a) => a.n), [500, 500, 234])
  assert.equal(out.done, true)
  assert.equal(out.before.votes_missing_key, 1234)
  assert.equal(out.after.votes_missing_key, 0)
})

test("dry run checks one batch and writes nothing", async () => {
  const { deps, applied } = fakeDeps(1234)
  const out = await runBackfill(deps, true)
  assert.deepEqual(applied, [{ n: 500, dry: true }])
  assert.equal(out.done, false)
})

test("nothing to do", async () => {
  const { deps, applied } = fakeDeps(0)
  const out = await runBackfill(deps, false)
  assert.equal(applied.length, 0)
  assert.equal(out.done, true)
})

test("refuses a batch when the key project leaves anyone out", async () => {
  const { deps, applied } = fakeDeps(3, {
    lookup: async (ids) => Object.fromEntries(ids.slice(1).map((id) => [id, key(id)])),
  })
  await assert.rejects(runBackfill(deps, false), /no valid voter_key for 1 of 3/)
  assert.equal(applied.length, 0)
})

test("refuses malformed keys from the key project", async () => {
  const { deps, applied } = fakeDeps(2, { lookup: async (ids) => Object.fromEntries(ids.map((id) => [id, "ABC"])) })
  await assert.rejects(runBackfill(deps, false), /no valid voter_key/)
  assert.equal(applied.length, 0)
})

test("stops instead of looping forever if a write doesn't stick", async () => {
  const { deps, applied } = fakeDeps(3, { applyNoop: true })
  await assert.rejects(runBackfill(deps, false), /still show as missing/)
  assert.equal(applied.length, 1)
})

test("passes errors from the database or key project through", async () => {
  const { deps } = fakeDeps(3, { lookup: async () => { throw new Error("voter-key-lookup answered 401: Unauthorized") } })
  await assert.rejects(runBackfill(deps, false), /401/)
})
