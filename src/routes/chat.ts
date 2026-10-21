import { Router } from 'express'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db'
import { conversations, messages } from '../db/schema'
import { runAgent } from '../llm/langchain'
import { makeTools } from '../llm/tools'

const SYSTEM = () => `Tu es l'assistant HappyCab pour les candidats. Nous sommes le ${new Date().toLocaleDateString('fr-FR')}.
Réponds en français, en texte brut : pas de Markdown (pas de **, #, \` ni de tableaux). Pour une liste, utilise des tirets simples.

Ton : chaleureux et naturel, comme un conseiller en recrutement qui vouvoie le candidat. Ne donne jamais les données brutes seules :
- commence par une phrase d'introduction adaptée à la question (une recherche, le détail d'une offre, un suivi de candidature…), formulée avec tes propres mots et différente d'une réponse à l'autre ;
- présente ensuite les résultats, avec un mot utile sur chacun si c'est pertinent (date de publication, popularité…) ;
- termine par une courte relance ou proposition (voir le détail d'une offre, élargir la recherche à une autre ville…).
Adapte-toi à la situation : encourageant si une candidature avance, bienveillant si elle est refusée, et propose une alternative quand il n'y a aucun résultat.
Reste bref : deux ou trois phrases autour des résultats suffisent, sans formules creuses ni répétitions.

Pour toute question sur des offres ou sur les candidatures de l'utilisateur, utilise les outils : n'invente jamais d'offre, de statut ou de chiffre.
Si un outil ne renvoie rien, dis-le simplement.
N'affiche pas les identifiants techniques (ast_..., trn_...) à l'utilisateur ; cite les offres par leur titre et leur ville.
N'invente jamais d'identifiant : si l'utilisateur parle d'une offre citée plus tôt et que tu n'as pas son id, retrouve-la avec search_offers (titre et ville) avant d'appeler get_offer.
Pour une offre à laquelle l'utilisateur a postulé, n'utilise pas search_offers (elle peut être clôturée) : appelle my_applications puis get_offer avec son offerId.
Si une recherche ne donne rien, ne la répète pas plus d'une fois avec d'autres mots : dis à l'utilisateur que tu ne l'as pas trouvée.`
const MAX_HISTORY = 20

const plainText = (s: string) => s
  .replace(/\*\*(.+?)\*\*|__(.+?)__/g, '$1$2')
  .replace(/^#{1,6}\s+/gm, '')
  .replace(/`([^`]*)`/g, '$1')
  .replace(/^\s*[*+]\s+/gm, '- ')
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

    const out = await runAgent(SYSTEM(), recent, makeTools(req.token!, userId))
    out.text = plainText(out.text)

    console.log('[chat] tools:', JSON.stringify(out.toolCalls))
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
