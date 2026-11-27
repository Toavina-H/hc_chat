import { stelace } from '../stelace'

const MAX_CHARS = 4000

// Only the professional part of `_resume` goes to the AI: email, phone, birthDate, avatar, links… stay out
const SAFE_KEYS = ['preferredJob', 'skills', 'experiences', 'education', 'languages', 'certifications'] as const

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Remove direct identifiers before anything goes to the AI provider
function redact(text: string, names: string[]) {
  let out = text
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    // French numbers first: caught even when other numbers follow them
    .replace(/(?:\+33\s?(?:\(0\)\s?)?|0)[1-9](?:[\s.-]?\d{2}){4}/g, '[téléphone]')
    // any country: starts with +, 00 or 0, 8 to 15 digits (years like "2019-2023" don't start that way).
    // One line only: a number followed by dates on the next line would go over 15 digits and stay
    .replace(/(?:\+|\b0)[\d \t.()-]{6,}\d/g, m => {
      const digits = m.replace(/\D/g, '').length
      return digits >= 8 && digits <= 15 ? '[téléphone]' : m
    })
    .replace(/https?:\/\/[^\s"\\]+/g, '[lien]') // stops at a quote: pickSafe redacts JSON text
  // \b only knows a-z: a name starting or ending with an accent (Éric, Noé) needs a Unicode-aware boundary
  for (const name of names) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escape(name)}(?![\\p{L}\\p{N}_])`, 'giu'), '[nom]')
  return out
}

function pickSafe(resume: any, names: string[]) {
  if (!resume) return null
  const picked = Object.fromEntries(SAFE_KEYS.filter(k => resume[k] != null).map(k => [k, resume[k]]))
  if (!Object.keys(picked).length) return null
  return JSON.parse(redact(JSON.stringify(picked), names)) // experience descriptions can hold contact details too
}

export type ResumeContext = {
  available: boolean
  experienceYears: number | null
  structured: Record<string, unknown> | null // skills / education / experiences, redacted
  rawText: string | null                     // redacted, truncated
}

export async function loadResume(userId: string, token: string): Promise<ResumeContext> {
  const empty: ResumeContext = { available: false, experienceYears: null, structured: null, rawText: null }

  try {
    const user = await stelace<any>(`/users/${userId}`, token)
    const names = [user.firstname, user.lastname].filter((n): n is string => typeof n === 'string' && n.length > 1)

    // The platform and the app link the CV profile in metadata._resume (the top-level field is the older place)
    const profileAssetId = user.metadata?._resume?.profileAssetId ?? user.profileAssetId
    if (!profileAssetId) {
      if (user.metadata?._files?.resumeExpired) return empty         // deleted by the RGPD cron
      const structured = pickSafe(user.metadata?._resume, names)
      return structured ? { ...empty, available: true, structured } : empty
    }

    const profile = await stelace<any>(`/assets/${profileAssetId}`, token)
    const files = profile.metadata?._files ?? {}
    if (!files.resume && files.resumeExpired) return empty             // deleted by the RGPD cron

    // Deleting the CV clears `_files.resume` but leaves the parsed text: only use it while the file exists
    const raw: string = files.resume ? profile.customAttributes?.resumeRawText ?? '' : ''
    const structured = pickSafe(profile.metadata?._resume ?? user.metadata?._resume, names)

    return {
      available: Boolean(raw || structured),
      experienceYears: profile.customAttributes?.experienceNb ?? null,
      structured,
      rawText: raw ? redact(raw, names).slice(0, MAX_CHARS) : null,
    }
  } catch (e) {
    // No CV context is better than no interview: the interviewer falls back to generic questions
    console.error('[resume]', e)
    return empty
  }
}
