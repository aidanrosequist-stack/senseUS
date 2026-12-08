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

## Setup, step 3 (convert existing votes)

This fills `voter_key` on every vote and vote change that doesn't have
one yet. It only adds the new value; `user_id` stays and nothing users
see changes. Safe to run again (e.g. after votes were cast while the
sign-in hook was off).

1. Push, then `supabase db push` (migration 118).
2. **Main project** → Edge Functions → Secrets → add `KEY_LOOKUP_URL` =
   `https://<KEY_PROJECT_REF>.supabase.co/functions/v1/voter-key-lookup`.
   (`KEY_SERVICE_SECRET` is already there from step 2.)
3. Deploy to the **main** project, from the repo root:
   ```
   supabase functions deploy backfill-voter-keys --project-ref <MAIN_PROJECT_REF> --no-verify-jwt
   ```
4. In PowerShell, load the secret without it showing on screen or in
   your history (paste `KEY_SERVICE_SECRET` from Bitwarden at the prompt
   with **Ctrl+Shift+V**; plain Ctrl+V or right-click can cut the paste
   short at a hidden prompt):
   ```
   $s = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host -AsSecureString "Secret")))
   $s.Length
   ```
   The length must be 64. Alternatively, copy it from Bitwarden and run
   `$s = (Get-Clipboard).Trim()`, then copy something else to clear the
   clipboard.
5. **Dry run** (writes nothing; checks the secrets and that the key
   project agrees with the keys already on your newest votes):
   ```
   curl.exe -s -X POST "https://<MAIN_PROJECT_REF>.supabase.co/functions/v1/backfill-voter-keys?dry_run=1" -H "x-key-service-secret: $s"
   ```
   Expect `"dry_run": true` and a `before` block with the counts.
6. **Real run:** the same command without `?dry_run=1`. Expect
   `"done": true`, and in `after`: `votes_missing_key: 0`,
   `vote_changes_missing_key: 0`, `voters_with_conflicting_keys: 0`.
7. Close PowerShell (or run `Remove-Variable s`).

Any time later, the main project's SQL editor can show the same counts:
`select voter_key_backfill_status();`

If it says **voter_key mismatch**, nothing was written: the hook and the
lookup function have different `VOTER_KEY_SECRET` values in the key
project. Stop and check before anything else.

## Keeping it healthy

- Sign-in depends on this function once the hook is on. Keep the project
  on the same plan as the main project when that moves to Pro, so it is
  never paused for inactivity.
- Never commit either secret. The repo is public.
