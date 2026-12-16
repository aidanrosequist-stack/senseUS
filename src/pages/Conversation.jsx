import { useState, useEffect, useMemo } from 'react'
import { usePageTitle } from '../hooks/usePageTitle'
import { useParams, useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { getVoterKey } from '../lib/voterKey'
import { useAuth } from '../hooks/useAuth'
import { IconWaveSine, IconCornerDownRight, IconNews, IconThumbUp, IconThumbDown, IconGift } from '@tabler/icons-react'
import { checkComment } from '../lib/moderation'
import LoadingSpinner from '../components/ui/LoadingSpinner'
import PinButton from '../components/ui/PinButton'
import AwardIcon, { AwardPills } from '../components/ui/AwardIcons'
import AwardPicker from '../components/ui/AwardPicker'
import { AWARD_BY_ID } from '../lib/awardInfo'

const VOTE_COLORS = {
  yes: '#6d8a1c', ly: '#d9c01a', ln: '#c2731f', no: '#c21f1f'
}

const VOTE_LABELS = {
  yes: 'yes', ly: 'leaning yes', ln: 'leaning no', no: 'no'
}

// Darker text for the "voted" badge next to a commenter's name, to match
// the white-background/darker-border badge style now used everywhere else
// a vote choice gets a pill (Explore's VOTE_BADGE_TEXT, Activity's
// VOTE_PILL_STYLES colors) instead of the old flat tinted-background pill.
// yes/ly/ln/no reuse those exact hex values.
const VOTE_BADGE_TEXT = {
  yes: '#4d621d', ly: '#7a6b0e', ln: '#7a4513', no: '#7a1313',
}

// Updated 2026-09-03 (second pass), same tier-2 palette shared with
// Explore.jsx, VoteCard.jsx, and Activity.jsx's VOTE_WASH — see
// Explore.jsx's comment for why. These match the vote buttons' own
// backfill colors, so this is one fewer color variant in the app. Used
// here as a highlight behind dark (#1A1A1A) comment text, which has
// plenty of contrast against this light wash — pure hex swap, no
// text-color/shadow change needed on this file's side.
const VOTE_WASH = {
  yes: '#eef3e0',
  ly: '#faf6d0',
  ln: '#f9ead8',
  no: '#f9d8d8',
}

// Comments are color-coded by how the commenter voted rather than a
// random per-user hue — a comment's avatar always reflects yes/leaning
// yes/leaning no/no, same palette as everywhere else on senseUS.
const NEUTRAL_AVATAR_COLOR = '#6B7280' // fallback for a comment with no vote on record

const MAX_REPLY_DEPTH = 2 // comment (0) -> reply (1) -> reply (2), then no further replying

function timeAgo(dateString) {
  const now = new Date()
  const date = new Date(dateString)
  const diff = Math.floor((now - date) / 1000)
  if (diff < 60) return 'just now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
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

function getVoteColor(comment) {
  const choice = comment.votes?.[0]?.choice
  return VOTE_COLORS[choice] || NEUTRAL_AVATAR_COLOR
}

// Matches the segmented bar in ResultsCard.jsx — same colors, same
// yes/no percentage math (leaning votes fold into their nearest side).
function VoteBreakdownBar({ tally }) {
  const total = tally.yes + tally.ly + tally.ln + tally.no
  const pctYes = total > 0 ? Math.round(((tally.yes + tally.ly) / total) * 100) : 0
  const pctNo = 100 - pctYes

  const segments = [
    { key: 'yes', value: tally.yes },
    { key: 'ly', value: tally.ly },
    { key: 'ln', value: tally.ln },
    { key: 'no', value: tally.no },
  ]

  return (
    <div style={{ marginBottom: '1.25rem' }}>
      <div
        style={{
          width: '100%',
          height: '8px',
          borderRadius: '4px',
          overflow: 'hidden',
          display: 'flex',
          background: '#F1F1F1',
        }}
      >
        {segments.map((seg) => (
          <div
            key={seg.key}
            style={{
              width: total > 0 ? `${(seg.value / total) * 100}%` : '25%',
              background: VOTE_COLORS[seg.key],
              flexShrink: 0,
            }}
          />
        ))}
      </div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: '12px',
          marginTop: '4px',
        }}
      >
        <span style={{ color: '#4d6214' }}>{pctYes}% yes</span>
        <span style={{ color: '#8a1616' }}>{pctNo}% no</span>
      </div>
      <div style={{ fontSize: '11px', color: '#6B7280', marginTop: '6px' }}>
        {total.toLocaleString()} verified humans answered
      </div>
    </div>
  )
}

