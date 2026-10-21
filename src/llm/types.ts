// 'tool' = data fetched by tools in an earlier turn, kept so follow-up questions can reuse it
export type ChatMessage = { role: 'user' | 'assistant' | 'tool'; content: string }
export type LlmResult = { text: string; tokensIn: number; tokensOut: number }

export interface LlmProvider {
  chat(system: string, messages: ChatMessage[]): Promise<LlmResult>
}