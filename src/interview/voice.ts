import { createHash } from 'node:crypto'
import OpenAI from 'openai'
import { OpenAIRealtimeWS } from 'openai/realtime/ws'
import type { RealtimeSessionCreateRequest } from 'openai/resources/realtime/realtime'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../db'
import { interviewSessions, messages } from '../db/schema'
import { voiceInterviewerSystem, VOICE_WRAP_UP, type InterviewContext } from './prompts'

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

export const VOICE_MAX_MINUTES = Number(process.env.VOICE_MAX_MINUTES ?? 15)
const WRAP_UP_GRACE_MS = 60_000     // after the wrap-up request, hang up anyway
const END_GRACE_MS = 20_000         // after end_interview, time left for the goodbye to be heard

export function voiceSession(ctx: InterviewContext, total: number): RealtimeSessionCreateRequest {
  return {
    type: 'realtime',
    model: process.env.REALTIME_MODEL ?? 'gpt-realtime',
    instructions: voiceInterviewerSystem(ctx, total),
    output_modalities: ['audio'], 
    audio: {
      input: {
        transcription: { model: 'gpt-4o-mini-transcribe', language: 'fr' }, // saved for the report
        noise_reduction: { type: 'near_field' },
        // low eagerness, a candidate thinking in silence is not cut off
        turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
      },
      output: { voice: process.env.REALTIME_VOICE ?? 'marin' },
    },
    tools: [{
      type: 'function',
      name: 'end_interview',
      description: 'Termine l’entretien, une fois les remerciements dits au candidat.',
      parameters: { type: 'object', properties: {} },
    }],
    tool_choice: 'auto',
  }
}

export async function createCall(sdp: string, session: RealtimeSessionCreateRequest, userId: string) {
  const res = await openai.realtime.calls.create({ sdp, session }, {
    headers: { 'OpenAI-Safety-Identifier': createHash('sha256').update(userId).digest('hex') },
  })
  const callId = res.headers.get('location')?.split('/').pop()
  if (!callId) throw new Error('missing_call_id')
  return { sdp: await res.text(), callId }
}

export const hangUp = (callId: string) => openai.realtime.calls.hangup(callId).catch(() => {}) // already ended: fine

// Calls running in this process. OpenAI may take a while to notice the app left, so the report route
// ends the call itself instead of answering "not finished"
const liveCalls = new Map<string, { hangUp: () => void; close: () => void; ended: Promise<void> }>()

const settles = (p: Promise<void>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))])

// A call is over: evaluate it if the candidate answered at least once, otherwise there is nothing to evaluate
export async function settleSession(sessionId: string, conversationId: string) {
  const [{ answers }] = await db.select({ answers: sql<number>`count(*)::int` }).from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'user')))
  await db.update(interviewSessions)
    .set(answers > 0 ? { phase: 'feedback' } : { phase: 'done', endedAt: sql`now()` })
    .where(and(eq(interviewSessions.id, sessionId), eq(interviewSessions.phase, 'questions')))
}

// true if the call was live here: the session's phase is up to date once this resolves
export async function endVoiceCall(sessionId: string) {
  const call = liveCalls.get(sessionId)
  if (!call) return false
  call.hangUp()
  // OpenAI closes our listener once the call is over, after the last transcripts. When the phone vanished
  // (network cut) it may never do so: close the listener ourselves, which settles the session
  if (!await settles(call.ended, 3_000)) { call.close(); await settles(call.ended, 3_000) }
  return true
}

// Listens to the call from the server: makes the AI speak first, saves the transcript, enforces the time limit,
// and moves the session to "feedback" when the call ends so GET /:id/report can evaluate it
export function attachSideband(sessionId: string, conversationId: string, callId: string) {
  const rt = new OpenAIRealtimeWS({ callID: callId }, openai)
  const startedAt = Date.now()
  const order = new Map<string, number>() // item id → position in the conversation
  // DB writes one after the other: the final phase update must come after every transcript
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = (fn: () => Promise<unknown>) => { queue = queue.then(fn).catch(e => console.error('[voice/sideband]', sessionId, e)) }

  // Transcripts complete out of order (the candidate's arrives after the AI started answering):
  // the item's position sets the timestamp, so the transcript reads in speaking order
  const save = (itemId: string, role: 'user' | 'assistant', content: string) => {
    const text = content.trim()
    if (!text) return
    const at = new Date(startedAt + (order.get(itemId) ?? order.size))
    console.log('[voice]', sessionId.slice(0, 8), role === 'user' ? 'candidate' : 'recruiter', `${text.length} chars`)
    enqueue(() => db.insert(messages).values({ conversationId, role, content: text, createdAt: at }))
  }

  let markEnded = () => {}
  const close = () => rt.socket.terminate() // fires 'close' at once, even if OpenAI no longer answers
  liveCalls.set(sessionId, { hangUp: () => hangUp(callId), close, ended: new Promise(resolve => { markEnded = resolve }) })

  const timers: NodeJS.Timeout[] = []
  const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms))
  // hang up, then close the listener if OpenAI didn't (timers are cleared once it closes)
  const forceEnd = () => { hangUp(callId); later(5_000, close) }

  rt.socket.on('open', () => { // the recruiter greets first
    console.log('[voice]', sessionId.slice(0, 8), 'listener open')
    rt.send({ type: 'response.create' })
  })
  later(VOICE_MAX_MINUTES * 60_000, () => {
    rt.send({ type: 'response.create', response: { instructions: VOICE_WRAP_UP } })
    later(WRAP_UP_GRACE_MS, forceEnd)
  })

  rt.on('conversation.item.added', e => { if (!order.has(e.item.id!)) order.set(e.item.id!, order.size) })
  rt.on('conversation.item.input_audio_transcription.completed', e => save(e.item_id, 'user', e.transcript))
  rt.on('response.output_audio_transcript.done', e => save(e.item_id, 'assistant', e.transcript))
  rt.on('response.function_call_arguments.done', e => {
    if (e.name !== 'end_interview') return
    // no more listening: a noise would cut the goodbye, and the app would hang up before it is heard
    rt.send({ type: 'session.update', session: { type: 'realtime', audio: { input: { turn_detection: null } } } })
    // the app hangs up once the goodbye is played; this is the fallback if it doesn't
    later(END_GRACE_MS, forceEnd)
  })
  rt.on('error', e => console.error('[voice/sideband]', sessionId, e.message))
  rt.on('conversation.item.input_audio_transcription.failed', e =>
    console.error('[voice/sideband]', sessionId, 'transcription failed:', e.error?.message))

  rt.socket.on('close', code => {
    console.log('[voice]', sessionId.slice(0, 8), 'listener closed', code)
    timers.forEach(clearTimeout)
    hangUp(callId) // the listener died while the call goes on: no transcript, no time limit, so end it
    enqueue(() => settleSession(sessionId, conversationId)) // queued after every transcript write
    enqueue(async () => { liveCalls.delete(sessionId); markEnded() })
  })
}