// A genuine, stable, top-level component — NOT defined inside Conversation().
// Everything it needs comes through props. This is the actual fix for the
// "keyboard disappears after every letter" bug: when CommentCard used to be
// defined inside Conversation's own function body, every keystroke updated
// Conversation's state, which re-ran Conversation's whole function, which
// redefined CommentCard as a brand-new function on every render. React saw
// that as a completely different component and threw away + rebuilt every
// comment card (including whatever you were typing into) on every character.
// A component defined at module scope never has that identity problem.
function CommentCard({
  comment,
  depth = 0,
  featured = false,
  pinned = false,
  childrenByParent,
  user,
  canParticipate,
  userResonances,
  pinnedCommentIds,
  toggleCommentPin,
  replyingTo,
  setReplyingTo,
  replyText,
  setReplyText,
  editingId,
  setEditingId,
  editText,
  setEditText,
  submitting,
  toggleResonate,
  shareComment,
  flagComment,
  deleteComment,
  updateComment,
  submitComment,
  openAwardPicker,
  openAwardDetails,
}) {
  const displayName = getDisplayName(comment.profiles)
  const voteChoice = comment.votes?.[0]?.choice
  const hasResonated = userResonances.has(comment.id)
  // "isPinnedByMe" to avoid colliding with the existing `pinned` prop
  // above, which means something unrelated (this card is the current
  // user's own top-level comment, always shown pinned to the top of the
  // thread) — this is the NEW private bookmark feature (migration 077),
  // named "Pin" in the UI but kept distinct in code from that older,
  // unrelated "pinned to top" concept.
  const isPinnedByMe = pinnedCommentIds.has(comment.id)
  // Previously `comments.filter(c => c.parent_id === comment.id)` — a full
  // scan of every comment on the question, run again for every card,
  // including recursively for every reply of every reply (O(n) per card ×
  // n cards = O(n²) per render). childrenByParent is built once by the
  // parent Conversation component via useMemo, so this is now an O(1)
  // map lookup per card.
  const replies = childrenByParent.get(comment.id) || []
  // Collapsing replies — local to this card, not lifted to Conversation's
  // own state, since it's purely a per-comment display toggle with no
  // effect on data. Defaults open so nothing looks hidden on first load.
  const [repliesVisible, setRepliesVisible] = useState(true)
  const avatarColor = getVoteColor(comment)
  // As of migration 061, another user's raw id is never sent to the
  // client at all — get_conversation_comments() computes this
  // server-side via auth.uid() instead of the client comparing ids.
  const isOwn = !!comment.is_own
  const isEditing = editingId === comment.id
  // Matches the 2-edit cap snapshot_comment_edit_history() enforces
  // server-side (migration 072) — this just surfaces it before someone
  // writes an edit only to have it rejected.
  const canEdit = (comment.edit_count || 0) < 2

  // Shared props every recursive reply needs — same list every time,
  // just the comment/depth changing per call.
  const sharedProps = {
    childrenByParent, user, canParticipate, userResonances,
    pinnedCommentIds, toggleCommentPin,
    replyingTo, setReplyingTo, replyText, setReplyText,
    editingId, setEditingId, editText, setEditText, submitting,
    toggleResonate, shareComment, flagComment, deleteComment, updateComment, submitComment,
    openAwardPicker, openAwardDetails,
  }

  return (
    <div style={{ marginLeft: depth > 0 ? `${depth * 1.25}rem` : 0, marginBottom: '12px' }}>
      <div
        style={{
          background: '#FFFFFF',
          border: (featured || pinned) ? `1.5px solid ${avatarColor}` : '0.5px solid #E5E7EB',
          borderRadius: '10px',
          padding: '12px 14px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: avatarColor, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <span style={{ fontSize: '10px', color: 'white', fontWeight: 700 }}>
                {displayName.charAt(0)}
              </span>
            </div>
            <span style={{ fontSize: '12px', fontWeight: 700, color: '#1A1A1A' }}>{displayName}</span>
            {voteChoice && (
              <span style={{ fontSize: '10px', padding: '2px 8px', borderRadius: '20px', background: '#FFFFFF', border: `1.5px solid ${VOTE_COLORS[voteChoice]}`, color: VOTE_BADGE_TEXT[voteChoice], fontWeight: 700 }}>
                {VOTE_LABELS[voteChoice]}
              </span>
            )}
            {featured && (
              <span style={{ fontSize: '10px', padding: '2px 8px', borderRadius: '20px', background: '#F3F4F6', color: '#6B7280', fontWeight: 500 }}>
                Top {voteChoice === 'yes' || voteChoice === 'ly' ? 'yes' : 'no'} comment
              </span>
            )}
            {pinned && (
              <span style={{ fontSize: '10px', padding: '2px 8px', borderRadius: '20px', background: '#F3F4F6', color: '#6B7280', fontWeight: 500 }}>
                Your comment
              </span>
            )}
            {comment.edited_at && !comment.is_removed && (
              <span style={{ fontSize: '10px', color: '#6B7280', fontStyle: 'italic' }}>
                --edited--
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
            <PinButton pinned={isPinnedByMe} onToggle={() => toggleCommentPin(comment.id)} size={13} />
            <span style={{ fontSize: '10px', color: '#6B7280' }}>{timeAgo(comment.created_at)}</span>
          </div>
        </div>

        {comment.is_removed ? (
          <p style={{ fontSize: '14px', color: '#6B7280', fontStyle: 'italic', lineHeight: 1.6, margin: '0 0 10px' }}>
            [deleted by user]
          </p>
        ) : isEditing ? (
          <div style={{ marginBottom: '10px' }}>
            <textarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              style={{ width: '100%', border: '1px solid #D1D5DB', borderRadius: '8px', padding: '8px', fontSize: '14px', fontFamily: 'Merriweather, serif', boxSizing: 'border-box', resize: 'none' }}
            />
            {/* The textarea is pre-filled with the existing comment (not
                blank), so a <textarea placeholder="..."> here would never
                actually be visible — placeholders only render on an empty
                field. This caption is the persistent alternative: it stays
                on screen for the whole editing session (not just until the
                first keystroke) and explains what's about to happen to
                comment.original_body / the struck-through rendering below,
                per snapshot_comment_edit_history() (migration 072), once
                they hit Save. */}
            <p style={{ fontSize: '11px', color: '#6B7280', fontStyle: 'italic', margin: '6px 0 0' }}>
              Your original comment will stay visible above, struck through, once you save this edit.
            </p>
            <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
              <button
                onClick={() => updateComment(comment.id)}
                disabled={!editText.trim()}
                style={{ padding: '6px 14px', background: '#2D3DCA', color: 'white', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer', fontFamily: 'Merriweather, serif', opacity: !editText.trim() ? 0.5 : 1 }}
              >
                Save
              </button>
              <button
                onClick={() => { setEditingId(null); setEditText('') }}
                style={{ padding: '6px 14px', background: '#F3F4F6', color: '#6B7280', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer', fontFamily: 'Merriweather, serif' }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          // A comment that's been edited at least once (original_body set
          // by snapshot_comment_edit_history(), migration 072) shows the
          // ORIGINAL text struck through — colored in whatever vote stance
          // it was posted under — with the current text below it, colored
          // in whatever the vote stance is as of the most recent edit.
          // Never touched for an unedited comment, which just renders its
          // one body exactly as before.
          //
          // As of migration 076, a SECOND edit also gets its own
          // struck-through block: previous_body/previous_vote_choice
          // capture whatever the comment said (and what vote it was under)
          // right before the MOST RECENT edit, updated on every genuine
          // edit rather than just the first. After only one edit,
          // previous_body is identical to original_body, so
          // hasDistinctPreviousVersion is false and only one block shows —
          // nothing changes visually from a single-edit comment. Only once
          // a second edit has happened do the two diverge and both render.
          <div style={{ margin: '0 0 10px' }}>
            {comment.original_body && (
              <>
                {/* A short struck-through line with only 4px below it read
                    as a caption on the current text rather than a distinct
                    block of its own — easy to skim past. This label plus
                    the wider gap below make it unmistakably a separate,
                    earlier version of the comment. */}
                <p style={{ fontSize: '10px', color: '#6B7280', fontStyle: 'italic', margin: '0 0 2px' }}>
                  Originally posted:
                </p>
                <p
                  style={{
                    fontSize: '13px',
                    color: '#6B7280',
                    lineHeight: 1.6,
                    margin: '0 0 8px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    background: VOTE_WASH[comment.original_vote_choice] || '#F9FAFB',
                    textDecoration: 'line-through',
                    textDecorationColor: '#9CA3AF',
                  }}
                >
                  {comment.original_body}
                </p>
              </>
            )}
            {comment.previous_body && comment.previous_body !== comment.original_body && (
              <>
                <p style={{ fontSize: '10px', color: '#6B7280', fontStyle: 'italic', margin: '0 0 2px' }}>
                  Then edited to:
                </p>
                <p
                  style={{
                    fontSize: '13px',
                    color: '#6B7280',
                    lineHeight: 1.6,
                    margin: '0 0 8px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    background: VOTE_WASH[comment.previous_vote_choice] || '#F9FAFB',
                    textDecoration: 'line-through',
                    textDecorationColor: '#9CA3AF',
                  }}
                >
                  {comment.previous_body}
                </p>
              </>
            )}
            <p
              style={{
                fontSize: '14px',
                color: '#1A1A1A',
                lineHeight: 1.6,
                margin: 0,
                padding: '8px 10px',
                borderRadius: '6px',
                background: VOTE_WASH[voteChoice] || '#F9FAFB',
              }}
            >
              {comment.body}
            </p>
          </div>
        )}

        {!comment.is_removed && (
          <AwardPills counts={comment.award_counts} onClick={() => openAwardDetails(comment.id)} />
        )}

        {!comment.is_removed && !isEditing && (
          // One flat row, one consistent 12px/Merriweather text size for
          // every label in it (was a mix of 11px/12px/button-default
          // before, which is what read as "Share and Reply look
          // different") — Aidan's ask, in this order: resonate, flag,
          // share, reply, then edit/delete for your own comment last.
          // The old marginLeft:'auto' sub-grouping that pushed Share/Flag
          // to the right of the row is gone too. justifyContent:
          // 'space-between' (instead of a fixed gap) is what actually
          // spreads the items evenly across the card's full width rather
          // than leaving them clumped on the left — `gap` here is now
          // just a minimum floor so items don't touch if the row ever
          // wraps onto a second line on a narrow screen.
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
            <button
              onClick={() => !isOwn && toggleResonate(comment.id)}
              disabled={!canParticipate || isOwn}
              // The wave-sine icon isn't a self-explanatory affordance the
              // way a heart or thumbs-up would be, and senseUS is used
              // mostly on phones -- a hover-only tooltip would never reach
              // most people tapping around on a touchscreen. So this gets
              // BOTH a permanent visible "Resonate" label (same pattern
              // the Share button already uses: icon + text, not icon
              // alone) for every user, plus title/aria-label for desktop
              // hover and screen readers -- matching Share's and Flag's
              // existing title attributes below.
              title={hasResonated ? "Un-resonate with this comment" : "Resonate with this comment — let others know it reflects your own view"}
              aria-label={hasResonated ? "Un-resonate with this comment" : "Resonate with this comment"}
              aria-pressed={hasResonated}
              style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: (canParticipate && !isOwn) ? 'pointer' : 'default', color: hasResonated ? '#2D3DCA' : '#6B7280', opacity: (canParticipate && !isOwn) ? 1 : 0.5 }}
            >
              <IconWaveSine size={14} />
              <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Resonate</span>
              <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif', fontWeight: hasResonated ? 700 : 400 }}>{comment.resonance_count}</span>
            </button>

            {canParticipate && !isOwn && (
              <button
                onClick={() => flagComment(comment.id)}
                style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: 'pointer', color: '#6B7280' }}
                title="Flag this comment"
              >
                <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>⚑</span>
                <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Flag</span>
              </button>
            )}

            {canParticipate && !isOwn && (
              <button
                onClick={() => openAwardPicker(comment.id)}
                style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: 'pointer', color: '#6B7280' }}
                title="Give this comment an award"
              >
                <IconGift size={14} />
                <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Award</span>
              </button>
            )}

            <button
              onClick={() => shareComment(comment.id)}
              style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: 'pointer', color: '#6B7280' }}
              title="Share this comment"
            >
              <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>⤴</span>
              <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Share</span>
            </button>

            {depth < MAX_REPLY_DEPTH && canParticipate && !isOwn && (
              <button
                onClick={() => setReplyingTo(replyingTo === comment.id ? null : comment.id)}
                style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: 'pointer', color: '#6B7280', fontSize: '12px', fontFamily: 'Merriweather, serif' }}
              >
                <IconCornerDownRight size={14} />
                {replies.length > 0 ? `${replies.length} ${replies.length === 1 ? 'Reply' : 'Replies'}` : 'Reply'}
              </button>
            )}

            {isOwn && (
              <>
                {/* Capped at 2 edits (snapshot_comment_edit_history(),
                    migration 072) — disabled here once used up so this is
                    the first thing that tells someone, not a failed save
                    after they've already written the edit. */}
                <button
                  onClick={() => {
                    if (!canEdit) return
                    setEditingId(comment.id)
                    setEditText(comment.body)
                  }}
                  disabled={!canEdit}
                  style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: canEdit ? 'pointer' : 'default', color: '#6B7280', opacity: canEdit ? 1 : 0.4 }}
                  title={canEdit ? 'Edit this comment' : "You've already edited this comment twice"}
                >
                  <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Edit</span>
                </button>
                <button
                  onClick={() => deleteComment(comment.id)}
                  style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none', cursor: 'pointer', color: '#6B7280' }}
                  title="Delete this comment"
                >
                  <span style={{ fontSize: '12px', fontFamily: 'Merriweather, serif' }}>Delete</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {replyingTo === comment.id && (
        <div style={{ marginTop: '6px', marginLeft: '1.5rem' }}>
          <textarea
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder="Write a reply..."
            rows={2}
            style={{ width: '100%', border: '1px solid #D1D5DB', borderRadius: '8px', padding: '8px', fontSize: '13px', fontFamily: 'Merriweather, serif', boxSizing: 'border-box', resize: 'none' }}
          />
          <div style={{ fontSize: '11px', color: '#6B7280', marginTop: '4px', lineHeight: 1.5 }}>
            Your vote on this question is shown with your reply.
          </div>
          <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
            <button
              onClick={() => submitComment(replyText, comment.id)}
              disabled={submitting || !replyText.trim()}
              style={{ padding: '6px 14px', background: '#2D3DCA', color: 'white', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer', fontFamily: 'Merriweather, serif', opacity: submitting || !replyText.trim() ? 0.5 : 1 }}
            >
              Reply
            </button>
            <button
              onClick={() => { setReplyingTo(null); setReplyText('') }}
              style={{ padding: '6px 14px', background: '#F3F4F6', color: '#6B7280', border: 'none', borderRadius: '6px', fontSize: '12px', cursor: 'pointer', fontFamily: 'Merriweather, serif' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {replies.length > 0 && (
        <button
          onClick={() => setRepliesVisible(v => !v)}
          style={{
            display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: 'none',
            cursor: 'pointer', color: '#6B7280', fontSize: '11px', fontFamily: 'Merriweather, serif',
            marginTop: '6px', marginBottom: repliesVisible ? '2px' : 0, padding: '2px 0',
          }}
        >
          <span style={{ display: 'inline-block', transition: 'transform 0.15s ease', transform: repliesVisible ? 'rotate(90deg)' : 'none' }}>
            ▸
          </span>
          {repliesVisible
            ? `Hide ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}`
            : `Show ${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}`}
        </button>
      )}

      {repliesVisible && replies.length > 0 && replies.map(reply => (
        <CommentCard key={reply.id} comment={reply} depth={depth + 1} {...sharedProps} />
      ))}
    </div>
  )
}

// "Who gave this" expand for a comment's Comment Awards — same
// bottom-sheet shape as CardActionSheet/AwardPicker, listing every award
// the comment has received with its giver's display name (resolved via
// get_comment_award_details(), never a raw user_id) and when it was
// given. rows is undefined while the initial fetch is still in flight
// (see openAwardDetails in Conversation below).
function AwardDetailSheet({ rows, onClose }) {
  return (
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'flex-end' }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Awards given"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%', maxWidth: '480px', margin: '0 auto', maxHeight: '70vh', overflowY: 'auto',
          background: '#FFFFFF', borderRadius: '16px 16px 0 0', padding: '1.5rem', paddingBottom: '2rem',
          fontFamily: 'Merriweather, serif', boxSizing: 'border-box',
        }}
      >
        <div style={{ fontSize: '16px', fontWeight: 700, color: '#1A1A1A', marginBottom: '12px' }}>Awards given</div>

        {!rows ? (
          <div style={{ fontSize: '13px', color: '#6B7280' }}>Loading...</div>
        ) : rows.length === 0 ? (
          <div style={{ fontSize: '13px', color: '#6B7280' }}>No awards yet.</div>
        ) : (
          rows.map((row, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 0', borderTop: i > 0 ? '0.5px solid #E5E7EB' : 'none' }}>
              <AwardIcon id={row.award_type} size={30} />
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: '13px', color: '#1A1A1A', fontWeight: 600 }}>
                  {AWARD_BY_ID[row.award_type]?.label || row.award_type}
                </div>
                <div style={{ fontSize: '11px', color: '#6B7280' }}>
                  by {getDisplayName(row)}{row.is_own ? ' (you)' : ''} · {timeAgo(row.given_at)}
                </div>
              </div>
            </div>
          ))
        )}

        <button
          onClick={onClose}
          style={{
            width: '100%', textAlign: 'center', padding: '14px 0', marginTop: '12px',
            background: '#F3F4F6', border: 'none', borderRadius: '8px', fontSize: '14px',
            fontWeight: 500, color: '#6B7280', cursor: 'pointer', fontFamily: 'Merriweather, serif',
          }}
        >
          Close
        </button>
      </div>
    </div>
  )
}

export default function Conversation() {
  usePageTitle('Conversation')
  const { questionId } = useParams()
  const navigate = useNavigate()
  const { user } = useAuth()

  const [question, setQuestion] = useState(null)
  const [comments, setComments] = useState([])
  const [userVote, setUserVote] = useState(null)
  const [tally, setTally] = useState({ yes: 0, ly: 0, ln: 0, no: 0 })
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('top')
  const [newComment, setNewComment] = useState('')
  const [replyingTo, setReplyingTo] = useState(null)
  const [replyText, setReplyText] = useState('')
  const [editingId, setEditingId] = useState(null)
  const [editText, setEditText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [userResonances, setUserResonances] = useState(new Set())
  const [pinnedCommentIds, setPinnedCommentIds] = useState(new Set())

  // Comment Awards (migration 105) -- remainingAwardPoints is the user's
  // shared monthly balance, fetched once below via
  // get_remaining_award_points(). myGivenAwards maps commentId -> Set of
  // award_type this user has already given THAT comment, fetched lazily
  // (per comment, on demand) rather than up front for every comment in
  // the thread -- most comments never get their picker opened, so most
  // threads never need this at all. awardPickerFor/awardDetailsFor are
  // the commentId currently showing the "give an award" sheet / the
  // "who gave this" expand, respectively (mutually exclusive, but kept
  // as two separate pieces of state rather than one shared "which sheet"
  // enum since they render completely different content). awardDetails
  // caches get_comment_award_details() results per commentId so
  // reopening an already-fetched expand doesn't re-fetch.
  const [remainingAwardPoints, setRemainingAwardPoints] = useState(null)
  const [myGivenAwards, setMyGivenAwards] = useState(new Map())
  const [awardPickerFor, setAwardPickerFor] = useState(null)
  const [awardDetailsFor, setAwardDetailsFor] = useState(null)
  const [awardDetails, setAwardDetails] = useState({})

  const canParticipate = !!userVote

  useEffect(() => {
    async function fetchData() {
      try {
        // None of these five queries depend on each other's results, so
        // fetch them all together instead of one round trip at a time.
        const voterKey = user ? await getVoterKey() : null
        const [
          { data: q },
          { data: vote },
          { data: tallyRow },
          { data: commentsData },
          { data: resonances },
          { data: pins },
          { data: remainingPoints },
        ] = await Promise.all([
          supabase
            .from('questions')
            .select('id, text, category, question_number')
            .eq('id', questionId)
            .single(),
          user
            ? supabase
                .from('votes')
                .select('choice')
                .eq('question_id', questionId)
                .eq('voter_key', voterKey)
                .single()
            : Promise.resolve({ data: null }),
          // Current vote tally for this question, for the breakdown bar.
          // Only yes/ly/ln/no are counted — matches ResultsCard's math
          // ('dec' was a reserved-but-dead choice value, removed outright
          // in migration 099; confirmed zero rows ever used it).
          supabase
            .rpc('get_vote_tally', { p_question_id: questionId })
            .single(),
          // Comments — as of migration 061, a single SECURITY DEFINER RPC
          // joins comments + profiles + votes server-side and returns a
          // server-computed is_own boolean plus pre-joined display-name /
          // vote-choice fields, so another commenter's raw user_id is
          // never sent to the client at all (see that migration's own
          // comment for the vote-history-reconstruction finding this
          // closes). The 500-row cap and resonance_count ordering live
          // inside the function itself now, not at the call site — this
          // was previously unbounded, and paired with the recursive
          // CommentCard tree rendering every comment with no windowing, a
          // heavily-discussed question could mean thousands of DOM nodes
          // and array entries per page view. A true "top N threads, load
          // more" pagination UI would handle this more gracefully at very
          // high comment counts, but that's a UX change beyond this pass —
          // this at least puts a ceiling on the unbounded growth.
          supabase
            .rpc('get_conversation_comments', { p_question_id: questionId }),
          user
            ? supabase
                .from('comment_resonances')
                .select('comment_id')
                .eq('user_id', user.id)
            : Promise.resolve({ data: null }),
          // Which comments the user has pinned (migration 077) — direct
          // select through pinned_comments, RLS-scoped to their own rows,
          // same shape as the resonances query just above.
          user
            ? supabase
                .from('pinned_comments')
                .select('comment_id')
                .eq('user_id', user.id)
            : Promise.resolve({ data: null }),
          // Comment Awards monthly balance (migration 105) -- read-only,
          // computes what the balance would be after a lazy refill
          // without writing it (the real refill only happens inside
          // give_comment_award()), so this is never wrong across a month
          // boundary even on a page that's been open a while.
          user
            ? supabase.rpc('get_remaining_award_points')
            : Promise.resolve({ data: null }),
        ])

        setQuestion(q)
        setUserVote(vote?.choice || null)

        if (tallyRow) {
          setTally({ yes: tallyRow.yes, ly: tallyRow.ly, ln: tallyRow.ln, no: tallyRow.no })
        }

        // get_conversation_comments() already returns display name and
        // vote-choice fields joined in — just reshape its flat row into
        // the { profiles, votes } shape the rest of this file (and
        // CommentCard) already expects, so nothing downstream needs to
        // know the fetch itself changed shape.
        //
        // As of migration 072, vote_choice is a frozen snapshot
        // (vote_choice_at_comment) rather than a live join against
        // votes — it no longer silently changes if the commenter later
        // changes their vote. original_body/original_vote_choice/
        // edit_count carry the edit-history CommentCard now renders as
        // a struck-through "original" above the current text. As of
        // migration 076, previous_body/previous_vote_choice carry a
        // SECOND struck-through block for whatever the comment said right
        // before its most recent edit (only rendered when it differs from
        // original_body — i.e. once a comment's been edited twice).
        const commentsWithVotes = (commentsData || []).map(c => ({
          id: c.id,
          body: c.body,
          resonance_count: c.resonance_count,
          created_at: c.created_at,
          parent_id: c.parent_id,
          edited_at: c.edited_at,
          is_removed: c.is_removed,
          is_own: c.is_own,
          original_body: c.original_body,
          original_vote_choice: c.original_vote_choice,
          previous_body: c.previous_body,
          previous_vote_choice: c.previous_vote_choice,
          edit_count: c.edit_count,
          award_counts: c.award_counts,
          profiles: {
            first_name: c.first_name,
            last_initial: c.last_initial,
            display_preference: c.display_preference,
            anon_name: c.anon_name,
          },
          votes: [{ choice: c.vote_choice }],
        }))

        setComments(commentsWithVotes)

        if (user) {
          setUserResonances(new Set((resonances || []).map(r => r.comment_id)))
          setPinnedCommentIds(new Set((pins || []).map(p => p.comment_id)))
          setRemainingAwardPoints(remainingPoints ?? 5)
        }
      } catch (err) {
        console.error(err)
      } finally {
        setLoading(false)
      }
    }

    fetchData()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: user?.id, not the user object, is the real dependency (see ProtectedRoute.jsx for the same pattern). AuthContext hands out a new user object reference on every onAuthStateChange firing, including Supabase's routine hourly token refresh.
  }, [questionId, user?.id])

  async function submitComment(body, parentId = null) {
    if (!body.trim() || !user) return

    const check = checkComment(body)
    if (!check.allowed) {
      alert(check.reason)
      return
    }

    setSubmitting(true)
    const { data, error } = await supabase
      .from('comments')
      .insert({
        question_id: questionId,
        user_id: user.id,
        body: body.trim(),
        parent_id: parentId,
        is_flagged: check.flagged || false,
      })
      .select(`
        id, body, resonance_count, created_at, parent_id, user_id, edited_at, is_removed,
        profiles (first_name, last_initial, display_preference, anon_name)
      `)
      .single()

    if (error) {
      if (error.code === '23505') {
        // Two distinct unique constraints can produce a 23505 here, and
        // which one fired is fully determined by whether this was a
        // top-level comment or a reply — one_top_level_comment_per_user
        // only applies when parent_id is null, one_reply_per_user_per_parent
        // (migration 060) only applies when it isn't, so they can never
        // both be the cause of the same insert.
        alert(parentId
          ? 'You\'ve already replied to this comment. If you have more to add, reply to your own reply instead, or edit your existing one.'
          : 'You\'ve already shared your top-level comment on this question. You can edit it instead.'
        )
      } else {
        alert('Something went wrong posting your comment.')
      }
      setSubmitting(false)
      return
    }

    if (data) {
      // Always true — this is the comment you yourself just posted. A
      // brand-new comment has no edit history yet — original_body/
      // original_vote_choice/edit_count match exactly what the new
      // snapshot_comment_edit_history() trigger (migration 072) sets on
      // INSERT, so local state stays shaped the same as a fetched row.
      const newCommentWithVote = {
        ...data, is_own: true, votes: [{ choice: userVote }],
        original_body: null, original_vote_choice: null,
        previous_body: null, previous_vote_choice: null, edit_count: 0,
      }
      setComments(prev => parentId
        ? [...prev, newCommentWithVote]
        : [newCommentWithVote, ...prev]
      )
      if (parentId) {
        setReplyingTo(null)
        setReplyText('')
      } else {
        setNewComment('')
      }
    }
    setSubmitting(false)
  }

  async function updateComment(commentId) {
    if (!editText.trim() || !user) return

    const check = checkComment(editText)
    if (!check.allowed) {
      alert(check.reason)
      return
    }

    // Hitting Save without actually changing the text is a no-op as far
    // as snapshot_comment_edit_history() (migration 072) is concerned --
    // it leaves original_body/edit_count/vote_choice_at_comment alone --
    // but this client was still unconditionally sending a fresh
    // edited_at on every save, which put a misleading "--edited--" tag
    // (and the now-updated "Originally posted:" block, if this had
    // already been edited before) on a comment nothing was actually
    // changed on. Treat it like Cancel instead of sending that no-op
    // UPDATE at all.
    const current = comments.find(c => c.id === commentId)
    if (current && editText.trim() === current.body) {
      setEditingId(null)
      setEditText('')
      return
    }

    // original_body/original_vote_choice/previous_body/previous_vote_choice/
    // edit_count/vote_choice_at_comment are all computed server-side by
    // snapshot_comment_edit_history() (migrations 072 + 076) — freezing
    // the pre-edit text+vote stance permanently on the FIRST edit only,
    // freezing previous_body/previous_vote_choice to whatever was just
    // superseded on EVERY genuine edit, re-snapshotting the current vote
    // stance on every edit, and enforcing the 2-edit cap — so this reads
    // them back from the update itself rather than guessing them
    // client-side.
    const { data, error } = await supabase
      .from('comments')
      .update({
        body: editText.trim(),
        edited_at: new Date().toISOString(),
        is_flagged: check.flagged || false,
      })
      .eq('id', commentId)
      .eq('user_id', user.id)
      .select('body, edited_at, original_body, original_vote_choice, previous_body, previous_vote_choice, edit_count, vote_choice_at_comment')
      .single()

    if (error) {
      // The trigger raises a plain, user-readable message once
      // edit_count is already at the cap — the Edit button is already
      // hidden/disabled at that point (see CommentCard), so this is a
      // backstop, not the primary way someone finds out about the cap.
      alert(error.message?.includes('already been edited twice')
        ? error.message
        : 'Something went wrong saving your edit.'
      )
      return
    }

    setComments(prev => prev.map(c => c.id === commentId
      ? {
          ...c,
          body: data.body,
          edited_at: data.edited_at,
          original_body: data.original_body,
          original_vote_choice: data.original_vote_choice,
          previous_body: data.previous_body,
          previous_vote_choice: data.previous_vote_choice,
          edit_count: data.edit_count,
          votes: [{ choice: data.vote_choice_at_comment }],
        }
      : c
    ))
    setEditingId(null)
    setEditText('')
  }

  async function toggleResonate(commentId) {
    if (!user) return
    const hasResonated = userResonances.has(commentId)

    if (hasResonated) {
      // .select('id') after delete() is the only way to find out whether a
      // row actually got removed -- a DELETE that matches zero rows is NOT
      // an error in Postgres/PostgREST, it's a normal success with nothing
      // to show for it. That distinction matters here: two overlapping
      // un-resonate requests for the same comment (a fast double-click/
      // double-tap before the first one's state update lands, both still
      // reading the same hasResonated=true from this closure) used to both
      // sail through this old `if (error)` check with no error either way
      // and both optimistically decrement resonance_count -- even though
      // only the FIRST one actually deleted anything server-side (the
      // second matched zero rows). The real database trigger only ever
      // fires once for the one real deletion, but the client's local count
      // dropped twice, landing one lower than the server -- this is what
      // produced Aidan's count going to -1. Now: only decrement if `data`
      // actually contains the deleted row.
      const { data, error } = await supabase.from('comment_resonances').delete()
        .eq('comment_id', commentId).eq('user_id', user.id)
        .select('id')
      if (error) {
        alert('Something went wrong — please try again.')
        return
      }
      setUserResonances(prev => { const s = new Set(prev); s.delete(commentId); return s })
      if (data && data.length > 0) {
        // Math.max(0, ...) is a client-side mirror of the same defensive
        // floor migration 088's DB trigger already applies server-side --
        // belt and suspenders, so a stray edge case here can never again
        // show a negative count even if this exact race is somehow not
        // fully closed by the data.length check above.
        setComments(prev => prev.map(c => c.id === commentId ? { ...c, resonance_count: Math.max(0, c.resonance_count - 1) } : c))
      }
    } else {
      // No equivalent gap on the insert side: a genuine double-insert
      // always fails on comment_resonances' real UNIQUE (comment_id,
      // user_id) constraint with a real error (caught below), so a second
      // overlapping insert never reaches the optimistic increment at all.
      const { error } = await supabase.from('comment_resonances').insert({ comment_id: commentId, user_id: user.id })
      if (error) {
        alert('Something went wrong — please try again.')
        return
      }
      setUserResonances(prev => new Set([...prev, commentId]))
      setComments(prev => prev.map(c => c.id === commentId ? { ...c, resonance_count: c.resonance_count + 1 } : c))
    }
  }

  // Private bookmark toggle (migration 077) — same optimistic
  // insert/delete shape as toggleResonate above, but against
  // pinned_comments instead, and with no public count to keep in sync
  // (pinning has no effect on the comment itself, unlike resonating).
  async function toggleCommentPin(commentId) {
    if (!user) return
    const isPinned = pinnedCommentIds.has(commentId)

    if (isPinned) {
      const { error } = await supabase.from('pinned_comments').delete()
        .eq('comment_id', commentId).eq('user_id', user.id)
      if (error) { alert('Something went wrong — please try again.'); return }
      setPinnedCommentIds(prev => { const s = new Set(prev); s.delete(commentId); return s })
    } else {
      const { error } = await supabase.from('pinned_comments').insert({ comment_id: commentId, user_id: user.id })
      if (error) { alert('Something went wrong — please try again.'); return }
      setPinnedCommentIds(prev => new Set([...prev, commentId]))
    }
  }

  async function shareComment(commentId) {
    if (!question?.question_number) return

    // Shares are not tracked (migration 110) — see VoteCard.jsx's
    // shareQuestion() comment.
    const url = `https://senseus.app/q/${question.question_number}#comment-${commentId}`
    const shareData = {
      title: 'senseUS',
      text: 'Join the conversation on senseUS',
      url,
    }

    if (navigator.share) {
      // navigator.share() must be the first thing this handler does —
      // see VoteCard.jsx's shareQuestion() comment.
      try {
        await navigator.share(shareData)
      } catch (err) {
        if (err?.name !== 'AbortError') {
          console.error('navigator.share failed:', err)
          alert(`Couldn't open the share sheet (${err?.message || err?.name || 'unknown error'}). Here's the link:\n\n${url}`)
        }
      }
      return
    }

    try {
      await navigator.clipboard.writeText(url)
      alert('Link copied to clipboard!')
    } catch (err) {
      console.error('Clipboard write failed:', err)
      alert(`Couldn't copy automatically. Here's the link:\n\n${url}`)
      prompt('Copy this link:', url)
    }
  }

  async function deleteComment(commentId) {
    const hasReplies = comments.some(c => c.parent_id === commentId)

    if (hasReplies) {
      const confirmed = confirm(
        'This comment has replies, so deleting it would remove those too. Instead, we\'ll clear your comment\'s text but leave the thread intact. Continue?'
      )
      if (!confirmed) return

      const { error } = await supabase
        .from('comments')
        .update({ is_removed: true, body: '[deleted by user]' })
        .eq('id', commentId)
        .eq('user_id', user.id)

      if (error) {
        alert('Something went wrong removing your comment.')
        return
      }

      setComments(prev => prev.map(c => c.id === commentId
        ? { ...c, is_removed: true, body: '[deleted by user]' }
        : c
      ))
      return
    }

    if (!confirm('Delete this comment? This cannot be undone.')) return

    const { error } = await supabase
      .from('comments')
      .delete()
      .eq('id', commentId)
      .eq('user_id', user.id)

    if (error) {
      alert('Something went wrong deleting your comment.')
      return
    }

    setComments(prev => prev.filter(c => c.id !== commentId && c.parent_id !== commentId))
  }

  async function flagComment(commentId) {
    if (!user) return
    const { error: insertError } = await supabase.from('comment_flags').insert({
      comment_id: commentId,
      user_id: user.id,
    })
    if (insertError) {
      if (insertError.code === '23505') {
        alert('You\'ve already flagged this comment.')
      }
      // Any other error: fail silently, don't increment
      return
    }
    await supabase.rpc('increment_flag_count', { comment_id: commentId })
    alert('Thank you — this comment has been flagged for review.')
  }

  // Comment Awards (migration 105) — opening the picker needs to know
  // which award types THIS user has already given THIS comment (so
  // AwardPicker can grey those out), fetched lazily per comment rather
  // than for the whole thread up front. A direct table select, not an
  // RPC — comment_awards' own "Users can view own given awards" RLS
  // policy already scopes this to the caller's own rows, so there's
  // nothing an RPC would add here.
  async function openAwardPicker(commentId) {
    if (!user) return
    if (!myGivenAwards.has(commentId)) {
      const { data } = await supabase
        .from('comment_awards')
        .select('award_type')
        .eq('comment_id', commentId)
        .eq('giver_id', user.id)
      setMyGivenAwards(prev => new Map(prev).set(commentId, new Set((data || []).map(r => r.award_type))))
    }
    setAwardPickerFor(commentId)
  }

  // Thrown errors (not alert()-ed here) are caught by AwardPicker itself,
  // which surfaces give_comment_award()'s own exception text (e.g. "Not
  // enough awards remaining this month.") inline in the sheet rather than
  // a disruptive alert() — unlike every other action on this page, this
  // one has a real, expected failure mode (ran out of points) that isn't
  // a bug, so it gets a gentler treatment.
  async function giveAward(commentId, awardType) {
    const { data, error } = await supabase.rpc('give_comment_award', {
      p_comment_id: commentId,
      p_award_type: awardType,
    })
    if (error) throw new Error(error.message)

    setRemainingAwardPoints(data)
    setComments(prev => prev.map(c => c.id === commentId
      ? { ...c, award_counts: { ...(c.award_counts || {}), [awardType]: ((c.award_counts || {})[awardType] || 0) + 1 } }
      : c
    ))
    setMyGivenAwards(prev => {
      const next = new Map(prev)
      next.set(commentId, new Set(next.get(commentId)).add(awardType))
      return next
    })
    // Drop any cached "who gave this" list for this comment so the next
    // time it's opened it refetches and includes the award just given.
    setAwardDetails(prev => {
      if (!(commentId in prev)) return prev
      const next = { ...prev }
      delete next[commentId]
      return next
    })
  }

  async function openAwardDetails(commentId) {
    setAwardDetailsFor(commentId)
    if (awardDetails[commentId]) return
    const { data } = await supabase.rpc('get_comment_award_details', { p_comment_id: commentId })
    setAwardDetails(prev => ({ ...prev, [commentId]: data || [] }))
  }

  // Your own top-level comment, if you have one — pinned separately,
  // never shown again inside the regular ranked list below.
  const myComment = useMemo(() => {
    if (!user) return null
    return comments.find(c => c.is_own && !c.parent_id) || null
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: user?.id, not the user object, is the real dependency (see ProtectedRoute.jsx for the same pattern).
  }, [comments, user?.id])

  // Top-level comments only, filtered by vote-choice tab, then sorted.
  // Your own comment (shown pinned separately) and the two featured
  // comments are excluded here so nothing appears twice.
  const filteredComments = useMemo(() => {
    const topLevel = comments.filter(c => !c.parent_id && c.id !== myComment?.id)
    let byFilter = filter === 'all'
      ? topLevel
      : topLevel.filter(c => c.votes?.[0]?.choice === filter)

    if (filter === 'all') {
      const yesSide = topLevel.filter(c => ['yes', 'ly'].includes(c.votes?.[0]?.choice))
      const noSide = topLevel.filter(c => ['no', 'ln'].includes(c.votes?.[0]?.choice))
      const best = (arr) => arr.length ? arr.reduce((a, b) => (b.resonance_count > a.resonance_count ? b : a)) : null
      const featuredIds = new Set([best(yesSide)?.id, best(noSide)?.id].filter(Boolean))
      byFilter = byFilter.filter(c => !featuredIds.has(c.id))
    }

    const sorted = [...byFilter]
    if (sort === 'top') {
      sorted.sort((a, b) => b.resonance_count - a.resonance_count)
    } else if (sort === 'newest') {
      sorted.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    } else if (sort === 'oldest') {
      sorted.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
    }
    return sorted
  }, [comments, filter, sort, myComment])

  // Featured: the single highest-resonance comment from the yes side and
  // from the no side (leaning votes fold into their nearest side, same as
  // the breakdown bar). Only shown on the "All" tab. Your own comment is
  // excluded here too, since it's already pinned separately.
  const { topYesComment, topNoComment } = useMemo(() => {
    const topLevel = comments.filter(c => !c.parent_id && c.id !== myComment?.id)
    const yesSide = topLevel.filter(c => ['yes', 'ly'].includes(c.votes?.[0]?.choice))
    const noSide = topLevel.filter(c => ['no', 'ln'].includes(c.votes?.[0]?.choice))

    const best = (arr) => arr.length
      ? arr.reduce((a, b) => (b.resonance_count > a.resonance_count ? b : a))
      : null

    return { topYesComment: best(yesSide), topNoComment: best(noSide) }
  }, [comments, myComment])

  const showFeatured = filter === 'all' && (topYesComment || topNoComment)

  // Built once per comments change, not per card — see the comment on
  // CommentCard's `replies` line for what this replaces.
  const childrenByParent = useMemo(() => {
    const map = new Map()
    for (const c of comments) {
      if (!c.parent_id) continue
      if (!map.has(c.parent_id)) map.set(c.parent_id, [])
      map.get(c.parent_id).push(c)
    }
    return map
  }, [comments])

  // Bundled once here so every CommentCard render site below can just
  // spread the same object instead of repeating this long prop list.
  const cardProps = {
    childrenByParent, user, canParticipate, userResonances,
    pinnedCommentIds, toggleCommentPin,
    replyingTo, setReplyingTo, replyText, setReplyText,
    editingId, setEditingId, editText, setEditText, submitting,
    toggleResonate, shareComment, flagComment, deleteComment, updateComment, submitComment,
    openAwardPicker, openAwardDetails,
  }

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', fontFamily: 'Merriweather, serif', color: '#6B7280' }}>
        <LoadingSpinner />
      </div>
    )
  }

  return (
    // NOT vertically centered, deliberately — a conversation thread is
    // meant to grow with comments (it's only short right now because
    // there hasn't been much activity yet). Centering would look right
    // today but would then visibly jump from "centered card" to a normal
    // top-aligned long thread as comments accumulate — a stranger
    // experience than just staying top-aligned the way any other
    // thread/list page does, even while short. This still gets the
    // header/footer-height fix below — minHeight:'100%' resolves against
    // AppShell's <main>, which already reserves Header/BottomNav's real
    // heights via padding (2026-11-01) — that part's a real, separate
    // bug: without it, this page (like the others under AppShell) was
    // tall enough to let you scroll a little past its own content, hiding
    // the top of the card behind the header.
    <div style={{ minHeight: '100%', boxSizing: 'border-box', background: '#C7C7CC' }}>
      <div style={{ padding: '14px', boxSizing: 'border-box' }}>
        <div style={{ maxWidth: '480px', margin: '0 auto', padding: '1.5rem', fontFamily: 'Merriweather, serif', boxSizing: 'border-box', paddingBottom: '100px', background: '#FFFFFF', borderRadius: 'var(--senseus-card-radius)', boxShadow: 'var(--senseus-card-shadow)' }}>

      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem' }}>
        <button
          onClick={() => navigate(-1)}
          style={{ fontSize: '13px', color: '#2D3DCA', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'Merriweather, serif', padding: 0 }}
        >
          ← back
        </button>
      </div>

      {/* Question */}
      <div style={{ marginBottom: '0.75rem' }}>
        <h1 style={{ fontSize: '16px', fontWeight: 700, color: '#1A1A1A', lineHeight: 1.5, margin: 0 }}>
          {question?.text}
        </h1>
        {userVote && (
          <div style={{ marginTop: '6px', fontSize: '12px', color: '#6B7280' }}>
            You voted <span style={{ color: VOTE_COLORS[userVote], fontWeight: 700 }}>{VOTE_LABELS[userVote]}</span>
          </div>
        )}
      </div>

      {/* Vote breakdown bar */}
      <VoteBreakdownBar tally={tally} />

      <button
        onClick={() => navigate(`/make-up-my-mind/${questionId}`, { state: { from: 'conversation' } })}
        style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', background: '#FFFFFF', border: '1.5px solid #2D3DCA', color: '#2D3DCA', borderRadius: '8px', padding: '7px', fontSize: '13px', fontWeight: 500, cursor: 'pointer', fontFamily: 'Merriweather, serif', marginBottom: '0.75rem' }}
      >
        <span style={{ width: '24px', height: '24px', borderRadius: '50%', background: '#2D3DCA', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <IconNews size={14} color="white" />
        </span>
        Additional Research
      </button>

      <div style={{ borderBottom: '5px solid #E5E7EB', marginBottom: '1rem' }} />

      {/* Comment input — replaced by your own pinned comment once you've
          posted one. The fade/slide-in here (same keyframe used for a
          page's real content replacing its skeleton) is the acknowledgment
          that posting worked — it used to swap in with no transition at
          all, which read as an abrupt swap rather than a confirmed post. */}
      {myComment ? (
        <div style={{ marginBottom: '1rem', animation: 'senseus-content-in 0.35s ease' }}>
          <CommentCard comment={myComment} pinned {...cardProps} />
        </div>
      ) : (
        <div style={{ marginBottom: '1rem' }}>
          <textarea
            value={newComment}
            onChange={(e) => setNewComment(e.target.value)}
            placeholder={canParticipate ? 'Share your thoughts...' : 'vote to speak your mind'}
            disabled={!canParticipate}
            rows={3}
            style={{
              width: '100%', border: '1px solid #D1D5DB', borderRadius: '10px',
              padding: '10px', fontSize: '14px', fontFamily: 'Merriweather, serif',
              boxSizing: 'border-box', resize: 'none',
              background: canParticipate ? 'white' : '#F9FAFB',
              color: canParticipate ? '#1A1A1A' : '#6B7280',
            }}
          />
          {canParticipate && (
            <div style={{ fontSize: '11px', color: '#6B7280', marginTop: '6px', lineHeight: 1.5 }}>
              Your vote on this question is shown with your comment.
            </div>
          )}
          {canParticipate && (
            <button
              onClick={() => submitComment(newComment)}
              disabled={submitting || !newComment.trim()}
              style={{
                marginTop: '8px', padding: '9px 20px', background: '#2D3DCA', color: 'white',
                border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 700,
                cursor: 'pointer', fontFamily: 'Merriweather, serif',
                opacity: submitting || !newComment.trim() ? 0.5 : 1,
              }}
            >
              {submitting ? 'Posting...' : 'Post'}
            </button>
          )}
        </div>
      )}

      <div style={{ borderBottom: '0.5px solid #E5E7EB', marginBottom: '1rem' }} />

      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.75rem' }}>
        <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', flex: 1, paddingBottom: '2px' }}>
          {[
            { key: 'all', label: 'All', bold: '#2D3DCA', text: '#0C447C' },
            { key: 'yes', label: 'Yes', bold: VOTE_COLORS.yes, text: VOTE_COLORS.yes },
            { key: 'ly', label: 'Leaning yes', bold: VOTE_COLORS.ly, text: '#7a6b0e' },
            { key: 'ln', label: 'Leaning no', bold: VOTE_COLORS.ln, text: VOTE_COLORS.ln },
            { key: 'no', label: 'No', bold: VOTE_COLORS.no, text: VOTE_COLORS.no },
          ].map(f => {
            const isSelected = filter === f.key
            const iconColor = isSelected ? '#FFFFFF' : f.text
            return (
              <button
                key={f.key}
                onClick={() => setFilter(f.key)}
                aria-label={`Filter: ${f.label}`}
                aria-pressed={isSelected}
                title={f.label}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  padding: f.key === 'all' ? '5px 12px' : '6px 10px', borderRadius: '20px', cursor: 'pointer',
                  fontSize: '11px', fontWeight: isSelected ? 700 : 500, fontFamily: 'Merriweather, serif', whiteSpace: 'nowrap', flexShrink: 0,
                  // White-background/darker-border when unselected, solid
                  // fill when selected — matches the voted-badge style now
                  // used everywhere else in the app (Explore's card badge,
                  // Activity's History tab, the comment badge above).
                  background: isSelected ? f.bold : '#FFFFFF',
                  border: isSelected ? '1.5px solid transparent' : `1.5px solid ${f.bold}`,
                  color: iconColor,
                  transition: 'background 0.15s ease, color 0.15s ease, border-color 0.15s ease',
                }}
              >
                {/* Thumb icons instead of text for yes/leaning-yes/
                    leaning-no/no — same up/down + 45°-rotate-for-"leaning"
                    convention Activity.jsx's VoteIcon already established,
                    so a comment's own vote badge, the vote buttons, and
                    this filter row all read the same shorthand. "All" has
                    no natural thumb equivalent, so it keeps its text label. */}
                {f.key === 'all' ? f.label
                  : f.key === 'yes' ? <IconThumbUp size={14} color={iconColor} />
                  : f.key === 'ly' ? <IconThumbUp size={14} color={iconColor} style={{ transform: 'rotate(45deg)' }} />
                  : f.key === 'ln' ? <IconThumbDown size={14} color={iconColor} style={{ transform: 'rotate(45deg)' }} />
                  : <IconThumbDown size={14} color={iconColor} />
                }
              </button>
            )
          })}
        </div>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          style={{ fontSize: '11px', color: '#6B7280', border: '1px solid #D1D5DB', borderRadius: '6px', padding: '5px 8px', fontFamily: 'Merriweather, serif', background: 'white', flexShrink: 0 }}
        >
          <option value="top">Sort: Top</option>
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
        </select>
      </div>

      {/* Featured top comments — one from each side, only on the "All" tab */}
      {showFeatured && (
        <div style={{ marginBottom: '0.75rem' }}>
          {topYesComment && <CommentCard comment={topYesComment} featured {...cardProps} />}
          {topNoComment && <CommentCard comment={topNoComment} featured {...cardProps} />}
        </div>
      )}

      {/* Comments */}
      {filteredComments.length === 0 && !showFeatured && !myComment ? (
        <div style={{ textAlign: 'center', padding: '2rem 0', color: '#6B7280', fontSize: '14px' }}>
          No comments yet. {canParticipate ? 'Be the first to share your thoughts.' : 'Vote to join the conversation.'}
        </div>
      ) : (
        filteredComments.map(comment => (
          <CommentCard key={comment.id} comment={comment} {...cardProps} />
        ))
      )}

        </div>
      </div>

      {awardPickerFor && (
        <AwardPicker
          remainingPoints={remainingAwardPoints ?? 0}
          alreadyGiven={myGivenAwards.get(awardPickerFor) || new Set()}
          onGive={(awardType) => giveAward(awardPickerFor, awardType)}
          onClose={() => setAwardPickerFor(null)}
        />
      )}

      {awardDetailsFor && (
        <AwardDetailSheet
          rows={awardDetails[awardDetailsFor]}
          onClose={() => setAwardDetailsFor(null)}
        />
      )}
    </div>
  )
}
