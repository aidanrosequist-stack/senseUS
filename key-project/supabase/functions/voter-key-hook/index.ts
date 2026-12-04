// voter-key-hook: Supabase Auth "Custom Access Token" hook (HTTPS).
//
// Runs in the separate senseUS key project, never in the main project.
// Every time the main project issues or refreshes a login token, Supabase
// Auth calls this function, and it adds one claim:
//
//   voter_key = HMAC-SHA256(VOTER_KEY_SECRET, user_id)  (hex)
//
// The main database will store votes under voter_key instead of the
// login ID, and its row-level security will read voter_key from the
// signed token. The secret lives only here, so the main database on its
// own can't connect a person to their votes. See
// claude/senseUS-vote-pseudonymization-plan.md in the project notes.
//
// Required secrets (set in the key project, never committed):
//   VOTER_KEY_SECRET  64 hex characters (32 random bytes). Backed up
//                     offline and in Bitwarden. Losing it permanently
//                     breaks everyone's link to their own votes.
//   HOOK_SECRET       the "v1,whsec_..." value the main project's Auth
//                     Hooks page shows for this hook. Proves a request
//                     really comes from Supabase Auth.
//
// Deploy with --no-verify-jwt: Supabase Auth signs these calls with the
// Standard Webhooks scheme (checked below), not with a user's login token.

const TOLERANCE_SECONDS = 5 * 60;
const VOTER_KEY_VERSION = 1;

type HookEnv = { voterKeySecret: string | undefined; hookSecret: string | undefined };

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: ArrayBuffer): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function hmacSha256(key: Uint8Array, message: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Standard Webhooks verification (https://www.standardwebhooks.com),
// which Supabase Auth uses for HTTPS hooks: the signature is
// base64(HMAC-SHA256(secret, "<id>.<timestamp>.<body>")).
async function verifyWebhook(body: string, headers: Headers, hookSecret: string, nowSeconds: number): Promise<boolean> {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const signatures = headers.get("webhook-signature");
  if (!id || !timestamp || !signatures) return false;

  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) return false;

  const keyB64 = hookSecret.replace(/^v1,/, "").replace(/^whsec_/, "");
  let key: Uint8Array;
  try {
    key = base64ToBytes(keyB64);
  } catch {
    return false;
  }
  const expected = bytesToBase64(await hmacSha256(key, `${id}.${timestamp}.${body}`));

  // The header may carry several space-separated "v1,<sig>" entries.
  return signatures.split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    return version === "v1" && typeof sig === "string" && timingSafeEqual(sig, expected);
  });
}

export async function computeVoterKey(voterKeySecretHex: string, userId: string): Promise<string> {
  return bytesToHex(await hmacSha256(hexToBytes(voterKeySecretHex), userId));
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

export async function handle(req: Request, env: HookEnv, nowSeconds = Math.floor(Date.now() / 1000)): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  // Fail closed on misconfiguration: a token without voter_key would
  // later fail every vote anyway, and failing here makes the problem
  // obvious at sign-in instead. To roll back, turn the hook off in the
  // main project's Authentication -> Hooks page.
  if (!env.voterKeySecret || !/^[0-9a-f]{64}$/.test(env.voterKeySecret) || !env.hookSecret) {
    console.error("voter-key-hook: VOTER_KEY_SECRET or HOOK_SECRET is missing or malformed");
    return json(500, { error: { http_code: 500, message: "Sign-in is temporarily unavailable." } });
  }

  const body = await req.text();
  if (!(await verifyWebhook(body, req.headers, env.hookSecret, nowSeconds))) {
    return json(401, { error: "Invalid signature" });
  }

  let payload: { user_id?: string; claims?: Record<string, unknown> };
  try {
    payload = JSON.parse(body);
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  const userId = payload.user_id;
  const claims = payload.claims;
  if (typeof userId !== "string" || !/^[0-9a-f-]{36}$/i.test(userId) || !claims || typeof claims !== "object") {
    return json(400, { error: "Unexpected payload" });
  }

  // Keep every claim Supabase sent (several are required) and add ours.
  return json(200, {
    claims: {
      ...claims,
      voter_key: await computeVoterKey(env.voterKeySecret, userId.toLowerCase()),
      voter_key_version: VOTER_KEY_VERSION,
    },
  });
}

// deno-lint-ignore no-explicit-any
const deno = (globalThis as any).Deno;
if (deno?.serve) {
  deno.serve((req: Request) =>
    handle(req, {
      voterKeySecret: deno.env.get("VOTER_KEY_SECRET"),
      hookSecret: deno.env.get("HOOK_SECRET"),
    })
  );
}
