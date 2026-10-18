// src/auth.ts
import type { Request, Response, NextFunction } from 'express'
import { stelace, userIdFromToken } from './stelace'

type User = { id: string; [k: string]: unknown }
const cache = new Map<string, { user: User; exp: number }>()
const TTL = 60_000

declare global { namespace Express { interface Request { user?: User; token?: string } } }

export async function auth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  if (!token) return res.status(401).json({ error: 'missing_token' })

  const hit = cache.get(token)
  if (hit && hit.exp > Date.now()) { req.user = hit.user; req.token = token; return next() }

  const userId = userIdFromToken(token)
  if (!userId) return res.status(401).json({ error: 'invalid_token' })

  try {
    // Stelace accepts the call only if the token is valid → this IS the validation
    const user = await stelace<User>(`/users/${userId}`, token)
    cache.set(token, { user, exp: Date.now() + TTL })
    req.user = user; req.token = token
    next()
  } catch (e: any) {
    res.status(e.status === 401 || e.status === 403 ? 401 : 502).json({ error: 'auth_failed' })
  }
}