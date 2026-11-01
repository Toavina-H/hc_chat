import { Router, type Request, type Response } from 'express'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db'
import { conversations, interviewReports, interviewSessions, messages } from '../db/schema'
import { stelace } from '../stelace'
import { getQuota } from '../interview/quota'
import { loadResume } from '../interview/resume'
import { interviewerSystem, type InterviewContext } from '../interview/prompts'
import { OFFER_TYPE, compactOffer } from '../llm/tools'
import { evaluate, nextQuestion } from '../llm/interview'
import { attachSideband, createCall, endVoiceCall, hangUp, voiceSession, VOICE_MAX_MINUTES } from '../interview/voice'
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
  if (!UUID.test(sessionId)) return null // not a uuid: Postgres would throw instead of finding nothing
  const [row] = await db.select({ s: interviewSessions })
    .from(interviewSessions)
    .innerJoin(conversations, eq(conversations.id, interviewSessions.conversationId))
    .where(and(eq(interviewSessions.id, sessionId), eq(conversations.stelaceUserId, userId)))
  return row?.s ?? null
}

// Messages written in one transaction share the same now(): explicit times keep them in order
const timestamps = (n: number) => { const t = Date.now(); return Array.from({ length: n }, (_, i) => new Date(t + i)) }

// Safe to run twice (answer + report retry at the same time): only one report is kept
async function finishInterview(s: Session) {
  const ctx = s.context as InterviewContext
  const { report, tokensIn, tokensOut } = await evaluate(String(ctx.offer.title ?? ''), await loadTranscript(s.conversationId))
  const [inserted] = await db.insert(interviewReports).values({ sessionId: s.id, ...report, tokensIn, tokensOut })
    .onConflictDoNothing({ target: interviewReports.sessionId }).returning()
  await db.update(interviewSessions).set({ phase: 'done', endedAt: new Date() })
    .where(and(eq(interviewSessions.id, s.id), eq(interviewSessions.phase, 'feedback')))
  if (inserted) return inserted
  const [existing] = await db.select().from(interviewReports).where(eq(interviewReports.sessionId, s.id))
  return existing
}

// Quota, then the offer: null when an error response was already sent
async function prepareInterview(req: Request, res: Response): Promise<InterviewContext | null> {
  const userId = req.user!.id, token = req.token!
  const offerId = String(req.body?.offerId ?? '')
  if (!offerId.startsWith('ast_')) { res.status(400).json({ error: 'invalid_offer_id' }); return null }

  const quota = await getQuota(userId)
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

  return { offer: compactOffer(asset), resume: await loadResume(userId, token) }
}

