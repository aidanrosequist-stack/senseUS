import { useState } from 'react'

// Intro video on the home page (Aidan's YouTube Short, 2026-12-16).
//
// Privacy: nothing loads from YouTube until someone taps play. Until then
// this is our own card (no YouTube thumbnail, script or cookie). On tap it
// swaps in YouTube's privacy-enhanced (youtube-nocookie.com) player and
// starts playing. vercel.json's CSP allows that one frame origin; the
// Privacy page discloses it.
const VIDEO_ID = '-GQ8Ig4x8eY'

export default function HomeVideo() {
  const [playing, setPlaying] = useState(false)

  return (
    <div style={{ width: '100%', display: 'flex', justifyContent: 'center', marginBottom: '1.5rem' }}>
      <div
        style={{
          width: '220px',
          maxWidth: '70%',
          aspectRatio: '9 / 16',
          borderRadius: '16px',
          overflow: 'hidden',
          boxShadow: '0 4px 20px rgba(0,0,0,0.12)',
          background: '#0D0D0D',
          position: 'relative',
        }}
      >
        {playing ? (
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?autoplay=1&playsinline=1&rel=0`}
            title="See what senseUS is about"
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            style={{ width: '100%', height: '100%', border: 0, display: 'block' }}
          />
        ) : (
          <button
            type="button"
            onClick={() => setPlaying(true)}
            aria-label="Play the senseUS video (plays from YouTube)"
            style={{
              width: '100%',
              height: '100%',
              border: 0,
              padding: '1rem',
              cursor: 'pointer',
              background: 'linear-gradient(160deg, #2D3DCA 0%, #1B2580 100%)',
              color: 'white',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '14px',
              fontFamily: "'Merriweather', serif",
            }}
          >
            <img src="/icon-192.png" alt="" width="56" height="56" style={{ borderRadius: '14px' }} />
            <span
              aria-hidden="true"
              style={{
                width: '60px',
                height: '60px',
                borderRadius: '50%',
                background: 'rgba(255,255,255,0.95)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <svg width="24" height="24" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="#2D3DCA" /></svg>
            </span>
            <span style={{ fontSize: '15px', fontWeight: 700, lineHeight: 1.4 }}>See what senseUS is about</span>
            <span style={{ fontSize: '10px', opacity: 0.8 }}>Plays from YouTube</span>
          </button>
        )}
      </div>
    </div>
  )
}
