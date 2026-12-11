# senseUS key project

A second Supabase project, in the same Supabase account as the main app,
that holds the secret used to store votes under a scrambled ID
(`voter_key`) instead of the login ID. It holds no user data. See
`claude/senseUS-vote-pseudonymization-plan.md` in the project notes for
the full plan.

**Why separate:** the main database never stores the link between a
login and a voter_key. Anyone with access to the main project alone
(a leaked database copy, a leaked service key, someone in its SQL
editor) can't connect a person to their votes. Someone with access to
the whole Supabase account still can, and senseUS doesn't claim
otherwise.

## Functions

- `voter-key-hook`: Supabase Auth "Custom Access Token" hook. Adds
  `voter_key = HMAC-SHA256(VOTER_KEY_SECRET, user_id)` (hex) and
  `voter_key_version` to every login token the main project issues.
- `voter-key-lookup`: for senseUS's own server code only. Given up to
  500 login IDs, returns their voter_keys. Callers must send
  `LOOKUP_SECRET` in the `x-key-service-secret` header. Used for the
  one-time conversion of existing votes, and later by account deletion,
  data export, Compare and ?Party, which need someone else's key.

Tests (Node 22+, from the repo root):

```
node --experimental-strip-types --test key-project/test/voter-key-hook.test.mjs key-project/test/voter-key-lookup.test.mjs
```

## Setup (step 1 of the plan; no data changes)

1. **Create the project.** In the Supabase dashboard, in the same
   organization as senseUS, create a new project named `senseus-keys`,
   in the same region as the main project. Save its database password in
   Bitwarden. Note its project ref (the code in its URL).
2. **Generate the secret on your own computer**, never in a chat:
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
   Save it in Bitwarden **and** offline (printed or on a USB stick),
   labelled "senseUS VOTER_KEY_SECRET (v1)". Losing it permanently breaks
   everyone's link to their own votes once votes are converted.
3. **Store it in the key project:** key project → Edge Functions →
   Secrets → add `VOTER_KEY_SECRET` = the value from step 2. (The
   dashboard avoids leaving it in your terminal history.)
4. **Deploy the function**, from the repo root:
   ```
   supabase functions deploy voter-key-hook --workdir key-project --project-ref <KEY_PROJECT_REF> --no-verify-jwt
   ```
5. **Create the hook in the MAIN project:** main project → Authentication
   → Hooks → Custom Access Token → HTTPS. URL:
   `https://<KEY_PROJECT_REF>.supabase.co/functions/v1/voter-key-hook`.
   Generate the secret it offers (it starts `v1,whsec_`) and copy it.
   **Don't enable the hook yet.**
6. **Store that hook secret in the key project:** key project → Edge
   Functions → Secrets → add `HOOK_SECRET` = the `v1,whsec_...` value.
   Save it in Bitwarden too.
7. **Enable the hook** in the main project.
8. **Check it:** sign out of senseus.app and sign back in, then in the
   browser's developer console run:
   ```js
   const k = Object.keys(localStorage).find(k => k.endsWith('-auth-token'));
   const t = JSON.parse(localStorage[k]).access_token;
   JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).voter_key
   ```
   It should print a 64-character hex string, the same every time you
   sign in. Don't paste your token into any website.

**If sign-in breaks:** turn the hook off in the main project
(Authentication → Hooks). Sign-in goes back to exactly how it was;
nothing else depends on the hook yet. The key project's function logs
say why (most often a missing or mistyped secret).

## Setup, step 2 (lookup function; no data changes)

Do this after pushing migration 117 (`supabase db push` in the main
project). From then on, new votes and vote changes record voter_key.

1. **Generate a second secret on your own computer** (same command as
   above). Save it in Bitwarden as "senseUS LOOKUP_SECRET". This one can
   be replaced any time; it only guards the lookup function.
2. **Store it in the key project:** Edge Functions → Secrets → add
   `LOOKUP_SECRET`.
3. **Store the same value in the MAIN project:** Edge Functions → Secrets
   → add `KEY_SERVICE_SECRET`. (Its later callers live there.)
4. **Deploy**, from the repo root:
   ```
   supabase functions deploy voter-key-lookup --workdir key-project --project-ref <KEY_PROJECT_REF> --no-verify-jwt
   ```
5. **Check it refuses strangers:**
   ```
   curl -s -X POST https://<KEY_PROJECT_REF>.supabase.co/functions/v1/voter-key-lookup -d "{}"
   ```
   (In Windows PowerShell, type `curl.exe` instead of `curl`.)
   It should print `{"error":"Unauthorized"}`. (`Service misconfigured`
   means a secret is missing in the key project.)

## Step 3 (done 2026-12-08)

Existing votes were converted to voter_key with a one-time
backfill-voter-keys function (1,577 votes, 25 vote changes). Since
migration 125 votes carry no user_id at all, so that tool and its
database functions were removed. To remove the deployed copy:
```
supabase functions delete backfill-voter-keys --project-ref <MAIN_PROJECT_REF>
```

## Keeping it healthy

- Sign-in depends on this function once the hook is on. Keep the project
  on the same plan as the main project when that moves to Pro, so it is
  never paused for inactivity.
- Never commit either secret. The repo is public.
