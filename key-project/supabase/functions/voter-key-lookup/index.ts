// voter-key-lookup: computes voter_key for given login IDs, for senseUS's
// own server-side code only (step 2 of the vote pseudonymization plan,
// claude/senseUS-vote-pseudonymization-plan.md in the project notes).
//
// Runs in the separate senseus-keys project. Callers are trusted
// main-project edge functions that need someone else's voter_key: the
// one-time conversion of existing votes (step 3), and later account
// deletion, data export, Compare and ?Party. A user's own requests never
// need this: their key arrives in their login token (voter-key-hook).
//
// The caller must send the shared LOOKUP_SECRET in the
// "x-key-service-secret" header. It's a different secret from the
// sign-in hook's, so the two can be rotated independently, and it is
// only ever stored as an edge-function secret (never in a database).
//
// Request:  POST {"user_ids": ["<uuid>", ...]}   (1 to 500 ids)
// Response: 200 {"voter_keys": {"<uuid>": "<64 hex>", ...}, "voter_key_version": 1}
//
// Required secrets (key project): VOTER_KEY_SECRET (same value the hook
// uses), LOOKUP_SECRET (new; also set in the main project as
// KEY_SERVICE_SECRET). Deploy with --no-verify-jwt: callers authenticate
// with LOOKUP_SECRET, not a user login.

const MAX_IDS = 500;
const VOTER_KEY_VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LookupEnv = { voterKeySecret: string | undefined; lookupSecret: string | undefined };

const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Must stay identical to voter-key-hook's computeVoterKey (a test checks).
export async function computeVoterKey(voterKeySecretHex: string, userId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", hexToBytes(voterKeySecretHex), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(await crypto.subtle.sign("HMAC", key, encoder.encode(userId)));
}

// Compares fixed-length SHA-256 digests so neither content nor length
// leaks through timing.
async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

export async function handle(req: Request, env: LookupEnv): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  if (!env.voterKeySecret || !/^[0-9a-f]{64}$/.test(env.voterKeySecret) || !env.lookupSecret || env.lookupSecret.length < 32) {
    console.error("voter-key-lookup: VOTER_KEY_SECRET or LOOKUP_SECRET is missing or malformed");
    return json(500, { error: "Service misconfigured" });
  }

  const given = req.headers.get("x-key-service-secret") ?? "";
  if (!(await secretsMatch(given, env.lookupSecret))) {
    return json(401, { error: "Unauthorized" });
  }

  let body: { user_ids?: unknown };
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  const ids = body.user_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS) {
    return json(400, { error: `user_ids must be an array of 1 to ${MAX_IDS} ids` });
  }
  if (!ids.every((id) => typeof id === "string" && UUID.test(id))) {
    return json(400, { error: "Every user_id must be a UUID" });
  }

  const voterKeys: Record<string, string> = {};
  for (const id of ids as string[]) {
    const lower = id.toLowerCase();
    voterKeys[lower] = await computeVoterKey(env.voterKeySecret, lower);
  }
  return json(200, { voter_keys: voterKeys, voter_key_version: VOTER_KEY_VERSION });
}

// deno-lint-ignore no-explicit-any
const deno = (globalThis as any).Deno;
if (deno?.serve) {
  deno.serve((req: Request) =>
    handle(req, {
      voterKeySecret: deno.env.get("VOTER_KEY_SECRET"),
      lookupSecret: deno.env.get("LOOKUP_SECRET"),
    })
  );
}
