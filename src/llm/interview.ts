import { z } from 'zod'
import { SystemMessage, HumanMessage, AIMessage, type AIMessageChunk } from '@langchain/core/messages'
import { model, evaluatorModel } from './langchain'
import { EVALUATOR_SYSTEM } from '../interview/prompts'
import type { ChatMessage } from './types'

const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c))

// Reasoning models (Qwen, DeepSeek…) prefix their reply with <think>…</think>: never shown, never spoken
const spoken = (s: string) => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim()

export async function nextQuestion(system: string, transcript: ChatMessage[]) {
  const msgs = [
    new SystemMessage(system),
    ...transcript.map(m => (m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content))),
  ]
  if (transcript.length === 0) msgs.push(new HumanMessage('(Le candidat est prêt. Commence l’entretien.)'))
  const res = await model.invoke(msgs)
  const question = spoken(text(res.content))
  if (!question) throw new Error('empty_question') // thrown before anything is saved: the app can retry
  return {
    text: question,
    tokensIn: res.usage_metadata?.input_tokens ?? 0,
    tokensOut: res.usage_metadata?.output_tokens ?? 0,
  }
}

// coerce: a "4" from the model is accepted as 4 instead of failing the whole report
const score = z.coerce.number().int().min(1).max(5)

// No .max() on the lists: one extra item would reject the whole report, they are trimmed after instead
const ReportSchema = z.object({
  scores: z.object({
    communication: score, motivation: score, adequation: score, coherenceCv: score, clarte: score,
  }),
  strengths: z.array(z.string()).describe('3 à 5 points forts'),
  improvements: z.array(z.string()).describe('3 à 5 axes d’amélioration'),
  perQuestion: z.array(z.object({
    question: z.string(),
    feedback: z.string(),
    betterAnswer: z.string().describe('Exemple de meilleure réponse, 2-3 phrases'),
  })).describe('Une entrée par question, dans l’ordre'),
})
export type Report = z.infer<typeof ReportSchema>

export async function evaluate(offerTitle: string, transcript: ChatMessage[]) {
  const lines = transcript
    .map(m => `${m.role === 'assistant' ? 'RECRUTEUR' : 'CANDIDAT'} : ${m.content}`)
    .join('\n')
  // includeRaw: keeps the raw reply for its token usage. A parsing failure then gives parsed = null, not an error
  const evaluator = evaluatorModel.withStructuredOutput(ReportSchema, { name: 'interview_report', includeRaw: true })
  const out = await evaluator.invoke([
    new SystemMessage(EVALUATOR_SYSTEM),
    new HumanMessage(`Poste : ${offerTitle}\n\nTRANSCRIPTION :\n${lines}`),
  ])
  const raw = out.raw
  const parsed = out.parsed as Report | null // typed from zod's input (unknown for coerce); zod already validated it
  if (!parsed) throw new Error('invalid_report')

  const usage = (raw as AIMessageChunk).usage_metadata
  return {
    report: { ...parsed, strengths: parsed.strengths.slice(0, 5), improvements: parsed.improvements.slice(0, 5) },
    tokensIn: usage?.input_tokens ?? 0,
    tokensOut: usage?.output_tokens ?? 0,
  }
}
