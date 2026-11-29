// src/stelace.ts
function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing env var ${name}`)
  return v
}

const STELACE_URL = env('STELACE_API_URL')
const STELACE_PUBLISHABLE_KEY = env('STELACE_PUBLISHABLE_API_KEY')

// Without userToken, Stelace answers with public data only (e.g. published offers)
export async function stelace<T>(path: string, userToken?: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(`${STELACE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': STELACE_PUBLISHABLE_KEY,
      ...(userToken ? { Authorization: `Bearer ${userToken}` } : {}),
      ...init.headers,
    },
  })
  if (!r.ok) throw Object.assign(new Error(`stelace ${r.status}`), { status: r.status })
  return r.json() as Promise<T>
}

export function userIdFromToken(token: string): string | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    return p.userId ?? p.sub ?? null
  } catch { return null }
}