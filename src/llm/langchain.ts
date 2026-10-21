import { FakeListChatModel } from '@langchain/core/utils/testing'
import { SystemMessage, HumanMessage, AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { StructuredToolInterface } from '@langchain/core/tools'
import type { ChatMessage, LlmProvider } from './types'

async function makeModel(): Promise<BaseChatModel> {
  const provider = process.env.LLM_PROVIDER ?? 'fake'
  const model = process.env.LLM_MODEL!
  const temperature = 0.3

  switch (provider) {
    case 'groq': {
      const { ChatGroq } = await import('@langchain/groq')
      return new ChatGroq({ apiKey: process.env.GROQ_API_KEY, model, temperature })
    }
    case 'openai': {
      const { ChatOpenAI } = await import('@langchain/openai')
      return new ChatOpenAI({ apiKey: process.env.OPENAI_API_KEY, model, temperature })
    }
    default:
      return new FakeListChatModel({ responses: ['(fake) Bonjour, je suis l’assistant HappyCab.'] })
  }
}

const model = await makeModel()   // top-level await: works since package.json has type=module
console.log(`[llm] provider=${process.env.LLM_PROVIDER ?? 'fake'} model=${process.env.LLM_MODEL ?? '-'}`)

export const langchainLlm: LlmProvider = {
  async chat(system, messages) {
    const res = await model.invoke([
      new SystemMessage(system),
      ...messages.map(m => (m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content))),
    ])
    return {
      text: typeof res.content === 'string' ? res.content : JSON.stringify(res.content),
      tokensIn: res.usage_metadata?.input_tokens ?? 0,
      tokensOut: res.usage_metadata?.output_tokens ?? 0,
    }
  },
} 

const MAX_STEPS = 5
const contentText = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c))

export async function runAgent(system: string, messages: ChatMessage[], tools: StructuredToolInterface[]) {
  if (!model.bindTools) {                                  // fake model: no tool support
    const r = await langchainLlm.chat(system, messages)
    return { ...r, toolCalls: [] as { name: string; args: unknown }[] }
  }

  const bound = model.bindTools(tools)
  const convo: BaseMessage[] = [
    new SystemMessage(system),
    ...messages.map(m => (m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content))),
  ]
  let tokensIn = 0, tokensOut = 0
  const toolCalls: { name: string; args: unknown }[] = []

  for (let step = 0; step < MAX_STEPS; step++) {
    const ai = await bound.invoke(convo)
    tokensIn += ai.usage_metadata?.input_tokens ?? 0
    tokensOut += ai.usage_metadata?.output_tokens ?? 0
    convo.push(ai)

    if (!ai.tool_calls?.length) { // no tool requested → final answer
      return { text: contentText(ai.content), tokensIn, tokensOut, toolCalls }
    }

    for (const call of ai.tool_calls) { // run each requested tool
      toolCalls.push({ name: call.name, args: call.args })
      const t = tools.find(t => t.name === call.name)
      let result: string
      try {
        result = t ? String(await t.invoke(call.args)) : JSON.stringify({ error: 'unknown_tool' })
      } catch (e: any) {
        result = JSON.stringify({ error: 'tool_failed', detail: e?.message })
      }
      convo.push(new ToolMessage({ content: result, tool_call_id: call.id! }))
    }
  }

  return { text: 'Désolé, je n’ai pas pu terminer la recherche. Pouvez-vous reformuler ?', tokensIn, tokensOut, toolCalls }
}