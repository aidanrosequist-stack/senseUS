// Tests for key-project/supabase/functions/voter-key-hook.
// Run (Node 22+):  node --experimental-strip-types --test key-project/test/voter-key-hook.test.mjs
//
// Requests are signed here with Node's own crypto, independently of the
// function's WebCrypto code, following the Standard Webhooks scheme
// Supabase Auth uses for HTTPS hooks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { handle, computeVoterKey } from "../supabase/functions/voter-key-hook/index.ts";

const VOTER_KEY_SECRET = "a".repeat(64);
const HOOK_KEY = randomBytes(24);
const HOOK_SECRET = `v1,whsec_${HOOK_KEY.toString("base64")}`;
const ENV = { voterKeySecret: VOTER_KEY_SECRET, hookSecret: HOOK_SECRET };
const NOW = 1_800_000_000;
const USER = "1b001ae2-8108-4bdc-83b2-a82ba9663f3d";
const CLAIMS = { aud: "authenticated", exp: NOW + 3600, iat: NOW, sub: USER, role: "authenticated", aal: "aal1", session_id: "s", is_anonymous: false, phone: "15551234567" };

function signed(bodyObj, { key = HOOK_KEY, ts = NOW, id = "msg_1", tamper = false } = {}) {
  const body = JSON.stringify(bodyObj);
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://example.test/functions/v1/voter-key-hook", {
    method: "POST",
    headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` },
    body: tamper ? body.replace(USER, "00000000-0000-0000-0000-000000000000") : body,
  });
}

const expectedKey = (secretHex, userId) => createHmac("sha256", Buffer.from(secretHex, "hex")).update(userId).digest("hex");

test("adds voter_key and keeps every original claim", async () => {
  const res = await handle(signed({ user_id: USER, claims: CLAIMS, authentication_method: "otp" }), ENV, NOW);
  assert.equal(res.status, 200);
  const { claims } = await res.json();
  for (const [k, v] of Object.entries(CLAIMS)) assert.deepEqual(claims[k], v, `claim ${k} kept`);
  assert.equal(claims.voter_key, expectedKey(VOTER_KEY_SECRET, USER));
  assert.equal(claims.voter_key_version, 1);
  assert.match(claims.voter_key, /^[0-9a-f]{64}$/);
});

test("same user always gets the same key; different users and secrets differ", async () => {
  const a1 = await computeVoterKey(VOTER_KEY_SECRET, USER);
  const a2 = await computeVoterKey(VOTER_KEY_SECRET, USER);
  const b = await computeVoterKey(VOTER_KEY_SECRET, "00000000-0000-0000-0000-000000000001");
  const c = await computeVoterKey("b".repeat(64), USER);
  assert.equal(a1, a2);
  assert.notEqual(a1, b);
  assert.notEqual(a1, c);
});

test("user id case doesn't change the key", async () => {
  const res = await handle(signed({ user_id: USER.toUpperCase(), claims: CLAIMS }), ENV, NOW);
  const { claims } = await res.json();
  assert.equal(claims.voter_key, expectedKey(VOTER_KEY_SECRET, USER));
});

test("rejects a wrong signing key", async () => {
  const res = await handle(signed({ user_id: USER, claims: CLAIMS }, { key: randomBytes(24) }), ENV, NOW);
  assert.equal(res.status, 401);
});

test("rejects a tampered body", async () => {
  const res = await handle(signed({ user_id: USER, claims: CLAIMS }, { tamper: true }), ENV, NOW);
  assert.equal(res.status, 401);
});

test("rejects an old (replayed) request", async () => {
  const res = await handle(signed({ user_id: USER, claims: CLAIMS }, { ts: NOW - 600 }), ENV, NOW);
  assert.equal(res.status, 401);
});

test("rejects missing signature headers", async () => {
  const res = await handle(new Request("https://x.test", { method: "POST", body: "{}" }), ENV, NOW);
  assert.equal(res.status, 401);
});

test("rejects non-POST", async () => {
  const res = await handle(new Request("https://x.test", { method: "GET" }), ENV, NOW);
  assert.equal(res.status, 405);
});

test("rejects a malformed payload even when correctly signed", async () => {
  for (const bad of [{ claims: CLAIMS }, { user_id: "not-a-uuid", claims: CLAIMS }, { user_id: USER }]) {
    const res = await handle(signed(bad), ENV, NOW);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test("fails closed when secrets are missing or malformed", async () => {
  for (const env of [
    { voterKeySecret: undefined, hookSecret: HOOK_SECRET },
    { voterKeySecret: "abc", hookSecret: HOOK_SECRET },
    { voterKeySecret: "A".repeat(64), hookSecret: HOOK_SECRET },
    { voterKeySecret: VOTER_KEY_SECRET, hookSecret: undefined },
  ]) {
    const res = await handle(signed({ user_id: USER, claims: CLAIMS }), env, NOW);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes(VOTER_KEY_SECRET), "never leaks the secret");
  }
});

test("accepts when one of several signatures matches (key rotation)", async () => {
  const req = signed({ user_id: USER, claims: CLAIMS });
  const good = req.headers.get("webhook-signature");
  const body = await req.text();
  const res = await handle(new Request("https://x.test", {
    method: "POST",
    headers: { "webhook-id": "msg_1", "webhook-timestamp": String(NOW), "webhook-signature": `v1,AAAA ${good}` },
    body,
  }), ENV, NOW);
  assert.equal(res.status, 200);
});
