import { useState, useEffect, useCallback, useMemo } from 'react'
import { usePageTitle } from '../hooks/usePageTitle'
import { useParams, useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../hooks/useAuth'
import { BADGE_EMOJI } from '../lib/badgeInfo'
import LoadingSpinner from '../components/ui/LoadingSpinner'

const VOTE_COLORS = {
  yes: '#6d8a1c', ly: '#d9c01a', ln: '#c2731f', no: '#c21f1f'
}

const VOTE_LABELS = {
  yes: 'yes', ly: 'leaning yes', ln: 'leaning no', no: 'no'
}

// Darker text for the white-background/darker-border pill style, same
// hex values as Explore's VOTE_BADGE_TEXT / Activity's VOTE_PILL_STYLES —
// see Explore.jsx's own comment for why this palette (not true tier-1 as
// the text color) was chosen for contrast reasons.
const VOTE_BADGE_TEXT = {
  yes: '#4d621d', ly: '#7a6b0e', ln: '#7a4513', no: '#7a1313',
}

// 'Closely' groups by side of the issue (yes/leaning-yes vs no/leaning-no);
// 'exactly' only counts agreement when both picked the identical choice.
const SAME_SIDE = { yes: 'yes', ly: 'yes', ln: 'no', no: 'no' }

function agrees(mine, theirs, mode) {
  if (mode === 'exactly') return mine === theirs
  return SAME_SIDE[mine] === SAME_SIDE[theirs]
}

// Extracted from the inline map it used to live in so the agree/disagree
// split below can render each group with the same markup without
// duplicating it.
function SharedQuestionCard({ s, isAgree }) {
  return (
    <div style={{ background: '#FFFFFF', border: isAgree ? '1px solid #eef3e0' : '0.5px solid #E5E7EB', borderRadius: '10px', padding: '12px 14px' }}>
      <div style={{ fontSize: '13px', color: '#1A1A1A', marginBottom: '8px', lineHeight: 1.4 }}>
        {s.question.text}
      </div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
        <span style={{ fontSize: '11px', padding: '3px 10px', borderRadius: '20px', background: '#FFFFFF', border: `1.5px solid ${VOTE_COLORS[s.mine]}`, color: VOTE_BADGE_TEXT[s.mine], fontWeight: 700 }}>
          You: {VOTE_LABELS[s.mine]}
        </span>
        <span style={{ fontSize: '11px', padding: '3px 10px', borderRadius: '20px', background: '#FFFFFF', border: `1.5px solid ${VOTE_COLORS[s.theirs]}`, color: VOTE_BADGE_TEXT[s.theirs], fontWeight: 700 }}>
          Them: {VOTE_LABELS[s.theirs]}
        </span>
        {isAgree && (
          <span style={{ marginLeft: 'auto', fontSize: '11px', color: '#4d621d', fontWeight: 700 }}>
            ✓ agree
          </span>
        )}
      </div>
    </div>
  )
}

function getDisplayName(profile) {
  if (!profile) return 'Anonymous'
  if (profile.display_preference === 'anon') return profile.anon_name || 'Anonymous'
  if (profile.display_preference === 'first_only') return profile.first_name
  // Was `${profile.first_name} ${profile.last_initial}.` unconditionally --
  // when last_initial is genuinely null (a 'full'-preference account with
  // no last name on file), a template literal stringifies JS null as the
  // literal text "null", rendering as "Debman null." instead of just
  // "Debman". Matches the guard AdminReports.jsx already had.
  return `${profile.first_name}${profile.last_initial ? ` ${profile.last_initial}.` : ''}`
}

export default function Compare() {
  usePageTitle('Compare')
  const { token } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()

  const [loading, setLoading] = useState(true)
  const [tokenRow, setTokenRow] = useState(null)
  const [notFound, setNotFound] = useState(false)
  const [senderProfile, setSenderProfile] = useState(null)
  const [comparison, setComparison] = useState(null)
  const [processing, setProcessing] = useState(false)
  const [matchMode, setMatchMode] = useState('closely')

  const loadComparison = useCallback(async (tr) => {
    const otherId = tr.sender_id === user.id ? tr.recipient_id : tr.sender_id

    // Used to fetch both accounts' entire vote histories (unbounded) and
    // intersect them in JS, then fetch every shared question. For two
    // long-time users that's an ever-growing full-history download on
    // both sides. get_comparison computes the intersection server-side
    // via a self-join on votes, so only the shared rows ever cross the
    // wire.
    //
    // The two profile lookups went through get_public_profiles() as of
    // migration 054, replacing a direct public_profiles SELECT that had
    // no scoping at the grant level (same fix shape as public_votes in
    // migration 051). The RPC always returns the view's full column set,
    // so this just keeps destructuring the same fields as before.
    const [{ data: sharedRows }, { data: otherProfile }, { data: myProfile }] = await Promise.all([
      // Since migration 122 this goes through the compare-votes edge
      // function, which only answers the two people on an accepted
      // comparison and finds both sides' votes by voter_key.
      supabase.functions.invoke('compare-votes', { body: { token: tr.token } }),
      supabase.rpc('get_public_profiles', { p_user_ids: [otherId] }).single(),
      supabase.rpc('get_public_profiles', { p_user_ids: [user.id] }).single(),
    ])

    const enriched = (sharedRows?.rows || []).map(r => ({
      questionId: r.question_id,
      mine: r.mine,
      theirs: r.theirs,
      question: { id: r.question_id, text: r.question_text, domain: r.domain },
    }))

    setComparison({ otherProfile, myProfile, shared: enriched })
    // Note: eslint's exhaustive-deps rule is satisfied by [user?.id] directly
    // here (it only sees the .id access), unlike the other fix sites in this
    // pass where a disable comment was needed — so none is added here.
  }, [user?.id])

  // Recomputed client-side, not refetched — toggling match mode just
  // re-scores the same already-loaded mine/theirs pairs, so this is
  // instant with no loading state.
  const { agreementPct, byDomain } = useMemo(() => {
    const shared = comparison?.shared || []
    if (shared.length === 0) return { agreementPct: null, byDomain: {} }

    const agreeCount = shared.filter(s => agrees(s.mine, s.theirs, matchMode)).length
    const pct = Math.round((agreeCount / shared.length) * 100)

    const domains = {}
    shared.forEach(s => {
      const d = s.question.domain || 'other'
      if (!domains[d]) domains[d] = { agree: 0, total: 0 }
      domains[d].total += 1
      if (agrees(s.mine, s.theirs, matchMode)) domains[d].agree += 1
    })

    return { agreementPct: pct, byDomain: domains }
  }, [comparison, matchMode])

  // Previously rendered in comparison.shared's raw order (whatever
  // get_comparison()'s self-join happened to return -- effectively
  // random, per the user's report). Partitioned here instead so
  // agreeing questions group together above disagreeing ones, with
  // each group keeping its original relative order. Recomputed when
  // matchMode changes since "agree" itself depends on it (closely vs.
  // exactly).
  const { matchingShared, nonMatchingShared } = useMemo(() => {
    const shared = comparison?.shared || []
    const matching = []
    const nonMatching = []
    for (const s of shared) {
      (agrees(s.mine, s.theirs, matchMode) ? matching : nonMatching).push(s)
    }
    return { matchingShared: matching, nonMatchingShared: nonMatching }
  }, [comparison, matchMode])

  const myBadges = comparison?.myProfile?.badges || []
  const theirBadges = comparison?.otherProfile?.badges || []
  const sharedBadges = myBadges.filter(b => theirBadges.includes(b))
  const onlyMyBadges = myBadges.filter(b => !theirBadges.includes(b))
  const onlyTheirBadges = theirBadges.filter(b => !myBadges.includes(b))

  useEffect(() => {
    async function load() {
      // As of migration 079, comparison_tokens has zero standing grants —
      // a direct select() here used to also let a caller list EVERY
      // pending token at once by omitting the .eq() filter (RLS can't
      // tell "filtered by one known token" from "no filter" at the row
      // level). Requiring the token as an RPC argument is what actually
      // enforces "you must already know the exact token".
      const { data: tr } = await supabase
        .rpc('get_comparison_token', { p_token: token })
        .maybeSingle()

      if (!tr) {
        setNotFound(true)
        setLoading(false)
        return
      }

      setTokenRow(tr)

      // As of migration 054, via get_public_profiles() -- see the note
      // in loadComparison() above.
      const { data: sp } = await supabase
        .rpc('get_public_profiles', { p_user_ids: [tr.sender_id] })
        .single()
      setSenderProfile(sp)

      if (tr.status === 'accepted') {
        await loadComparison(tr)
      }

      setLoading(false)
    }

    if (user) load()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: user.id, not the user object, is the real dependency (see ProtectedRoute.jsx for the same pattern) — loadComparison's own identity is now stable across token refreshes too, since its useCallback was fixed the same way.
  }, [token, user?.id, loadComparison])

  async function handleAccept() {
    setProcessing(true)
    // Was a raw table update with no expiry check — accept_comparison_token
    // enforces the 48h expiry (and self-accept/double-accept) server-side,
    // since a client-side-only check can always be bypassed.
    //
    // As of migration 074, every rejection (rate-limited, not found,
    // self-accept, already-processed, expired) comes back as a normal
    // row with a rejected_reason instead of a thrown error — needed so
    // the rate-limit cooldown's own timestamp write always commits, even
    // on a bad-token guess (a RAISE EXCEPTION would have rolled that
    // write back along with everything else in the same call).
    const { data, error } = await supabase.rpc('accept_comparison_token', { p_token: token }).single()

    if (error) {
      alert(error.message || 'This link is no longer available — it may have already been used or expired.')
      setProcessing(false)
      return
    }

    const REJECTION_MESSAGES = {
      rate_limited: "You're trying that a little too fast — give it a second and try again.",
      not_found: 'This comparison link could not be found.',
      self_accept: 'You cannot accept your own comparison link.',
      already_processed: 'This comparison link is no longer pending.',
      expired: 'This comparison link has expired.',
    }

    if (data?.rejected_reason && REJECTION_MESSAGES[data.rejected_reason]) {
      alert(REJECTION_MESSAGES[data.rejected_reason])
      setProcessing(false)
      return
    }

    const updated = { ...tokenRow, status: 'accepted', recipient_id: user.id }
    setTokenRow(updated)
    await loadComparison(updated)
    setProcessing(false)
  }

  async function handleDecline() {
    setProcessing(true)
    // Was a raw table update with no ownership check at all (migration
    // 079 found it let ANY authenticated user — not just this link's
    // holder — decline a stranger's pending invite). decline_comparison_token
    // enforces the same not-found/already-processed/expired checks and
    // rate limit as accept_comparison_token (074), for the same "return
    // normally with rejected_reason instead of raising" reason: a raised
    // exception would roll back the rate-limit cooldown's timestamp
    // write right along with it.
    const { data, error } = await supabase.rpc('decline_comparison_token', { p_token: token }).single()

    if (error) {
      alert('Something went wrong — please try again.')
      setProcessing(false)
      return
    }

    const REJECTION_MESSAGES = {
      rate_limited: "You're trying that a little too fast — give it a second and try again.",
      not_found: 'This comparison link could not be found.',
      already_processed: 'This comparison link is no longer pending.',
      expired: 'This comparison link has expired.',
    }

    if (data?.rejected_reason && REJECTION_MESSAGES[data.rejected_reason]) {
      alert(REJECTION_MESSAGES[data.rejected_reason])
      setProcessing(false)
      return
    }

    setTokenRow({ ...tokenRow, status: 'declined' })
    setProcessing(false)
  }

  async function startNewComparison() {
    // As of migration 079, comparison_tokens has zero standing grants —
    // create_comparison_token() sets sender_id from auth.uid() server-side
    // (never a client parameter) and returns the same { token } shape a
    // direct insert().select('token') used to.
    const { data, error } = await supabase.rpc('create_comparison_token').single()

    if (error || !data) {
      alert('Something went wrong creating your link.')
      return
    }

    const url = `https://senseus.app/compare/${data.token}`
    const shareData = { title: 'senseUS', text: 'Compare voting histories with me on senseUS', url }

    if (navigator.share) {
      try {
        await navigator.share(shareData)
      } catch {
        // User cancelled the share sheet — not an error, do nothing
      }
    } else {
      try {
        await navigator.clipboard.writeText(url)
        alert('Link copied to clipboard!')
      } catch {
        prompt('Copy this link:', url)
      }
    }
  }

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', fontFamily: 'Merriweather, serif', color: '#6B7280' }}>
        <LoadingSpinner />
      </div>
    )
  }

  // AppShell's <main> reserves Header/BottomNav's real heights via
  // padding (2026-11-01), so '100%' here lands on exactly the space
  // between them -- no page-local calc() needed.
  return (
    <div style={{ minHeight: '100%', boxSizing: 'border-box', background: '#C7C7CC' }}>
      <div style={{ padding: '14px', boxSizing: 'border-box' }}>
        <div style={{ maxWidth: '480px', margin: '0 auto', padding: '1.5rem', fontFamily: 'Merriweather, serif', boxSizing: 'border-box', paddingBottom: '100px', background: '#FFFFFF', borderRadius: 'var(--senseus-card-radius)', boxShadow: 'var(--senseus-card-shadow)' }}>

          <button
            onClick={() => navigate('/profile')}
            style={{ fontSize: '13px', color: '#2D3DCA', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'Merriweather, serif', padding: 0, marginBottom: '1.25rem' }}
          >
            ← back
          </button>

          {notFound && (
            <div style={{ textAlign: 'center', padding: '2rem 0' }}>
              <p style={{ fontSize: '14px', color: '#6B7280' }}>
                This comparison link doesn't exist or has expired.
              </p>
            </div>
          )}

          {!notFound && tokenRow?.status === 'declined' && (
            <div style={{ textAlign: 'center', padding: '2rem 0' }}>
              <p style={{ fontSize: '14px', color: '#6B7280' }}>This comparison was declined.</p>
            </div>
          )}

          {!notFound && tokenRow?.status === 'pending' && tokenRow.sender_id === user?.id && (
            <div style={{ textAlign: 'center', padding: '2rem 0' }}>
              <p style={{ fontSize: '14px', color: '#1A1A1A', marginBottom: '0.5rem' }}>
                Waiting for your friend to accept.
              </p>
              <p style={{ fontSize: '12px', color: '#6B7280' }}>
                This link expires 48 hours after you created it.
              </p>
            </div>
          )}

          {!notFound && tokenRow?.status === 'pending' && tokenRow.sender_id !== user?.id && (
            <div style={{ textAlign: 'center', padding: '1.5rem 0' }}>
              <h1 style={{ fontSize: '18px', fontWeight: 700, color: '#1A1A1A', marginBottom: '0.75rem' }}>
                {getDisplayName(senderProfile)} wants to compare voting histories with you
              </h1>
              <p style={{ fontSize: '13px', color: '#6B7280', lineHeight: 1.6, marginBottom: '1.5rem' }}>
                You'll see how your answers line up on every question you've both voted on. Nothing is shared unless you accept.
              </p>
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  onClick={handleAccept}
                  disabled={processing}
                  style={{ flex: 1, padding: '10px', background: '#2D3DCA', color: 'white', border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 700, cursor: 'pointer', fontFamily: 'Merriweather, serif', opacity: processing ? 0.5 : 1 }}
                >
                  Accept
                </button>
                <button
                  onClick={handleDecline}
                  disabled={processing}
                  style={{ flex: 1, padding: '10px', background: '#F3F4F6', color: '#6B7280', border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 500, cursor: 'pointer', fontFamily: 'Merriweather, serif', opacity: processing ? 0.5 : 1 }}
                >
                  Decline
                </button>
              </div>
            </div>
          )}

          {!notFound && tokenRow?.status === 'accepted' && comparison && (
            <div>
              {/* Redesigned from a single "You vs Name" line into a
                  three-column scoreboard (You / vs / Them) at a bigger
                  size — the flanking 1fr columns keep "vs" centered on
                  the page regardless of how long either name is. "You"
                  now also shows your own display name underneath,
                  matching how the other side already shows theirs. */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: '10px', marginBottom: (comparison.myProfile?.bio || comparison.otherProfile?.bio) ? '1rem' : '1.25rem' }}>
                <div>
                  <div style={{ fontSize: '21px', fontWeight: 700, color: '#1A1A1A', textAlign: 'center', lineHeight: 1.2 }}>You</div>
                  <div style={{ fontSize: '12.5px', color: '#9CA3AF', textAlign: 'center', marginTop: '2px' }}>({getDisplayName(comparison.myProfile)})</div>
                </div>
                <div style={{ fontSize: '14px', fontWeight: 600, color: '#9CA3AF', textAlign: 'center', padding: '0 2px' }}>vs</div>
                <div style={{ fontSize: '21px', fontWeight: 700, color: '#1A1A1A', textAlign: 'center', lineHeight: 1.2 }}>
                  {getDisplayName(comparison.otherProfile)}
                </div>
              </div>

              {/* Settings has had a "one line about you" bio field for a
                  while with nowhere in the app that ever displayed it —
                  this is that place: right under each person's name in
                  the one screen that's specifically about the two of you,
                  side by side. Only rendered at all if at least one side
                  actually wrote one. Each side is now labeled "Tagline:"
                  with the person's chosen Settings icon between the
                  label and the text, rather than an unlabeled line of
                  italic text — get_public_profiles() already returns
                  avatar alongside bio, so no backend change was needed. */}
              {(comparison.myProfile?.bio || comparison.otherProfile?.bio) && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '1.25rem' }}>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#374151', marginBottom: '5px' }}>Tagline:</div>
                    <div style={{ fontSize: '22px', lineHeight: 1, marginBottom: '5px' }}>{comparison.myProfile?.avatar || ''}</div>
                    <div style={{ fontSize: '11px', color: '#6B7280', fontStyle: 'italic', lineHeight: 1.4 }}>
                      {comparison.myProfile?.bio || ''}
                    </div>
                  </div>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: '10.5px', fontWeight: 700, color: '#374151', marginBottom: '5px' }}>Tagline:</div>
                    <div style={{ fontSize: '22px', lineHeight: 1, marginBottom: '5px' }}>{comparison.otherProfile?.avatar || ''}</div>
                    <div style={{ fontSize: '11px', color: '#6B7280', fontStyle: 'italic', lineHeight: 1.4 }}>
                      {comparison.otherProfile?.bio || ''}
                    </div>
                  </div>
                </div>
              )}

              {comparison.shared.length === 0 ? (
                <p style={{ fontSize: '13px', color: '#6B7280', textAlign: 'center' }}>
                  You haven't both answered any of the same questions yet.
                </p>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'center', gap: '4px', marginBottom: '1.25rem', background: '#F3F4F6', padding: '3px', borderRadius: '8px', maxWidth: '220px', margin: '0 auto 1.25rem' }}>
                    {[
                      { key: 'closely', label: 'Match closely' },
                      { key: 'exactly', label: 'Match exactly' },
                    ].map(m => (
                      <button
                        key={m.key}
                        onClick={() => setMatchMode(m.key)}
                        style={{
                          // Blue-fill-on-selection, matching the segmented-
                          // toggle pattern used everywhere else (Explore's
                          // All/Unanswered toggle, Activity's tabs and
                          // comment-sort toggle) — this one had drifted to
                          // a separate floating-white-pill visual language
                          // for the same UI idea.
                          flex: 1, padding: '6px 10px', background: matchMode === m.key ? '#2D3DCA' : 'transparent',
                          color: matchMode === m.key ? 'white' : '#6B7280', border: 'none', borderRadius: '6px',
                          fontSize: '11px', fontWeight: matchMode === m.key ? 700 : 500, cursor: 'pointer',
                          fontFamily: 'Merriweather, serif',
                          transition: 'background 0.15s ease, color 0.15s ease',
                        }}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
                    <div style={{ fontSize: '40px', fontWeight: 700, color: '#2D3DCA', fontFamily: 'Merriweather, serif', lineHeight: 1 }}>
                      {agreementPct}%
                    </div>
                    <div style={{ fontSize: '12px', color: '#6B7280', marginTop: '4px' }}>
                      agreement on {comparison.shared.length} shared question{comparison.shared.length !== 1 ? 's' : ''}
                    </div>
                  </div>

                {(sharedBadges.length > 0 || onlyMyBadges.length > 0 || onlyTheirBadges.length > 0) && (
                <div style={{ marginBottom: '1.5rem' }}>
                  {sharedBadges.length > 0 && (
                    <div style={{ marginBottom: '0.75rem' }}>
                      <div style={{ fontSize: '12px', fontWeight: 700, color: '#1A1A1A', marginBottom: '0.5rem', textAlign: 'center' }}>
                        Badges you both have
                      </div>
                      <div style={{ display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
                        {sharedBadges.map(b => (
                          <span key={b} title={b} style={{ fontSize: '22px' }}>{BADGE_EMOJI[b] || '🏅'}</span>
                        ))}
                      </div>
                    </div>
                  )}
                  {(onlyMyBadges.length > 0 || onlyTheirBadges.length > 0) && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: 700, color: '#6B7280', marginBottom: '0.4rem', textAlign: 'center' }}>
                          Just you
                        </div>
                        <div style={{ display: 'flex', gap: '6px', justifyContent: 'center', flexWrap: 'wrap' }}>
                          {onlyMyBadges.length > 0
                            ? onlyMyBadges.map(b => (
                                <span key={b} title={b} style={{ fontSize: '18px' }}>{BADGE_EMOJI[b] || '🏅'}</span>
                              ))
                            : <span style={{ fontSize: '11px', color: '#6B7280' }}>—</span>}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: 700, color: '#6B7280', marginBottom: '0.4rem', textAlign: 'center' }}>
                          Just {getDisplayName(comparison.otherProfile)}
                        </div>
                        <div style={{ display: 'flex', gap: '6px', justifyContent: 'center', flexWrap: 'wrap' }}>
                          {onlyTheirBadges.length > 0
                            ? onlyTheirBadges.map(b => (
                                <span key={b} title={b} style={{ fontSize: '18px' }}>{BADGE_EMOJI[b] || '🏅'}</span>
                              ))
                            : <span style={{ fontSize: '11px', color: '#6B7280' }}>—</span>}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '1.5rem' }}>
                    {Object.entries(byDomain).map(([domain, stats]) => (
                      <div key={domain} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', padding: '6px 0', borderBottom: '0.5px solid #F3F4F6' }}>
                        <span style={{ color: '#1A1A1A', textTransform: 'capitalize' }}>{domain}</span>
                        <span style={{ color: '#6B7280' }}>{stats.agree}/{stats.total} agree</span>
                      </div>
                    ))}
                  </div>

                  {matchingShared.length > 0 && nonMatchingShared.length > 0 && (
                    <div style={{ fontSize: '11px', fontWeight: 700, color: '#4d621d', marginBottom: '8px' }}>
                      Where you agree ({matchingShared.length})
                    </div>
                  )}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: nonMatchingShared.length > 0 ? '1.25rem' : 0 }}>
                    {matchingShared.map(s => (
                      <SharedQuestionCard key={s.questionId} s={s} isAgree={true} />
                    ))}
                  </div>

                  {matchingShared.length > 0 && nonMatchingShared.length > 0 && (
                    <div style={{ fontSize: '11px', fontWeight: 700, color: '#6B7280', marginBottom: '8px' }}>
                      Where you differ ({nonMatchingShared.length})
                    </div>
                  )}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {nonMatchingShared.map(s => (
                      <SharedQuestionCard key={s.questionId} s={s} isAgree={false} />
                    ))}
                  </div>
                </>
              )}

              <button
                onClick={startNewComparison}
                style={{ width: '100%', marginTop: '1.5rem', padding: '10px', background: '#F3F4F6', color: '#2D3DCA', border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 500, cursor: 'pointer', fontFamily: 'Merriweather, serif' }}
              >
                Compare with someone else
              </button>
            </div>
          )}

        </div>
      </div>
    </div>
  )
}
