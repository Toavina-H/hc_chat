import { z } from 'zod'
import { SystemMessage, HumanMessage, type AIMessageChunk } from '@langchain/core/messages'
import { evaluatorModel } from './langchain'
import { EVALUATOR_SYSTEM, evaluatorInput, type InterviewContext } from '../interview/prompts'
import type { ChatMessage } from './types'

// coerce: a "4" from the model is accepted as 4 instead of failing the whole report
const score = z.coerce.number().int().min(1).max(5)

// No .max() on the lists: one extra item would reject the whole report, they are trimmed after instead
const ReportSchema = z.object({
  scores: z.object({
    communication: score, motivation: score, adequation: score, clarte: score,
    coherenceCv: score.nullable().describe('null s’il n’y a pas de CV'),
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

export async function evaluate(ctx: InterviewContext, transcript: ChatMessage[]) {
  const lines = transcript
    .map(m => `${m.role === 'assistant' ? 'RECRUTEUR' : 'CANDIDAT'} : ${m.content}`)
    .join('\n')
  // includeRaw: keeps the raw reply for its token usage. A parsing failure then gives parsed = null, not an error
  const evaluator = evaluatorModel.withStructuredOutput(ReportSchema, { name: 'interview_report', includeRaw: true })
  const out = await evaluator.invoke([
    new SystemMessage(EVALUATOR_SYSTEM),
    new HumanMessage(evaluatorInput(ctx, lines)),
  ])
  const raw = out.raw
  const parsed = out.parsed as Report | null // typed from zod's input (unknown for coerce); zod already validated it
  if (!parsed) throw new Error('invalid_report')

  const usage = (raw as AIMessageChunk).usage_metadata
  // no CV: nothing to compare the answers with, whatever the model returned
  const scores = { ...parsed.scores, coherenceCv: ctx.resume?.available ? parsed.scores.coherenceCv : null }
  return {
    report: { ...parsed, scores, strengths: parsed.strengths.slice(0, 5), improvements: parsed.improvements.slice(0, 5) },
    tokensIn: usage?.input_tokens ?? 0,
    tokensOut: usage?.output_tokens ?? 0,
  }
}
