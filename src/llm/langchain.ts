import { FakeListChatModel } from '@langchain/core/utils/testing'
import { SystemMessage, HumanMessage, AIMessage, AIMessageChunk, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { StructuredToolInterface } from '@langchain/core/tools'
import type { ChatMessage, LlmProvider } from './types'

async function makeModel(temperature: number, effort: 'minimal' | 'low' | 'medium'): Promise<BaseChatModel> {
  const provider = process.env.LLM_PROVIDER ?? 'fake'
  const model = process.env.LLM_MODEL!

  switch (provider) {
    case 'groq': {
      const { ChatGroq } = await import('@langchain/groq')
      return new ChatGroq({ apiKey: process.env.GROQ_API_KEY, model, temperature })
    }
    case 'openai': {
      const { ChatOpenAI } = await import('@langchain/openai')
      // reasoning models (gpt-5, o-series) only accept the default temperature: their effort sets speed vs care
      const reasoningModel = /^(gpt-5|o\d)/.test(model)
      return new ChatOpenAI({ apiKey: process.env.OPENAI_API_KEY, model, ...(reasoningModel ? { reasoning: { effort } } : { temperature }) })
    }
    default:
      return new FakeListChatModel({ responses: ['(fake) Bonjour, je suis l’assistant HappyCab.'] })
  }
}

export const model = await makeModel(0.3, 'minimal')  // chat: simple tool calls, the candidate waits for the answer
export const evaluatorModel = await makeModel(0, 'medium') // report: same interview → same scores, careful scoring
console.log(`[llm] provider=${process.env.LLM_PROVIDER ?? 'fake'} model=${process.env.LLM_MODEL ?? '-'}`)

const toLangchain = (m: ChatMessage): BaseMessage =>
  m.role === 'user' ? new HumanMessage(m.content)
  : m.role === 'assistant' ? new AIMessage(m.content)
  : new SystemMessage(`Données obtenues par tes outils au tour précédent (invisibles pour l'utilisateur) :\n${m.content}`)

export const langchainLlm: LlmProvider = {
  async chat(system, messages) {
    const res = await model.invoke([new SystemMessage(system), ...messages.map(toLangchain)])
    return {
      text: typeof res.content === 'string' ? res.content : JSON.stringify(res.content),
      tokensIn: res.usage_metadata?.input_tokens ?? 0,
      tokensOut: res.usage_metadata?.output_tokens ?? 0,
    }
  },
} 

const MAX_STEPS = 5
type ToolCall = { name: string; args: unknown; result: string }
const contentText = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c))

// onText receives the answer piece by piece while the model writes it
export async function runAgent(system: string, messages: ChatMessage[], tools: StructuredToolInterface[], onText?: (text: string) => void) {
  if (!model.bindTools) {
    const r = await langchainLlm.chat(system, messages)
    return { ...r, toolCalls: [] as ToolCall[] }
  }

  const bound = model.bindTools(tools)
  const convo: BaseMessage[] = [new SystemMessage(system), ...messages.map(toLangchain)]
  let tokensIn = 0, tokensOut = 0
  const toolCalls: ToolCall[] = []

  for (let step = 0; step < MAX_STEPS; step++) {
    let ai = new AIMessageChunk('')
    for await (const chunk of await bound.stream(convo)) {
      ai = ai.concat(chunk)
      if (typeof chunk.content === 'string' && chunk.content) onText?.(chunk.content)
    }
    tokensIn += ai.usage_metadata?.input_tokens ?? 0
    tokensOut += ai.usage_metadata?.output_tokens ?? 0
    convo.push(ai)

    if (!ai.tool_calls?.length) { // no tool requested → final answer
      return { text: contentText(ai.content), tokensIn, tokensOut, toolCalls }
    }

    const calls = ai.tool_calls
    const results = await Promise.all(calls.map(async call => { // run the requested tools at the same time
      const t = tools.find(t => t.name === call.name)
      try {
        return t ? String(await t.invoke(call.args)) : JSON.stringify({ error: 'unknown_tool' })
      } catch (e: any) {
        return JSON.stringify({ error: 'tool_failed', detail: e?.message })
      }
    }))
    
    calls.forEach((call, i) => {
      toolCalls.push({ name: call.name, args: call.args, result: results[i] })
      convo.push(new ToolMessage({ content: results[i], tool_call_id: call.id! }))
    })
  }

  return { text: 'Désolé, je n’ai pas pu terminer la recherche. Pouvez-vous reformuler ?', tokensIn, tokensOut, toolCalls }
}