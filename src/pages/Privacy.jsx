import { useNavigate } from 'react-router-dom'
import { usePageTitle } from '../hooks/usePageTitle'

export default function Privacy() {
  usePageTitle('Privacy Policy')
  const navigate = useNavigate()

  // Was a hardcoded <Link to="/">, which meant "back" always dropped you
  // on the homepage regardless of where you actually came from -- and
  // since Home.jsx redirects a logged-in user straight to /vote, in
  // practice "back" from here always landed on /vote no matter which page
  // (Settings, a share link, another info page, etc.) you'd actually come
  // from. Real browser-history back instead, same pattern Conversation.jsx
  // already uses -- falls back to "/" only when there's no in-app history
  // to go back to, e.g. a direct/external link straight to this page,
  // which is a realistic way to land on a Privacy Policy specifically.
  function goBack() {
    if (window.history.state && window.history.state.idx > 0) {
      navigate(-1)
    } else {
      navigate('/')
    }
  }

  return (
    <div style={{ maxWidth: '720px', margin: '0 auto', padding: '3rem 1.5rem', fontFamily: 'Merriweather, serif' }}>

      <div style={{ marginBottom: '1.5rem' }}>
        <button onClick={goBack} style={{ fontSize: '13px', color: '#2D3DCA', textDecoration: 'none', background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit' }}>
          ← back
        </button>
      </div>

      <div style={{ marginBottom: '2rem' }}>
        <h1 style={{ fontSize: '28px', fontWeight: 700, color: '#1A1A1A', margin: '0 0 4px' }}>
          sense<span style={{ color: '#6da627' }}>US</span>
        </h1>
        <h2 style={{ fontSize: '22px', fontWeight: 600, color: '#1A1A1A', margin: '0 0 8px' }}>Privacy Policy</h2>
        <p style={{ fontSize: '13px', color: '#6B7280', margin: 0 }}>Last updated: December 16, 2026 — Version 1.5</p>
      </div>

      <div style={{ background: '#E6F1FB', border: '1px solid #0C447C', borderRadius: '8px', padding: '12px 16px', marginBottom: '2rem', fontSize: '13px', color: '#0C447C' }}>
        This privacy policy is effective as of July 11, 2026. By using senseUS, you agree to the practices described here.
      </div>

      {[
        {
          title: '1. Who We Are',
          content: `senseUS is a Delaware Public Benefit Corporation ("we," "us," or "our"). Our platform at senseus.app allows verified human beings to share their opinions on questions of public interest. We can be reached at privacy@senseus.app.`
        },
        {
          title: '2. Our Commitment to Privacy',
          content: `senseUS is built on a simple principle: your identity and your opinions are yours. We collect the minimum information necessary to verify that you are a real human being, and we never sell individual data. Our business model is based on anonymized, aggregate opinion data — not on profiling or targeting you as an individual. We do not display advertising.`
        },
        {
          title: '3. What We Collect and Why',
          content: null,
          subsections: [
            {
              title: '3.1 Information We Collect at Signup',
              bullets: [
                'Phone number — used for identity verification only. Your phone number is stored by our authentication provider (Supabase) solely to enable future logins. It is never stored in our application database, never used for marketing, and never shared with third parties beyond what is necessary for authentication.',
                'Date of birth — used solely to verify you are 18 or older. Not stored after this check.',
                'Birth year — stored for age-band analytics only. Full date of birth is never retained.',
                'First name — stored and displayed according to your display preference.',
                'Last initial — derived from your last name at signup. Your full last name is never stored.',
                'Display preference — whether you appear as First Name + Last Initial, First Name Only, or Anonymous.',
                'Anonymous display name — if you choose anonymous, one of 20 curated gender-neutral names is assigned.',
              ]
            },
            {
              title: '3.2 Country, Avatar and Bio',
              bullets: [
                'Country of residence — stored as a two-letter country code. This is your country of residence, not citizenship. senseUS is currently open to residents of the US, Canada, the UK, Australia, New Zealand and Europe. Each vote records the country you had chosen when you cast it, and whether that country matches the country your phone number belongs to (which we work out from your phone number at the time; neither your number nor its country is stored with your vote, only a yes/no match). This lets country-level results distinguish verified respondents. Nobody is excluded either way.',
                'Avatar (optional) — an emoji character selected from a preset list.',
                'Bio (optional) — a one-line text description shown on your profile.',
              ]
            },
            {
              title: '3.3 Information Generated by Your Use',
              bullets: [
                'Votes — your responses to questions are kept for as long as your account exists. You can change a vote at any time; changes are logged for integrity purposes. Votes are stored under a scrambled voter ID rather than your name, phone number or account ID, and are never exported in a form tied to you. Deleting your account deletes your votes (see 7.3).',
                'Comments and replies — if you join a discussion, what you write is shown to other signed-in users under your chosen display name, together with how you voted on that question. Your avatar and bio can be seen with it, so if you comment anonymously, keep them free of anything that identifies you.',
                'Push notification address — only if you turn on push notifications on a device. Your browser gives us an address at its push service (run by Apple, Google or Mozilla, depending on the device) and two encryption keys for that device. We use them only to send the notifications you have chosen in your notification settings. Each message is encrypted for your device before it leaves our servers, so the push service delivers it without being able to read it. Turning notifications off, signing out on that device, or deleting your account removes this.',
                'Usage data — standard request timestamps, generated as part of normal server operation. Our own application never records your IP address. The services that host and deliver senseUS (see 5.3) necessarily see it when your device connects to them, and our hosting and database providers keep it in their standard server logs under their own retention policies.',
              ]
            },
            {
              title: '3.4 What We Deliberately Do Not Collect',
              bullets: [
                'Full date of birth (discarded after age verification)',
                'Full last name (discarded after last initial is derived)',
                'Phone number in our application database (retained only by Supabase Auth for login purposes)',
                'Gender or gender identity',
                'Race or ethnicity',
                'Nationality or citizenship',
                'Email address',
                'IP addresses in our own database (see 3.3 for our service providers)',
                'Location beyond country of residence',
                'Contacts, camera, microphone, or any device sensors',
              ]
            }
          ]
        },
        {
          title: '4. How We Use Your Information',
          bullets: [
            'Verify that you are a real human being with one account',
            'Display your chosen name in the platform',
            'Prevent duplicate accounts, fraud, and coordinated manipulation',
            'Calculate aggregate opinion statistics across our verified user base',
            'Produce anonymized, aggregate data products for business customers',
            'Send you verification codes via SMS when you sign in',
            'Comply with applicable law',
          ],
          after: 'We do not use your information to serve you targeted advertising. We do not build individual behavioral profiles for sale.'
        },
        {
          title: '5. How We Share Your Information',
          content: null,
          subsections: [
            {
              title: '5.1 What We Never Share',
              content: 'We never sell, rent, or share individual vote data or individual opinion records with any third party. No business customer ever receives data that could identify you individually.'
            },
            {
              title: '5.2 Aggregate Data Products',
              content: 'Our B2B data products consist exclusively of anonymized aggregate statistics — for example, "72% of verified users aged 25–34 in Canada answered yes to this question." These statistics contain no personally identifiable information.'
            },
            {
              title: '5.3 Service Providers',
              bullets: [
                'Twilio — SMS delivery for phone verification.',
                'Supabase — database and authentication infrastructure.',
                'Vercel — hosting and content delivery.',
                'Cloudflare — bot protection (Turnstile) on sign-up, log-in and the sponsorship form.',
                'Resend — email delivery, such as the link to your data export.',
                'YouTube (Google) — plays the introduction video on our home page, only if you tap play. Until then nothing is loaded from YouTube. The video uses YouTube privacy-enhanced mode, but once it plays, YouTube may record that view under its own privacy policy.',
                'Apple, Google and Mozilla push services — deliver push notifications to devices where you have turned them on. They receive only encrypted messages they cannot read.',
                'Google Fonts — delivers the fonts this site uses; Google receives your IP address when your browser loads them.',
              ],
              after: 'All service providers are bound by data processing agreements and are prohibited from using your data for their own purposes.'
            },
            {
              title: '5.4 Legal Requirements',
              content: 'We may disclose information if required by law, court order, or valid legal process. We will notify you of any such request to the extent permitted by law.'
            }
          ]
        },
        {
          title: '6. Data Retention',
          bullets: [
            'Votes are retained for as long as your account is active — this is a deliberate integrity decision fundamental to the trustworthiness of our data.',
            'Profile information is retained for as long as your account is active.',
            'Phone number is retained by our authentication provider (Supabase) for login purposes only, and is not stored in our application database. Full date of birth is discarded immediately after age verification.',
            'Server logs kept by our hosting and database providers are retained under those providers\' own policies, for security and operational purposes.',
            'If you delete your account, your profile information, display name, votes, and comments are permanently deleted. Nothing you contributed is retained in any form after deletion.',
          ]
        },
        {
          title: '7. Your Rights',
          content: null,
          subsections: [
            {
              title: '7.1 Access and Export',
              content: 'You may request an export of your personal data at any time from within the senseUS app. Data exports are delivered by email within 48 hours. This intentional delay is a privacy protection: it prevents anyone from forcing you to produce your voting history on demand in real time. You may choose to export your full voting history or a topic-level summary only.'
            },
            {
              title: '7.2 Correction',
              content: 'You may update your display name, country, avatar, and bio at any time within the app.'
            },
            {
              title: '7.3 Deletion',
              content: 'You may delete your account at any time. Deletion permanently removes your profile, personally identifiable information, votes, and comments. If you want your voice removed from senseUS, it is removed entirely — nothing is retained in any form after deletion.'
            },
            {
              title: '7.4 Rights Under Applicable Law',
              content: 'Depending on where you live, you may have additional rights under applicable privacy law, including GDPR (EU/UK), CCPA (California), PIPEDA (Canada), and others. To exercise any of these rights, contact us at privacy@senseus.app.'
            }
          ]
        },
        {
          title: '8. Security',
          content: 'We implement industry-standard security measures including encryption in transit (HTTPS/TLS), encryption at rest, and row-level security at the database level, so each person can read only their own votes and profile. Your votes are not stored with your account: each vote carries only a scrambled voter ID, and the key that produces it is kept in a separate, locked-down system. That protects against the most direct ways of connecting a vote to a person, but it is not a guarantee. Your profile shows activity totals, such as how many questions you have answered and your voting streak, and someone with a full copy of our main database could try to match those against patterns in the votes. That is why access to the database itself is tightly restricted. senseUS can also make the connection when a feature needs it, for example to show you your own votes, run a comparison you have accepted, or delete your account, and so could anyone with full access to both systems, such as someone with legal authority over our hosting provider. If you comment on a question, your vote on that question is shown with your comment, by design. If you believe your account has been compromised, contact us at security@senseus.app.'
        },
        {
          title: '9. Children\'s Privacy',
          content: 'senseUS is not available to anyone under the age of 18. We verify age at signup and do not knowingly collect information from minors. If you believe a minor has created an account, please contact us at privacy@senseus.app.'
        },
        {
          title: '10. International Users',
          content: 'senseUS is operated from the United States. If you access our platform from outside the United States, your information may be transferred to and processed in the United States. For users in the European Economic Area, United Kingdom, or Switzerland, we rely on your explicit consent as the legal basis for processing your personal data. Certain countries are unavailable due to applicable sanctions law.'
        },
        {
          title: '11. Our Data Minimization Commitment',
          content: 'senseUS is designed from the ground up to collect as little personal information as possible while still achieving our mission of verified human opinion. Every data point we collect has a specific, documented purpose. We do not collect data "just in case." This policy, alongside our published Data Architecture Reference, constitutes our public record of what we collect and why.'
        },
        {
          title: '12. Changes to This Policy',
          content: 'We may update this Privacy Policy from time to time. We will notify you of material changes by posting a notice on the platform and updating the "Last updated" date above. Your continued use of senseUS after any change constitutes acceptance of the updated policy.'
        },
        {
          title: '13. Contact Us',
          bullets: [
            'Privacy inquiries: privacy@senseus.app',
            'Security concerns: security@senseus.app',
            'Mailing address: [ADDRESS — to be completed after entity formation]',
          ],
          after: 'We aim to respond to all privacy inquiries within 30 business days.'
        },
      ].map((section, i) => (
        <div key={i} style={{ marginBottom: '2rem' }}>
          <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#2D3DCA', marginBottom: '0.75rem', paddingBottom: '6px', borderBottom: '1px solid #E5E7EB' }}>
            {section.title}
          </h2>
          {section.content && <p style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A', marginBottom: '0.75rem' }}>{section.content}</p>}
          {section.bullets && (
            <ul style={{ paddingLeft: '1.5rem', margin: '0 0 0.75rem' }}>
              {section.bullets.map((b, j) => (
                <li key={j} style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A', marginBottom: '4px' }}>{b}</li>
              ))}
            </ul>
          )}
          {section.after && <p style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A' }}>{section.after}</p>}
          {section.subsections && section.subsections.map((sub, j) => (
            <div key={j} style={{ marginBottom: '1rem' }}>
              <h3 style={{ fontSize: '15px', fontWeight: 600, color: '#1A1A1A', marginBottom: '0.5rem' }}>{sub.title}</h3>
              {sub.content && <p style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A', marginBottom: '0.5rem' }}>{sub.content}</p>}
              {sub.bullets && (
                <ul style={{ paddingLeft: '1.5rem', margin: '0 0 0.5rem' }}>
                  {sub.bullets.map((b, k) => (
                    <li key={k} style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A', marginBottom: '4px' }}>{b}</li>
                  ))}
                </ul>
              )}
              {sub.after && <p style={{ fontSize: '14px', lineHeight: 1.7, color: '#1A1A1A' }}>{sub.after}</p>}
            </div>
          ))}
        </div>
      ))}

      <div style={{ borderTop: '1px solid #E5E7EB', paddingTop: '1.5rem', marginTop: '2rem', fontSize: '12px', color: '#6B7280', textAlign: 'center' }}>
        senseUS · real humans. real opinions. real truth. · senseus.app
      </div>
    </div>
  )
}