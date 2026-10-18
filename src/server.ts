// src/server.ts
import 'dotenv/config'
import express from 'express'
import { auth } from './auth'

const app = express()
app.use(express.json())

app.get('/health', (_req, res) => res.json({ ok: true }))
app.get('/me', auth, (req, res) => res.json({ id: req.user!.id }))

app.listen(Number(process.env.PORT ?? 3001), () => console.log('hc-chat on :3001'))