// one start at a time per user, then re-count: two parallel starts can't both take the last slot
async function createSession(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0], userId: string, offerId: string, context: InterviewContext,
) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`)
  if ((await getQuota(userId, tx)).remaining === 0) return null
  const [conv] = await tx.insert(conversations).values({ stelaceUserId: userId, mode: 'interview' }).returning()
  const [s] = await tx.insert(interviewSessions).values({
    conversationId: conv.id, stelaceOfferId: offerId, phase: 'questions',
    questionIndex: 1, maxQuestions: TOTAL_QUESTIONS, context,
  }).returning()
  return s
}

// ---- routes ----
interviews.get('/quota', async (req, res) => {
  try { res.json(await getQuota(req.user!.id)) }
  catch (e) { console.error('[interviews/quota]', e); res.status(500).json({ error: 'quota_failed' }) }
})

// start an interview
interviews.post('/', async (req, res) => {
  try {
    const userId = req.user!.id
    const context = await prepareInterview(req, res)
    if (!context) return

    // ask the AI BEFORE writing anything: if it fails, no quota is consumed
    const q = await nextQuestion(interviewerSystem(context, 1, TOTAL_QUESTIONS), [])

    const session = await db.transaction(async tx => {
      const s = await createSession(tx, userId, String(req.body.offerId), context)
      if (!s) return null
      await tx.insert(messages).values({
        conversationId: s.conversationId, role: 'assistant', content: q.text, tokensIn: q.tokensIn, tokensOut: q.tokensOut,
        createdAt: new Date(), // Node's clock like every later message, not Postgres' now(): keeps the order
      })
      return s
    })
    if (!session) return res.status(429).json({ error: 'weekly_limit_reached' })

    res.status(201).json({
      sessionId: session.id, question: q.text, index: 1, total: TOTAL_QUESTIONS,
      resumeUsed: context.resume.available,
    })
  } catch (e) {
    console.error('[interviews/start]', e)
    res.status(500).json({ error: 'interview_start_failed' })
  }
})

// start a live voice interview: the app sends its WebRTC offer and gets OpenAI's answer back
interviews.post('/voice', async (req, res) => {
  try {
    const userId = req.user!.id
    const sdp = String(req.body?.sdp ?? '')
    if (!sdp.startsWith('v=')) return res.status(400).json({ error: 'invalid_sdp' })
    const context = await prepareInterview(req, res)
    if (!context) return

    // the call is created BEFORE writing anything: if it fails, no quota is consumed
    const call = await createCall(sdp, voiceSession(context, TOTAL_QUESTIONS), userId)
    const session = await db.transaction(tx => createSession(tx, userId, String(req.body.offerId), context))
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

// answer the current question
interviews.post('/:id/answer', async (req, res) => {
  try {
    const s = await ownedSession(req.params.id, req.user!.id)
    if (!s) return res.status(404).json({ error: 'interview_not_found' })
    if (s.phase !== 'questions') return res.status(409).json({ error: 'interview_finished' })

    const answer = String(req.body?.answer ?? '').trim()
    if (!answer) return res.status(400).json({ error: 'empty_answer' })
    if (answer.length > 4000) return res.status(400).json({ error: 'answer_too_long' })

    // Optional `index` = the question being answered: a resend after a lost response is refused, not taken
    // as the answer to the next question
    const sentIndex = req.body?.index
    if (sentIndex != null && !Number.isInteger(sentIndex)) return res.status(400).json({ error: 'invalid_index' })
    if (sentIndex != null && sentIndex !== s.questionIndex) {
      return res.status(409).json({ error: 'already_answered', index: s.questionIndex })
    }

    const isLast = s.questionIndex >= s.maxQuestions
    const index = s.questionIndex + 1

    // ask the AI BEFORE writing anything: if it fails, the app can resend the same answer
    const q = isLast ? null : await nextQuestion(
      interviewerSystem(s.context as InterviewContext, index, s.maxQuestions),
      [...await loadTranscript(s.conversationId), { role: 'user', content: answer }],
    )

    // Only moves on if nobody else answered this question meanwhile (double tap, network retry)
    const claimed = await db.transaction(async tx => {
      const [row] = await tx.update(interviewSessions)
        .set(isLast ? { phase: 'feedback' } : { questionIndex: index })
        .where(and(
          eq(interviewSessions.id, s.id),
          eq(interviewSessions.phase, 'questions'),
          eq(interviewSessions.questionIndex, s.questionIndex),
        ))
        .returning({ id: interviewSessions.id })
      if (!row) return false

      const [tAnswer, tQuestion] = timestamps(2)
      await tx.insert(messages).values([
        { conversationId: s.conversationId, role: 'user', content: answer, createdAt: tAnswer },
        ...(q ? [{
          conversationId: s.conversationId, role: 'assistant' as const, content: q.text, createdAt: tQuestion,
          tokensIn: q.tokensIn, tokensOut: q.tokensOut,
        }] : []),
      ])
      return true
    })
    if (!claimed) return res.status(409).json({ error: 'already_answered' })

    if (q) return res.json({ done: false, question: q.text, index, total: s.maxQuestions })

    // last answer: evaluate. If it fails, the interview stays in "feedback" and GET /:id/report retries
    try {
      res.json({ done: true, report: await finishInterview({ ...s, phase: 'feedback' }) })
    } catch (e) {
      console.error('[interviews/evaluate]', e)
      res.status(502).json({ error: 'evaluation_failed', done: true })
    }
  } catch (e) {
    console.error('[interviews/answer]', e)
    res.status(500).json({ error: 'interview_answer_failed' })
  }
})

// get the report (retries evaluation if it failed the first time)
interviews.get('/:id/report', async (req, res) => {
  try {
    let s = await ownedSession(req.params.id, req.user!.id)
    if (!s) return res.status(404).json({ error: 'interview_not_found' })
    const [existing] = await db.select().from(interviewReports).where(eq(interviewReports.sessionId, s.id))
    if (existing) return res.json(existing)
    // voice call the app already left: end it, its last transcripts are saved before we read the phase
    if (s.phase === 'questions' && await endVoiceCall(s.id)) s = (await ownedSession(s.id, req.user!.id))!
    if (s.phase === 'feedback') return res.json(await finishInterview(s))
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
