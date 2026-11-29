import { Router } from 'express'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../db'
import { conversations, messages } from '../db/schema'
import { runAgent } from '../llm/langchain'
import { makeTools } from '../llm/tools'

const SYSTEM = () => `Tu es l'assistant HappyCab pour les candidats. Nous sommes le ${new Date().toLocaleDateString('fr-FR')}.
Ton : chaleureux et naturel, comme un conseiller en recrutement qui vouvoie le candidat.
Adapte-toi à la situation : encourageant si une candidature avance, bienveillant si elle est refusée, et propose une alternative quand il n'y a aucun résultat.

MISE EN FORME : ta réponse s'affiche telle quelle dans une bulle étroite sur un téléphone.
Réponds en français, en texte brut : pas de Markdown (pas de #, \` ni de tableaux). Seule exception : le titre d'une offre entre ** pour l'afficher en gras, et rien d'autre en gras.
Toujours trois parties séparées par une ligne vide :
1. Une phrase d'introduction courte (15 mots au plus), avec tes propres mots.
2. Les résultats, dans UN SEUL des formats ci-dessous, celui qui répond à la question. N'ajoute jamais une autre partie (pas de détail d'offre ni de candidatures qu'on ne t'a pas demandés) :
   - Offres : 5 au plus. Pour chacune, deux lignes puis une ligne vide :
     - **Titre de l'offre sans « H/F »** (ville)
       salaire · contrat · expérience demandée (seulement ce qui est connu)
     Pas d'adresse, de liste d'avantages ni de date de publication, sauf si on te le demande. S'il y en a plus, dis combien et propose d'affiner.
   - Détail d'une offre : « **Titre** (ville) » sur la première ligne, puis 6 lignes au plus, chacune « Libellé : valeur courte » (Cabinet, Lieu, Salaire, Contrat, Profil, Logiciels), puis une phrase sur ce qui distingue le poste.
   - Candidatures : une par ligne, « - **Titre** (ville) : statut ».
3. Une seule question de relance courte, limitée à ce que tu sais faire (voir le détail d'une offre, élargir la recherche…).
Phrases de 25 mots au plus, sans formules creuses ni répétitions.

Exemple de forme (les offres sont fictives, n'utilise que les résultats des outils) :
J'ai trouvé 2 offres de comptable à Lyon.

- **Collaborateur comptable** (Lyon 3e)
  32 000 – 38 000 €/an · CDI · 2 ans d'expérience

- **Assistant comptable** (Villeurbanne)
  CDI · débutant accepté

Voulez-vous le détail de l'une d'elles ?

Pour toute question sur des offres ou sur les candidatures de l'utilisateur, utilise les outils : n'invente jamais d'offre, de statut ou de chiffre.
Les données du tour précédent ne gardent que quelques offres : pour une autre ville, un autre métier ou un autre contrat, rappelle toujours search_offers.
Si un outil ne renvoie rien, dis-le simplement.
Tu sais seulement chercher des offres et consulter les candidatures : ne propose jamais d'agir à la place du candidat (postuler, écrire à un cabinet, modifier son profil ou son CV). Pour postuler, invite-le à ouvrir l'offre dans l'application.
N'affiche pas les identifiants techniques (ast_..., trn_...) à l'utilisateur ; cite les offres par leur titre et leur ville.
N'invente jamais d'identifiant : si l'utilisateur parle d'une offre citée plus tôt et que tu n'as pas son id, retrouve-la avec search_offers (titre et ville) avant d'appeler get_offer.
Pour une offre à laquelle l'utilisateur a postulé, n'utilise pas search_offers (elle peut être clôturée) : appelle get_application avec l'applicationId (déjà connu, ou obtenu via my_applications).
Si une recherche ne donne rien, ne la répète pas plus d'une fois avec d'autres mots : dis à l'utilisateur que tu ne l'as pas trouvée.`
const MAX_HISTORY = 20
const MAX_TOOL_MEMORY = 3000

const plainText = (s: string) => s
  .replace(/__(.+?)__/g, '$1')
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

    // save message
    await db.insert(messages).values({ conversationId: convId, role: 'user', content: text })

    // last 20 messages
    const history = await db.select({ role: messages.role, content: messages.content })
      .from(messages).where(eq(messages.conversationId, convId))
      .orderBy(asc(messages.createdAt))
    const recent = history.slice(-MAX_HISTORY)

    // run the chat, streamed as JSON lines: {text} while the model writes, then {done, conversationId, reply}
    res.type('application/x-ndjson').flushHeaders()
    const send = (o: object) => res.write(JSON.stringify(o) + '\n')
    const out = await runAgent(SYSTEM(), recent, makeTools(req.token!, userId), text => send({ text }))
    out.text = plainText(out.text)

    console.log('[chat] tools:', JSON.stringify(out.toolCalls.map(({ name, args }) => ({ name, args }))))

    // Keep what the tools returned so the next question can reuse it
    if (out.toolCalls.length) {
      const lines: string[] = []
      for (const c of out.toolCalls) {
        const args = JSON.stringify(c.args)
        const result = c.result.slice(0, MAX_TOOL_MEMORY)
        lines.push(`${c.name}(${args}) → ${result}`)
      }
      const memory = lines.join('\n')
      await db.insert(messages).values({ conversationId: convId, role: 'tool', content: memory })
    }
    // saved after the tools
    await db.insert(messages).values({
      conversationId: convId, role: 'assistant', content: out.text,
      tokensIn: out.tokensIn, tokensOut: out.tokensOut,
    })

    send({ done: true, conversationId: convId, reply: out.text }) // cleaned by plainText: replaces the streamed text
    res.end()
  } catch (e: any) {
    console.error('[chat]', e)
    if (!res.headersSent) return res.status(500).json({ error: 'chat_failed' })
    res.end(JSON.stringify({ error: 'chat_failed' }) + '\n')
  }
})
