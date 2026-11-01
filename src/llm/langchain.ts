import { FakeListChatModel } from '@langchain/core/utils/testing'
import { SystemMessage, HumanMessage, AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { StructuredToolInterface } from '@langchain/core/tools'
import type { ChatMessage, LlmProvider } from './types'

async function makeModel(temperature = 0.3): Promise<BaseChatModel> {
  const provider = process.env.LLM_PROVIDER ?? 'fake'
  const model = process.env.LLM_MODEL!

  switch (provider) {
    case 'groq': {
      const { ChatGroq } = await import('@langchain/groq')
      return new ChatGroq({ apiKey: process.env.GROQ_API_KEY, model, temperature })
    }
    case 'openai': {
      const { ChatOpenAI } = await import('@langchain/openai')
      // reasoning models (gpt-5, o-series) only accept the default temperature
      const fixedTemperature = /^(gpt-5|o\d)/.test(model)
      return new ChatOpenAI({ apiKey: process.env.OPENAI_API_KEY, model, ...(!fixedTemperature && { temperature }) })
    }
    default:
      return new FakeListChatModel({ responses: ['(fake) Bonjour, je suis l’assistant HappyCab.'] })
  }
}

export const model = await makeModel()   // top-level await: works since package.json has type=module
export const evaluatorModel = await makeModel(0) // same interview → same scores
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

export async function runAgent(system: string, messages: ChatMessage[], tools: StructuredToolInterface[]) {
  if (!model.bindTools) {                                  // fake model: no tool support
    const r = await langchainLlm.chat(system, messages)
    return { ...r, toolCalls: [] as ToolCall[] }
  }

  const bound = model.bindTools(tools)
  const convo: BaseMessage[] = [new SystemMessage(system), ...messages.map(toLangchain)]
  let tokensIn = 0, tokensOut = 0
  const toolCalls: ToolCall[] = []

  for (let step = 0; step < MAX_STEPS; step++) {
    const ai = await bound.invoke(convo)
    tokensIn += ai.usage_metadata?.input_tokens ?? 0
    tokensOut += ai.usage_metadata?.output_tokens ?? 0
    convo.push(ai)

    if (!ai.tool_calls?.length) { // no tool requested → final answer
      return { text: contentText(ai.content), tokensIn, tokensOut, toolCalls }
    }

    for (const call of ai.tool_calls) { // run each requested tool
      const t = tools.find(t => t.name === call.name)
      let result: string
      try {
        result = t ? String(await t.invoke(call.args)) : JSON.stringify({ error: 'unknown_tool' })
      } catch (e: any) {
        result = JSON.stringify({ error: 'tool_failed', detail: e?.message })
      }
      toolCalls.push({ name: call.name, args: call.args, result })
      convo.push(new ToolMessage({ content: result, tool_call_id: call.id! }))
    }
  }

  return { text: 'Désolé, je n’ai pas pu terminer la recherche. Pouvez-vous reformuler ?', tokensIn, tokensOut, toolCalls }
}