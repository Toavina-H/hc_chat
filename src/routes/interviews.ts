import { Router, type Request, type Response } from 'express'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db'
import { conversations, interviewReports, interviewSessions, messages } from '../db/schema'
import { stelace } from '../stelace'
import { getQuota, weeklyLimit } from '../interview/quota'
import { loadResume } from '../interview/resume'
import type { InterviewContext } from '../interview/prompts'
import { OFFER_TYPE, compactOffer } from '../llm/tools'
import { evaluate } from '../llm/interview'
import { attachSideband, createCall, endVoiceCall, hangUp, settleSession, voiceSession, VOICE_MAX_MINUTES } from '../interview/voice'
import type { ChatMessage } from '../llm/types'

const TOTAL_QUESTIONS = 6
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const interviews = Router()

type Session = typeof interviewSessions.$inferSelect

// ---- helpers ----
async function loadTranscript(conversationId: string): Promise<ChatMessage[]> {
  const rows = await db.select({ role: messages.role, content: messages.content })
    .from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.createdAt))
  return rows.filter(r => r.role === 'user' || r.role === 'assistant') as ChatMessage[]
}

async function ownedSession(sessionId: string, userId: string) {
  if (!UUID.test(sessionId)) return null
  const [row] = await db.select({ s: interviewSessions })
    .from(interviewSessions)
    .innerJoin(conversations, eq(conversations.id, interviewSessions.conversationId))
    .where(and(eq(interviewSessions.id, sessionId), eq(conversations.stelaceUserId, userId)))
  return row?.s ?? null
}

async function finishInterview(s: Session) {
  const ctx = s.context as InterviewContext
  const { report, tokensIn, tokensOut } = await evaluate(ctx, await loadTranscript(s.conversationId))
  const [inserted] = await db.insert(interviewReports).values({ sessionId: s.id, ...report, tokensIn, tokensOut })
    .onConflictDoNothing({ target: interviewReports.sessionId }).returning()
  await db.update(interviewSessions).set({ phase: 'done', endedAt: new Date() })
    .where(and(eq(interviewSessions.id, s.id), eq(interviewSessions.phase, 'feedback')))
  if (inserted) return inserted
  const [existing] = await db.select().from(interviewReports).where(eq(interviewReports.sessionId, s.id))
  return existing
}

// Quota, then the offer: null when an error response was already sent
async function prepareInterview(req: Request, res: Response): Promise<{ context: InterviewContext, limit: number } | null> {
  const userId = req.user!.id, token = req.token!
  const offerId = String(req.body?.offerId ?? '')
  if (!offerId.startsWith('ast_')) { res.status(400).json({ error: 'invalid_offer_id' }); return null }

  const limit = await weeklyLimit(userId, token)
  const quota = await getQuota(userId, limit)
  if (quota.remaining === 0) {
    res.status(429).json({ error: 'weekly_limit_reached', nextAvailableAt: quota.nextAvailableAt })
    return null
  }

  const asset = await stelace<any>(`/assets/${offerId}`, token)
    .catch(e => { if (e.status === 404 || e.status === 403) return null; throw e })
  if (!asset || asset.assetTypeId !== OFFER_TYPE || !asset.active) {
    res.status(404).json({ error: 'offer_not_available' })
    return null
  }

  return { context: { offer: compactOffer(asset), resume: await loadResume(userId, token) }, limit }
}

// lock in case two simultaneous requests
async function createSession(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string, offerId: string, context: InterviewContext,
  limit: number,
) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`)
  if ((await getQuota(userId, limit, tx)).remaining === 0) return null
  const [conv] = await tx.insert(conversations).values({ stelaceUserId: userId, mode: 'interview' }).returning()
  const [s] = await tx.insert(interviewSessions).values({
    conversationId: conv.id, stelaceOfferId: offerId, phase: 'questions',
    questionIndex: 1, maxQuestions: TOTAL_QUESTIONS, context,
  }).returning()
  return s
}

// ---- routes ----
interviews.get('/quota', async (req, res) => {
  try { res.json(await getQuota(req.user!.id, await weeklyLimit(req.user!.id, req.token!))) }
  catch (e) { console.error('[interviews/quota]', e); res.status(500).json({ error: 'quota_failed' }) }
})

// start a live voice interview
interviews.post('/voice', async (req, res) => {
  try {
    const userId = req.user!.id
    const sdp = String(req.body?.sdp ?? '')
    if (!sdp.startsWith('v=')) return res.status(400).json({ error: 'invalid_sdp' })
    const prepared = await prepareInterview(req, res)
    if (!prepared) return
    const { context, limit } = prepared

    // the call is created BEFORE writing anything: if it fails, no quota is consumed
    const call = await createCall(sdp, voiceSession(context, TOTAL_QUESTIONS), userId)
    const session = await db.transaction(tx => createSession(tx, userId, String(req.body.offerId), context, limit))
    if (!session) {
      await hangUp(call.callId)
      return res.status(429).json({ error: 'weekly_limit_reached' })
    }
    attachSideband(session.id, session.conversationId, call.callId)

    res.status(201).json({
      sessionId: session.id, sdp: call.sdp, total: TOTAL_QUESTIONS, maxMinutes: VOICE_MAX_MINUTES,
      resumeUsed: context.resume.available,
    })
  } catch (e) {
    console.error('[interviews/voice]', e)
    res.status(500).json({ error: 'interview_start_failed' })
  }
})

// get the report
interviews.get('/:id/report', async (req, res) => {
  try {
    let s = await ownedSession(req.params.id, req.user!.id)

    if (!s) return res.status(404).json({ error: 'interview_not_found' })

    const [existing] = await db.select().from(interviewReports).where(eq(interviewReports.sessionId, s.id))

    if (existing) return res.json(existing)

    if (s.phase === 'questions') {
      if (!await endVoiceCall(s.id)) await settleSession(s.id, s.conversationId)
      s = (await ownedSession(s.id, req.user!.id))!
    }

    if (s.phase === 'feedback') return res.json(await finishInterview(s))

    if (s.phase === 'questions') return res.status(503).json({ error: 'report_not_ready' })

    res.status(409).json({ error: 'interview_not_finished' })
  } catch (e) {
    console.error('[interviews/report]', e)
    res.status(500).json({ error: 'report_failed' })
  }
})

// history
interviews.get('/', async (req, res) => {
  try {
    const rows = await db.select({
      id: interviewSessions.id, offerId: interviewSessions.stelaceOfferId, phase: interviewSessions.phase,
      startedAt: interviewSessions.startedAt, context: interviewSessions.context, scores: interviewReports.scores,
    })
      .from(interviewSessions)
      .innerJoin(conversations, eq(conversations.id, interviewSessions.conversationId))
      .leftJoin(interviewReports, eq(interviewReports.sessionId, interviewSessions.id))
      .where(eq(conversations.stelaceUserId, req.user!.id))
      .orderBy(desc(interviewSessions.startedAt))
    res.json(rows.map(({ context, ...r }) => ({ ...r, offerTitle: (context as any)?.offer?.title ?? null })))
  } catch (e) {
    console.error('[interviews/list]', e)
    res.status(500).json({ error: 'list_failed' })
  }
})
