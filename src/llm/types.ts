export type ChatMessage = { role: 'user' | 'assistant'; content: string }
export type LlmResult = { text: string; tokensIn: number; tokensOut: number }

export interface LlmProvider {
  chat(system: string, messages: ChatMessage[]): Promise<LlmResult>
}