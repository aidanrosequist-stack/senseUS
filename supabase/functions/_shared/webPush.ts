// Web Push sending, written against the standards directly with WebCrypto
// (no npm package): message encryption per RFC 8291 (aes128gcm, RFC 8188)
// and VAPID sender identification per RFC 8292. Push services (Apple,
// Google, Mozilla) relay the encrypted message but cannot read it; only
// the subscribed browser holds the key to decrypt it.
//
// No Deno or Supabase imports, so it's tested with plain Node against the
// RFC 8291 worked example (supabase/tests/web-push.test.mjs).

const enc = new TextEncoder()

export function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToB64url(bytes: Uint8Array): string {
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8))
}

// P-256 key pair from raw bytes: private d (32) + uncompressed public (65).
async function importEcKeyPair(privateD: Uint8Array, publicRaw: Uint8Array, alg: "ECDH" | "ECDSA") {
  const jwk = {
    kty: "EC", crv: "P-256", ext: true,
    d: bytesToB64url(privateD),
    x: bytesToB64url(publicRaw.slice(1, 33)),
    y: bytesToB64url(publicRaw.slice(33, 65)),
  }
  const usages = alg === "ECDH" ? ["deriveBits"] : ["sign"]
  return crypto.subtle.importKey("jwk", jwk, alg === "ECDH" ? { name: "ECDH", namedCurve: "P-256" } : { name: "ECDSA", namedCurve: "P-256" }, false, usages as KeyUsage[])
}

export interface EncryptOptions {
  // For tests only: fixed sender key pair and salt (RFC 8291 example).
  // Normally both are fresh random values for every message.
  senderPrivate?: Uint8Array
  senderPublic?: Uint8Array
  salt?: Uint8Array
}

// RFC 8291 + RFC 8188: one record, no padding beyond the delimiter.
export async function encryptPayload(
  plaintext: Uint8Array,
  subscriberPublicB64: string,
  authSecretB64: string,
  opts: EncryptOptions = {},
): Promise<Uint8Array> {
  const uaPublic = b64urlToBytes(subscriberPublicB64)
  const authSecret = b64urlToBytes(authSecretB64)
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad subscriber public key")
  if (authSecret.length !== 16) throw new Error("bad auth secret")

  let asPrivateKey: CryptoKey
  let asPublic: Uint8Array
  if (opts.senderPrivate && opts.senderPublic) {
    asPrivateKey = await importEcKeyPair(opts.senderPrivate, opts.senderPublic, "ECDH")
    asPublic = opts.senderPublic
  } else {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair
    asPrivateKey = pair.privateKey
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  }
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16))

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, [])
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPrivateKey, 256))

  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, asPublic)
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32)
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16)
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12)

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"])
  const record = concat(plaintext, new Uint8Array([2])) // 0x02 = last record
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, record))

  const rs = 4096
  const header = concat(salt, new Uint8Array([rs >>> 24, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255]), new Uint8Array([asPublic.length]), asPublic)
  return concat(header, ciphertext)
}

// RFC 8292 VAPID: a short-lived ES256 JWT for the push service's origin.
export async function vapidAuthorization(
  endpoint: string,
  vapid: { publicKey: string; privateKey: string; subject: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const aud = new URL(endpoint).origin
  const header = bytesToB64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })))
  const claims = bytesToB64url(enc.encode(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: vapid.subject })))
  const signingInput = `${header}.${claims}`
  const key = await importEcKeyPair(b64urlToBytes(vapid.privateKey), b64urlToBytes(vapid.publicKey), "ECDSA")
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(signingInput)))
  return `vapid t=${signingInput}.${bytesToB64url(sig)}, k=${vapid.publicKey}`
}

export interface PushSubscriptionKeys { endpoint: string; p256dh: string; auth: string }

export interface SendResult { ok: boolean; status: number; gone: boolean }

// Sends one message. `gone` means the subscription no longer exists
// (404/410) and should be deleted.
export async function sendWebPush(
  sub: PushSubscriptionKeys,
  payload: unknown,
  vapid: { publicKey: string; privateKey: string; subject: string },
  opts: { ttlSeconds?: number; urgency?: "very-low" | "low" | "normal" | "high"; fetchFn?: typeof fetch } = {},
): Promise<SendResult> {
  const body = await encryptPayload(enc.encode(JSON.stringify(payload)), sub.p256dh, sub.auth)
  const res = await (opts.fetchFn ?? fetch)(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuthorization(sub.endpoint, vapid),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(opts.ttlSeconds ?? 86400),
      Urgency: opts.urgency ?? "normal",
    },
    body,
  })
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 }
}
