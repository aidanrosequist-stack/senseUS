import { supabase } from './supabase'

// The signed-in user's voter_key: the scrambled ID their votes are stored
// under (vote pseudonymization plan, migration 121). It's added to every
// login token by the senseus-keys project's sign-in hook, so we read it
// from the current token rather than the database.
//
// Use it to filter "my votes" queries: .eq('voter_key', voterKey).
// Don't drop the filter and rely on row-level security instead: admins
// can read every vote, so an admin's own pages would show everyone's.
//
// Returns null if there's no session, or if the token predates the hook
// and a refresh doesn't fix it. A null filter matches nothing, so the
// page shows "not voted yet" rather than someone else's votes.

const VOTER_KEY = /^[0-9a-f]{64}$/

export function voterKeyFromAccessToken(accessToken) {
  try {
    const part = accessToken.split('.')[1]
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')
    const claim = JSON.parse(atob(base64)).voter_key
    return typeof claim === 'string' && VOTER_KEY.test(claim) ? claim : null
  } catch {
    return null
  }
}

export async function getVoterKey() {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return null

  const key = voterKeyFromAccessToken(session.access_token)
  if (key) return key

  // Token issued before the hook existed (or while it was off): a fresh
  // token from the refresh flow carries the key.
  const { data: refreshed } = await supabase.auth.refreshSession()
  return refreshed?.session ? voterKeyFromAccessToken(refreshed.session.access_token) : null
}
