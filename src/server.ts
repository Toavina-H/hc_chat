import 'dotenv/config'
import express from 'express'
import { auth } from './auth'
import { chat } from './routes/chat'
import { interviews } from './routes/interviews'

const x: number = 'oops'

const app = express()
app.use(express.json())

app.get('/health', (_req, res) => res.json({ ok: true }))
app.get('/me', auth, (req, res) => res.json({ id: req.user!.id }))
app.use('/chat', auth, chat)
app.use('/interviews', auth, interviews)

const port = Number(process.env.PORT ?? 3001)
app.listen(port, () => console.log(`hc-chat on :${port}`))