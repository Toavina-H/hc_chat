import { and, asc, eq, gte } from 'drizzle-orm'
import { db } from '../db'
import { conversations, interviewSessions } from '../db/schema'
import { stelace } from '../stelace'
import { COMPANY_TYPE, OFFER_TYPE } from '../llm/tools'

// One practice interview per week, two once one of the candidate's applications reaches the interview stage
const override = process.env.INTERVIEW_WEEKLY_LIMIT ? Number(process.env.INTERVIEW_WEEKLY_LIMIT) : null
export const BASE_LIMIT = override ?? 1
export const INTERVIEW_STAGE_LIMIT = override ?? 2
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

// start re-checks the quota inside its transaction
type Executor = Pick<typeof db, 'select'>

// The weekly limit of this candidate: higher when one of their applications is at the « entretien » stage
// (status `meeting`). A failed lookup falls back to the base limit rather than blocking the interview.
export async function weeklyLimit(userId: string, token: string): Promise<number> {
  try {
    const res = await stelace<{ results: { status: string }[] }>(
      `/transactions?takerId=${userId}&assetTypeId=${OFFER_TYPE},${COMPANY_TYPE}&orderBy=updatedDate&order=desc&nbResultsPerPage=100`,
      token,
    )
    return res.results.some(t => t.status === 'meeting') ? INTERVIEW_STAGE_LIMIT : BASE_LIMIT
  } catch (e) {
    console.error('[quota] applications lookup failed, base limit applied', e)
    return BASE_LIMIT
  }
}

// Rolling 7 days: each interview frees its slot exactly one week after it started
export async function getQuota(userId: string, limit: number, ex: Executor = db) {
  const rows = await ex.select({ startedAt: interviewSessions.startedAt })
    .from(interviewSessions)
    .innerJoin(conversations, eq(conversations.id, interviewSessions.conversationId))
    .where(and(eq(conversations.stelaceUserId, userId), gte(interviewSessions.startedAt, new Date(Date.now() - WEEK_MS))))
    .orderBy(asc(interviewSessions.startedAt))

  const used = rows.length
  const remaining = Math.max(0, limit - used)
  // When full, a slot frees up when the interview that would bring us back under the limit turns one week old
  const nextAvailableAt = remaining === 0
    ? new Date(rows[used - limit].startedAt.getTime() + WEEK_MS)
    : null

  return { limit, used, remaining, nextAvailableAt }
}
