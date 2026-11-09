  // src/db/schema.ts
  import {
    pgTable, pgEnum, uuid, text, integer, jsonb, timestamp, vector, index,
  } from 'drizzle-orm/pg-core'

  export const modeEnum = pgEnum('mode', ['assistant', 'interview'])
  export const roleEnum = pgEnum('role', ['user', 'assistant', 'tool'])
  export const phaseEnum = pgEnum('phase', ['intro', 'questions', 'feedback', 'done'])
  export const ratingEnum = pgEnum('rating', ['up', 'down'])

  const id = () => uuid('id').primaryKey().defaultRandom()
  const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

  export const conversations = pgTable('conversations', {
    id: id(),
    stelaceUserId: text('stelace_user_id').notNull(),
    mode: modeEnum('mode').notNull(),
    createdAt: createdAt(),
  }, t => [index('conversations_user_idx').on(t.stelaceUserId)])

  export const messages = pgTable('messages', {
    id: id(),
    conversationId: uuid('conversation_id').notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull(),
    content: text('content').notNull(),          // interview: transcript, never audio
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    createdAt: createdAt(),
  }, t => [index('messages_conversation_idx').on(t.conversationId, t.createdAt)])

  export const interviewSessions = pgTable('interview_sessions', {
    id: id(),
    conversationId: uuid('conversation_id').notNull().unique()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    stelaceOfferId: text('stelace_offer_id').notNull(),
    phase: phaseEnum('phase').notNull().default('intro'),
    questionIndex: integer('question_index').notNull().default(0),
    maxQuestions: integer('max_questions').notNull().default(6),
    context: jsonb('context').$type<Record<string, unknown>>(), // offer + redacted resume, frozen at start
    startedAt: createdAt(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  }, t => [index('interview_sessions_started_idx').on(t.startedAt)])

  export const interviewReports = pgTable('interview_reports', {
    id: id(),
    sessionId: uuid('session_id').notNull().unique()
      .references(() => interviewSessions.id, { onDelete: 'cascade' }),
    scores: jsonb('scores').$type<Record<string, number | null>>().notNull(), // coherenceCv null without a CV
    strengths: jsonb('strengths').$type<string[]>().notNull(),
    improvements: jsonb('improvements').$type<string[]>().notNull(),
    perQuestion: jsonb('per_question')
      .$type<{ question: string; feedback: string; betterAnswer?: string }[]>(),
    tokensIn: integer('tokens_in'),   // evaluation call, the biggest of the interview
    tokensOut: integer('tokens_out'),
    createdAt: createdAt(),
  })

  export const docChunks = pgTable('doc_chunks', {
    id: id(),
    source: text('source').notNull(),
    title: text('title'),
    content: text('content').notNull(),
    embedding: vector('embedding', { dimensions: 1536 }).notNull(), // OpenAI text-embedding-3-small
    createdAt: createdAt(),
  }, t => [index('doc_chunks_embedding_idx').using('hnsw', t.embedding.op('vector_cosine_ops'))])

  export const feedback = pgTable('feedback', {
    id: id(),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    reportId: uuid('report_id').references(() => interviewReports.id, { onDelete: 'cascade' }),
    rating: ratingEnum('rating').notNull(),
    comment: text('comment'),
    createdAt: createdAt(),
  })