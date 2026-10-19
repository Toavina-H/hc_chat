import { FakeListChatModel } from '@langchain/core/utils/testing'
import { SystemMessage, HumanMessage, AIMessage } from '@langchain/core/messages'
import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import type { LlmProvider } from './types'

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