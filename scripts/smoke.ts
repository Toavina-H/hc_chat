// scripts/smoke.ts
import { db, pool } from '../src/db'
import { conversations, messages } from '../src/db/schema'
import { eq } from 'drizzle-orm'

const [conv] = await db.insert(conversations)
  .values({ stelaceUserId: 'usr_test', mode: 'assistant' }).returning()
await db.insert(messages).values({ conversationId: conv.id, role: 'user', content: 'Bonjour' })
console.log(await db.select().from(messages).where(eq(messages.conversationId, conv.id)))
await pool.end()