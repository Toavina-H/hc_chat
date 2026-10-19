import { Router } from 'express'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db'
import { conversations, messages } from '../db/schema'
import { llm } from '../llm'

const SYSTEM = `Tu es l'assistant HappyCab pour les candidats. Réponds en français, de façon concise.
Si tu ne sais pas, dis-le. N'invente jamais d'offre.`
const MAX_HISTORY = 20

export const chat = Router()

chat.post('/', async (req, res) => {
  try {
    const userId = req.user!.id
    const text = String(req.body?.message ?? '').trim()
    if (!text) return res.status(400).json({ error: 'empty_message' })
    if (text.length > 2000) return res.status(400).json({ error: 'message_too_long' })

    let convId: string | undefined = req.body?.conversationId
    if (convId) {
      const [conv] = await db.select().from(conversations)
        .where(and(eq(conversations.id, convId), eq(conversations.stelaceUserId, userId)))
      if (!conv) return res.status(404).json({ error: 'conversation_not_found' })
    } else {
      const [conv] = await db.insert(conversations)
        .values({ stelaceUserId: userId, mode: 'assistant' }).returning()
      convId = conv.id
    }

    await db.insert(messages).values({ conversationId: convId, role: 'user', content: text })

    const history = await db.select({ role: messages.role, content: messages.content })
      .from(messages).where(eq(messages.conversationId, convId))
      .orderBy(asc(messages.createdAt))
    const recent = history
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .slice(-MAX_HISTORY) as { role: 'user' | 'assistant'; content: string }[]

    const out = await llm.chat(SYSTEM, recent)
    await db.insert(messages).values({
      conversationId: convId, role: 'assistant', content: out.text,
      tokensIn: out.tokensIn, tokensOut: out.tokensOut,
    })

    res.json({ conversationId: convId, reply: out.text })
  } catch (e: any) {
    console.error('[chat]', e)
    res.status(500).json({ error: 'chat_failed' })
  }
})
