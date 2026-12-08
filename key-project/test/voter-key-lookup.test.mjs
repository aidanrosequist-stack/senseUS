// Tests for key-project/supabase/functions/voter-key-lookup.
// Run (Node 22+):  node --experimental-strip-types --test key-project/test/voter-key-lookup.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { handle, computeVoterKey } from "../supabase/functions/voter-key-lookup/index.ts";
import { computeVoterKey as hookComputeVoterKey } from "../supabase/functions/voter-key-hook/index.ts";

const VOTER_KEY_SECRET = "c".repeat(64);
const LOOKUP_SECRET = "s".repeat(48);
const ENV = { voterKeySecret: VOTER_KEY_SECRET, lookupSecret: LOOKUP_SECRET };
const A = "1b001ae2-8108-4bdc-83b2-a82ba9663f3d";
const B = "00000000-0000-4000-8000-000000000002";

const expected = (id) => createHmac("sha256", Buffer.from(VOTER_KEY_SECRET, "hex")).update(id).digest("hex");

function req(body, { secret = LOOKUP_SECRET, method = "POST", raw } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (secret !== null) headers["x-key-service-secret"] = secret;
  return new Request("https://example.test/functions/v1/voter-key-lookup", {
    method, headers, body: method === "GET" ? undefined : (raw ?? JSON.stringify(body)),
  });
}

test("returns the right key for each id, lowercased", async () => {
  const res = await handle(req({ user_ids: [A, B.toUpperCase()] }), ENV);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.voter_keys, { [A]: expected(A), [B]: expected(B) });
  assert.equal(out.voter_key_version, 1);
});

test("gives exactly the same key as the sign-in hook", async () => {
  for (const id of [A, B]) {
    assert.equal(await computeVoterKey(VOTER_KEY_SECRET, id), await hookComputeVoterKey(VOTER_KEY_SECRET, id));
  }
});

test("refuses a missing or wrong service secret", async () => {
  for (const secret of [null, "", "wrong", LOOKUP_SECRET + "x", LOOKUP_SECRET.slice(1)]) {
    const res = await handle(req({ user_ids: [A] }, { secret }), ENV);
    assert.equal(res.status, 401, `secret=${secret}`);
    assert.ok(!(await res.text()).includes(VOTER_KEY_SECRET));
  }
});

test("refuses bad input", async () => {
  const bad = [
    {}, { user_ids: [] }, { user_ids: "x" }, { user_ids: ["not-a-uuid"] }, { user_ids: [A, 5] },
    { user_ids: Array.from({ length: 501 }, () => A) },
  ];
  for (const body of bad) {
    const res = await handle(req(body), ENV);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await handle(req(null, { raw: "{not json" }), ENV)).status, 400);
});

test("accepts exactly 500 ids", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const res = await handle(req({ user_ids: ids }), ENV);
  assert.equal(res.status, 200);
  assert.equal(Object.keys((await res.json()).voter_keys).length, 500);
});

test("refuses non-POST", async () => {
  assert.equal((await handle(req(null, { method: "GET" }), ENV)).status, 405);
});

test("fails closed, without leaking, when its own secrets are bad", async () => {
  for (const env of [
    { voterKeySecret: undefined, lookupSecret: LOOKUP_SECRET },
    { voterKeySecret: "zz", lookupSecret: LOOKUP_SECRET },
    { voterKeySecret: VOTER_KEY_SECRET, lookupSecret: undefined },
    { voterKeySecret: VOTER_KEY_SECRET, lookupSecret: "short" },
  ]) {
    const res = await handle(req({ user_ids: [A] }, { secret: env.lookupSecret ?? "" }), env);
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes(VOTER_KEY_SECRET));
  }
});
