import { supabase } from './supabase'

// Web Push for this device (migration 126). The service worker
// (public/sw.js) shows notifications; the send-push edge function sends
// them. VITE_VAPID_PUBLIC_KEY is the public half of the VAPID key pair
// (the private half is only in the edge function's secrets).

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

export function urlBase64ToUint8Array(base64) {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(padded)
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

function isNativeApp() {
  return Boolean(window.Capacitor?.isNativePlatform?.())
}

export function isInstalled() {
  return window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true
}

function isIos() {
  const ua = navigator.userAgent || ''
  return /iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && navigator.maxTouchPoints > 1)
}

// What the settings page should offer on this device:
//   'unsupported'      this browser can't do push (or the Android app wrapper)
//   'needs-install'    iPhone/iPad: add to Home Screen first
//   'not-configured'   VAPID key missing from this build
//   'denied'           the person blocked notifications for this site
//   'on' / 'off'       current state for this device
export async function getPushState() {
  if (isNativeApp()) return 'unsupported'
  if (isIos() && !isInstalled()) return 'needs-install'
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported'
  if (!VAPID_PUBLIC_KEY) return 'not-configured'
  if (Notification.permission === 'denied') return 'denied'
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = reg ? await reg.pushManager.getSubscription() : null
  return sub && Notification.permission === 'granted' ? 'on' : 'off'
}

async function saveSubscription(sub) {
  const json = sub.toJSON()
  const { error } = await supabase.rpc('save_push_subscription', {
    p_endpoint: json.endpoint,
    p_p256dh: json.keys.p256dh,
    p_auth: json.keys.auth,
  })
  if (error) throw error
}

// Must be called from a tap (iOS only allows the permission prompt then).
export async function turnOnPush() {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off'

  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  await navigator.serviceWorker.ready
  let sub = await reg.pushManager.getSubscription()
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    })
  }
  await saveSubscription(sub)
  return 'on'
}

export async function turnOffPush() {
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = reg ? await reg.pushManager.getSubscription() : null
  if (sub) {
    await supabase.rpc('remove_push_subscription', { p_endpoint: sub.endpoint })
    await sub.unsubscribe()
  }
  return 'off'
}

// On sign-in / app start: if this device already has push on, make sure
// the server has its current subscription for the signed-in account
// (browsers occasionally rotate subscriptions, and a shared device may
// have changed hands). Never prompts.
export async function resyncPush() {
  try {
    if ((await getPushState()) !== 'on') return
    const reg = await navigator.serviceWorker.getRegistration('/')
    const sub = reg && (await reg.pushManager.getSubscription())
    if (sub) await saveSubscription(sub)
  } catch {
    // best-effort
  }
}

// ---- The "turn on notifications" nudge (components/ui/PushNudge.jsx) ----
// Remembered only in this browser: how many times "Not now" was tapped
// and when. Asks again a week after each "Not now", at most 3 times.
const NUDGE_KEY = 'senseus-push-nudge'
const NUDGE_WAIT_DAYS = 7
const NUDGE_MAX_DISMISSALS = 3

function readNudge() {
  try {
    const v = JSON.parse(window.localStorage.getItem(NUDGE_KEY) || '{}')
    return { count: Number(v.count) || 0, last: Number(v.last) || 0 }
  } catch {
    return { count: 0, last: 0 }
  }
}

export function nudgeAllowed() {
  const { count, last } = readNudge()
  if (count >= NUDGE_MAX_DISMISSALS) return false
  return !last || Date.now() - last >= NUDGE_WAIT_DAYS * 24 * 60 * 60 * 1000
}

export function recordNudgeDismissed({ forever = false } = {}) {
  const { count } = readNudge()
  try {
    window.localStorage.setItem(NUDGE_KEY, JSON.stringify({
      count: forever ? NUDGE_MAX_DISMISSALS : count + 1,
      last: Date.now(),
    }))
  } catch {
    // storage unavailable: the nudge may show again next visit, which is fine
  }
}
