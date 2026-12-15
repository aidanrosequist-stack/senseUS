// Tests for supabase/functions/_shared/webPush.ts and send-push/logic.ts.
// Run (Node 22+):  node --experimental-strip-types --test supabase/tests/web-push.test.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { encryptPayload, vapidAuthorization, sendWebPush, b64urlToBytes, bytesToB64url } from "../functions/_shared/webPush.ts"
import { buildPayload, deliverBatch } from "../functions/send-push/logic.ts"

const enc = new TextEncoder()
const dec = new TextDecoder()

test("encryption matches the RFC 8291 worked example exactly", async () => {
  const out = await encryptPayload(enc.encode("When I grow up, I want to be a watermelon"),
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
    {
      senderPrivate: b64urlToBytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      senderPublic: b64urlToBytes("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"),
      salt: b64urlToBytes("DGv6ra1nlYgDCS1FRnbzlw"),
    })
  assert.equal(bytesToB64url(out),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
})

// What a browser does on receipt (RFC 8291 section 3, receiver side).
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8))
}
async function browserDecrypt(body, uaPair, uaPublicRaw, authSecret) {
  const salt = body.slice(0, 16)
  const idlen = body[20]
  const asPublic = body.slice(21, 21 + idlen)
  const ct = body.slice(21 + idlen)
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, [])
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaPair.privateKey, 256))
  const info = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublicRaw, ...asPublic])
  const ikm = await hkdf(authSecret, ecdh, info, 32)
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16)
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12)
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"])
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct))
  assert.equal(plain[plain.length - 1], 2, "last-record delimiter")
  return dec.decode(plain.slice(0, -1))
}

async function newSubscriber() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return { pair, pub, auth, p256dh: bytesToB64url(pub), authB64: bytesToB64url(auth) }
}

test("a fresh message decrypts on the receiving side, and is different every time", async () => {
  const s = await newSubscriber()
  const a = await encryptPayload(enc.encode('{"title":"Hi"}'), s.p256dh, s.authB64)
  const b = await encryptPayload(enc.encode('{"title":"Hi"}'), s.p256dh, s.authB64)
  assert.equal(await browserDecrypt(a, s.pair, s.pub, s.auth), '{"title":"Hi"}')
  assert.notEqual(bytesToB64url(a), bytesToB64url(b))
})

async function vapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  return { pair, publicKey: bytesToB64url(pub), privateKey: jwk.d, subject: "mailto:security@senseus.app" }
}

test("VAPID header: valid ES256 signature, right audience and expiry", async () => {
  const v = await vapidKeys()
  const h = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", v, 1_800_000_000)
  const m = h.match(/^vapid t=([^,]+), k=(.+)$/)
  assert.ok(m)
  assert.equal(m[2], v.publicKey)
  const [hd, cl, sig] = m[1].split(".")
  const claims = JSON.parse(dec.decode(b64urlToBytes(cl)))
  assert.deepEqual(claims, { aud: "https://fcm.googleapis.com", exp: 1_800_000_000 + 12 * 3600, sub: "mailto:security@senseus.app" })
  assert.equal(JSON.parse(dec.decode(b64urlToBytes(hd))).alg, "ES256")
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, v.pair.publicKey, b64urlToBytes(sig), enc.encode(`${hd}.${cl}`))
  assert.ok(ok)
})

test("sendWebPush posts an encrypted body with the right headers, and flags gone subscriptions", async () => {
  const s = await newSubscriber()
  const v = await vapidKeys()
  let seen
  const fetchFn = async (url, init) => { seen = { url, init }; return new Response(null, { status: 201 }) }
  const r = await sendWebPush({ endpoint: "https://web.push.apple.com/xyz", p256dh: s.p256dh, auth: s.authB64 }, { title: "T", body: "B" }, v, { urgency: "high", fetchFn })
  assert.deepEqual(r, { ok: true, status: 201, gone: false })
  assert.equal(seen.init.headers["Content-Encoding"], "aes128gcm")
  assert.equal(seen.init.headers.Urgency, "high")
  assert.equal(seen.init.headers.TTL, "86400")
  assert.match(seen.init.headers.Authorization, /^vapid t=/)
  assert.deepEqual(JSON.parse(await browserDecrypt(seen.init.body, s.pair, s.pub, s.auth)), { title: "T", body: "B" })

  for (const status of [404, 410]) {
    const g = await sendWebPush({ endpoint: "https://x.example/1", p256dh: s.p256dh, auth: s.authB64 }, {}, v, { fetchFn: async () => new Response(null, { status }) })
    assert.deepEqual(g, { ok: false, status, gone: true })
  }
})

test("buildPayload keeps tap targets on-site and trims long text", () => {
  const base = { id: "n1", user_id: "u", type: "badge_earned", priority: "normal", title: "T", body: "B" }
  assert.equal(buildPayload({ ...base, action_url: "/profile" }).url, "/profile")
  for (const bad of ["https://evil.example", "//evil.example", "javascript:alert(1)", null]) {
    assert.equal(buildPayload({ ...base, action_url: bad }).url, "/")
  }
  assert.equal(buildPayload({ ...base, action_url: null, body: "x".repeat(1000) }).body.length, 300)
  assert.equal(buildPayload({ ...base, action_url: null }).tag, "badge_earned:n1")
})

test("deliverBatch: every device of each recipient, gone ones removed, failures counted", async () => {
  const n = (id, user) => ({ id, user_id: user, type: "badge_earned", priority: "normal", title: "t", body: "b", action_url: null })
  const sub = (id, user, failure_count = 0) => ({ id, user_id: user, endpoint: `https://p/${id}`, p256dh: "k", auth: "a", failure_count })
  const outcome = { s1: { ok: true, status: 201, gone: false }, s2: { ok: false, status: 410, gone: true }, s3: { ok: false, status: 500, gone: false } }
  const calls = []
  const r = await deliverBatch([n("n1", "A"), n("n2", "A"), n("n3", "B"), n("n4", "C")],
    [sub("s1", "A"), sub("s2", "A"), sub("s3", "B", 4)],
    { send: async (s, note) => { calls.push(`${s.id}:${note.id}`); return outcome[s.id] }, concurrency: 1 })
  assert.equal(r.sent, 2)                       // s1 for n1 and n2
  assert.deepEqual(r.goneIds, ["s2"])
  assert.ok(!calls.includes("s2:n2"))           // not retried once gone
  assert.deepEqual(r.failureCounts, { s3: 5 })  // 4 earlier + 1
  assert.deepEqual(r.succeededIds, ["s1"])
  assert.ok(!calls.some((c) => c.endsWith(":n4"))) // C has no devices
})

test("deliverBatch: a thrown error counts as a failure, not a crash", async () => {
  const r = await deliverBatch(
    [{ id: "n1", user_id: "A", type: "x", priority: "normal", title: "", body: "", action_url: null }],
    [{ id: "s1", user_id: "A", endpoint: "https://p/1", p256dh: "k", auth: "a", failure_count: 0 }],
    { send: async () => { throw new Error("network") } })
  assert.deepEqual(r.failureCounts, { s1: 1 })
  assert.equal(r.sent, 0)
})
