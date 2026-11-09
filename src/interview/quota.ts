import { and, asc, eq, gte } from 'drizzle-orm'
import { db } from '../db'
import { conversations, interviewSessions } from '../db/schema'

// Raise it locally for tests (INTERVIEW_WEEKLY_LIMIT=100 npm run dev); production keeps the default
export const WEEKLY_LIMIT = Number(process.env.INTERVIEW_WEEKLY_LIMIT ?? 3)
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

// `db` or a transaction: start re-checks the quota inside its transaction
type Executor = Pick<typeof db, 'select'>

// Rolling 7 days: each interview frees its slot exactly one week after it started
export async function getQuota(userId: string, ex: Executor = db) {
  const rows = await ex.select({ startedAt: interviewSessions.startedAt })
    .from(interviewSessions)
    .innerJoin(conversations, eq(conversations.id, interviewSessions.conversationId))
    .where(and(eq(conversations.stelaceUserId, userId), gte(interviewSessions.startedAt, new Date(Date.now() - WEEK_MS))))
    .orderBy(asc(interviewSessions.startedAt))

  const used = rows.length
  const remaining = Math.max(0, WEEKLY_LIMIT - used)
  // When full, a slot frees up when the interview that would bring us back under the limit turns one week old
  const nextAvailableAt = remaining === 0
    ? new Date(rows[used - WEEKLY_LIMIT].startedAt.getTime() + WEEK_MS)
    : null

  return { limit: WEEKLY_LIMIT, used, remaining, nextAvailableAt }
}
