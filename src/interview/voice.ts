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
const WRAP_UP_GRACE_MS = 60_000     // after the wrap-up request, hang up
const END_GRACE_MS = 20_000         // after end_interview, time left for the goodbye to be heard

export function voiceSession(ctx: InterviewContext, total: number): RealtimeSessionCreateRequest {
  return {
    type: 'realtime',
    model: process.env.REALTIME_MODEL ?? 'gpt-realtime',
    instructions: voiceInterviewerSystem(ctx, total),
    output_modalities: ['audio'], 
    audio: {
      input: {
        transcription: { model: 'gpt-4o-mini-transcribe', language: 'fr' },
        noise_reduction: { type: 'far_field' }, // the phone is on loudspeaker, away from the mouth
        turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
      },
      output: { voice: process.env.REALTIME_VOICE ?? 'marin' },
    },
    tools: [{
      type: 'function',
      name: 'end_interview',
      description: 'Termine l’entretien, une fois les remerciements dits au candidat. Jamais dans une réponse qui pose une question.',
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

export const hangUp = (callId: string) => openai.realtime.calls.hangup(callId).catch(() => {})

const liveCalls = new Map<string, { hangUp: () => void; close: () => void; ended: Promise<void> }>()

const settles = (p: Promise<void>, ms: number) =>
  Promise.race([p.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))])

// A call is over, evaluate it (mibata to feedback)
export async function settleSession(sessionId: string, conversationId: string) {
  const [{ answers }] = await db.select({ answers: sql<number>`count(*)::int` }).from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'user')))
  await db.update(interviewSessions)
    .set(answers > 0 ? { phase: 'feedback' } : { phase: 'done', endedAt: sql`now()` })
    .where(and(eq(interviewSessions.id, sessionId), eq(interviewSessions.phase, 'questions')))
}

// true if the call was live here
export async function endVoiceCall(sessionId: string) {
  const call = liveCalls.get(sessionId)
  if (!call) return false
  call.hangUp()
  // close the call if the app encountered any issue and didn't hang up
  if (!await settles(call.ended, 3_000)) { call.close(); await settles(call.ended, 3_000) }
  return true
}

export function attachSideband(sessionId: string, conversationId: string, callId: string) {
  const rt = new OpenAIRealtimeWS({ callID: callId }, openai)
  const startedAt = Date.now()
  const order = new Map<string, number>()
  // DB writes one after the other
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = (fn: () => Promise<unknown>) => { queue = queue.then(fn).catch(e => console.error('[voice/sideband]', sessionId, e)) }

  const save = (itemId: string, role: 'user' | 'assistant', content: string) => {
    const text = content.trim()
    if (!text) return
    const at = new Date(startedAt + (order.get(itemId) ?? order.size))
    enqueue(() => db.insert(messages).values({ conversationId, role, content: text, createdAt: at }))
  }

  let markEnded = () => {}
  const close = () => rt.socket.terminate()
  liveCalls.set(sessionId, { hangUp: () => hangUp(callId), close, ended: new Promise(resolve => { markEnded = resolve }) })

  const timers: NodeJS.Timeout[] = []
  const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms))
  // hang up, then close the listener if OpenAI didn't
  const forceEnd = () => { hangUp(callId); later(5_000, close) }

  rt.socket.on('open', () => { // the recruiter speaks first
    rt.send({ type: 'response.create' })
  })
  later(VOICE_MAX_MINUTES * 60_000, () => {
    rt.send({ type: 'response.create', response: { instructions: VOICE_WRAP_UP } })
    later(WRAP_UP_GRACE_MS, forceEnd)
  })

  rt.on('conversation.item.added', e => { if (!order.has(e.item.id!)) order.set(e.item.id!, order.size) })
  rt.on('conversation.item.input_audio_transcription.completed', e => save(e.item_id, 'user', e.transcript))
  rt.on('response.output_audio_transcript.done', e => save(e.item_id, 'assistant', e.transcript))
  rt.on('response.done', e => {
    const out = e.response.output ?? []
    const end = out.find(i => i.type === 'function_call' && i.name === 'end_interview')
    if (end?.type !== 'function_call') return
    // a question and end_interview in the same answer: refused, the candidate answers first (the app checks the same)
    if (out.some(i => i.type === 'message' && i.role === 'assistant' && i.content?.some(c => c.transcript?.includes('?')))) {
      rt.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: end.call_id!,
        output: 'Refusé : le candidat n’a pas encore répondu à ta question. Attends sa réponse, remercie-le, puis rappelle end_interview.' } })
      return
    }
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
