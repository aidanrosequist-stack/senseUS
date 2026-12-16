import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { BOTTOM_NAV_HEIGHT_PX } from '../layout/BottomNav'
import { useAuth } from '../../hooks/useAuth'
import { supabase } from '../../lib/supabase'
import { getInstallMode, subscribeToInstallChanges } from '../../lib/installPrompt'
import { getPushState, isInstalled, nudgeAllowed, recordNudgeDismissed, turnOnPush } from '../../lib/push'

// "Turn on notifications?" card (Aidan, 2026-12-16). Browsers don't let a
// site switch notifications on by itself, and asking with the browser's
// own prompt out of the blue gets reflexive "Block"s that can't be undone.
// So this card asks first, and the real prompt only appears after
// "Turn on".
//
// When: the first time the installed app is opened (the moment someone has
// just committed, and on iPhone the only way push works), or in a browser
// after 3 votes. Only on Explore, Activity and Profile, like the install
// card, and never at the same time as it (install goes first: on iPhone
// that's what makes push possible). "Not now" waits a week; after three,
// it stops. Blocking at the browser's prompt stops it for good.
const SHOW_ON_PATHS = new Set(['/explore', '/activity', '/profile'])
const MIN_VOTES_IN_BROWSER = 3

export default function PushNudge() {
  const { pathname } = useLocation()
  const { user } = useAuth()
  const [eligible, setEligible] = useState(false)
  const [installCardShowing, setInstallCardShowing] = useState(() => Boolean(getInstallMode()))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => subscribeToInstallChanges(() => setInstallCardShowing(Boolean(getInstallMode()))), [])

  const userId = user?.id
  useEffect(() => {
    if (!userId) return undefined
    let ignore = false
    ;(async () => {
      if (!nudgeAllowed()) return
      if ((await getPushState()) !== 'off') return
      if (!isInstalled()) {
        const { data } = await supabase.from('profiles').select('answers_count').eq('id', userId).maybeSingle()
        if ((data?.answers_count ?? 0) < MIN_VOTES_IN_BROWSER) return
      }
      if (!ignore) setEligible(true)
    })().catch(() => {})
    return () => { ignore = true }
  }, [userId])

  if (!eligible || installCardShowing || !SHOW_ON_PATHS.has(pathname)) return null

  async function turnOn() {
    setBusy(true)
    setError(null)
    try {
      const result = await turnOnPush()
      if (result === 'denied') recordNudgeDismissed({ forever: true })
      if (result === 'off') recordNudgeDismissed()
      setEligible(false)
    } catch (err) {
      setError(err?.message || 'Something went wrong. You can try again from Settings → Notifications.')
    }
    setBusy(false)
  }

  function notNow() {
    recordNudgeDismissed()
    setEligible(false)
  }

  return (
    <div
      role="dialog"
      aria-label="Turn on notifications"
      style={{
        position: 'fixed',
        left: '12px',
        right: '12px',
        bottom: `calc(${BOTTOM_NAV_HEIGHT_PX}px + 10px + env(safe-area-inset-bottom, 0px))`,
        zIndex: 99,
        background: '#FFFFFF',
        borderRadius: '14px',
        boxShadow: '0 6px 24px rgba(0, 0, 0, 0.16)',
        border: '0.5px solid #E5E7EB',
        padding: '12px 14px',
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        fontFamily: 'Merriweather, serif',
      }}
    >
      <img src="/icon-192.png" alt="" width="40" height="40" style={{ flexShrink: 0, borderRadius: '10px' }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '13px', fontWeight: 700, color: '#1A1A1A', marginBottom: '2px' }}>
          Turn on notifications?
        </div>
        <div style={{ fontSize: '12px', color: '#6B7280', lineHeight: 1.45 }}>
          Know when your ?Party! fills up, a friend compares with you, or a breaking question drops. Choose which ones in Settings.
        </div>
        {error && <div role="alert" style={{ fontSize: '12px', color: '#991B1B', marginTop: '4px' }}>{error}</div>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flexShrink: 0 }}>
        <button
          onClick={turnOn}
          disabled={busy}
          style={{ padding: '7px 12px', background: '#2D3DCA', color: 'white', border: 'none', borderRadius: '8px', fontSize: '12px', fontWeight: 700, cursor: busy ? 'default' : 'pointer', fontFamily: 'Merriweather, serif', opacity: busy ? 0.7 : 1 }}
        >
          Turn on
        </button>
        <button
          onClick={notNow}
          disabled={busy}
          style={{ padding: '6px 10px', background: 'transparent', color: '#6B7280', border: 'none', fontSize: '12px', cursor: 'pointer', fontFamily: 'Merriweather, serif' }}
        >
          Not now
        </button>
      </div>
    </div>
  )
}
