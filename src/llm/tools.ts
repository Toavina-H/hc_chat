import { tool } from '@langchain/core/tools'
import { z } from 'zod'
import { stelace } from '../stelace'

export const OFFER_TYPE = 'typ_c3YRL1E1Ikh1kfndiIkh'
export const COMPANY_TYPE = 'typ_kvY7dVE1XR01kuTwiXR0' // spontaneous applications
const TRENDING_DAYS = 30

const ONGOING_STATUSES = ['new', 'restricted', 'custom', 'pending', 'meeting']

const STATUS_LABELS: Record<string, string> = {
  draft: 'Brouillon',
  new: 'Candidature envoyée',
  restricted: 'Candidature envoyée',
  custom: 'Candidature envoyée',
  pending: 'En cours d’examen',
  meeting: 'Entretien',
  recruited: 'Embauché',
  refused: 'Refusée',
  cancelled: 'Annulée',
}

type List<T> = { results: T[] }

// ---- helpers ----
const norm = (s: unknown) =>
  String(s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

const publishedAt = (a: any): string => {
  const p = a.platformData?.published
  return typeof p === 'string' ? p : a.createdDate
}

// Only this for fewer token consumption
export function compactOffer(a: any, contracts: Record<string, string> = {}) {
  return {
    id: a.id,
    title: a.name,
    contract: contracts[a.categoryId] ?? null,
    description: a.description ? String(a.description).slice(0, 800) : null,
    places: (a.locations ?? []).map((l: any) => l.formated ?? l.city),
    publishedAt: publishedAt(a),
    views: a.platformData?._analytics?.views ?? null,
    details: a.customAttributes ?? {},
  }
}

// Published offers are public and the same for every candidate: read without a user token.
// Page 1 gives the page count, the other pages are fetched at the same time (~2 s each)
async function fetchActiveOffers() {
  const page = (n: number) => stelace<List<any> & { nbPages: number }>(
    `/assets?assetTypeId=${OFFER_TYPE}&active=true&validated=true&orderBy=createdDate&order=desc&nbResultsPerPage=100&page=${n}`,
  )
  const first = await page(1)
  const rest = await Promise.all(Array.from({ length: first.nbPages - 1 }, (_, i) => page(i + 2)))
  return [first, ...rest].flatMap(r => r.results)
}

// Loaded when the server starts, then reloaded every 5 minutes in the background: no candidate waits for Stelace.
// A failed reload keeps the previous list, a failed first load is retried by the next search.
const OFFERS_RELOAD_MS = 5 * 60_000
let published: Promise<any[]> | null = null
function activeOffers() {
  published ??= fetchActiveOffers().catch(e => { published = null; throw e })
  return published
}
setInterval(() => fetchActiveOffers().then(
  list => { published = Promise.resolve(list) },
  e => console.error('[offers] reload failed, keeping the previous list:', e.message),
), OFFERS_RELOAD_MS).unref()

// The contract type
let contractNames: Promise<Record<string, string>> | null = null
function contracts() {
  contractNames ??= stelace<any[]>('/categories')
    .then(cs => Object.fromEntries(cs.map(c => [c.id, c.name])))
    .catch(e => { contractNames = null; throw e })
  return contractNames
}

Promise.all([activeOffers(), contracts()]).catch(e => console.error('[offers] first load failed:', e.message))

export function makeTools(token: string, userId: string) {
  const searchOffers = tool(
    async ({ keywords, contract, city, limit }) => {
      const [offers, names] = await Promise.all([activeOffers(), contracts()])

      // Every word must appear, in any order. Only its first 6 letters count: "comptable" also finds "comptabilité"
      const words = norm(keywords).split(/[^a-z0-9]+/).filter(w => w.length > 1).map(w => w.slice(0, 6))
      const c = norm(city)
      const k = norm(contract)
      const hits = offers.filter(a => {
        if (k && norm(names[a.categoryId]) !== k) return false
        const text = norm(`${a.name} ${a.description ?? ''} ${JSON.stringify(a.customAttributes ?? {})}`)
        return words.every(w => text.includes(w)) &&
          (!c || (a.locations ?? []).some((l: any) => norm(`${l.city} ${l.formated} ${l.postcode}`).includes(c)))
      })
      const inTitle = (a: any) => words.every(w => norm(a.name).includes(w))
      hits.sort((a, b) => Number(inTitle(b)) - Number(inTitle(a))) // offers with every word in their title first
      return JSON.stringify({ count: hits.length, offers: hits.slice(0, limit).map(a => compactOffer(a, names)) })
    },
    {
      name: 'search_offers',
      description: 'Cherche des offres d’emploi actives sur HappyCab par mots-clés, type de contrat et/ou ville.',
      schema: z.object({
        keywords: z.string().nullish().describe('Métier ou mots-clés, sans le type de contrat, ex: "chauffeur VTC"'),
        contract: z.string().nullish().describe('Type de contrat : CDI, CDD, Stage, Alternance, Apprentissage, Contrat Pro, Intérim ou Freelance'),
        city: z.string().nullish().describe('Ville ou code postal, ex: "Agen" ou "47000"'),
        limit: z.number().int().min(1).max(10).default(5),
      }),
    },
  )

  const getOffer = tool(
    async ({ offerId }) => {
      const [a, names] = await Promise.all([stelace<any>(`/assets/${offerId}`, token), contracts()])
      if (a.assetTypeId !== OFFER_TYPE) return JSON.stringify({ error: 'not_an_offer' })
      return JSON.stringify(compactOffer(a, names))
    },
    {
      name: 'get_offer',
      description: 'Récupère le détail d’une offre à partir de son id (ast_...).',
      schema: z.object({ offerId: z.string().describe('Id de l’offre, commence par ast_') }),
    },
  )

  const trendingOffers = tool(
    async ({ limit }) => {
      const since = Date.now() - TRENDING_DAYS * 86_400_000
      const [offers, names] = await Promise.all([activeOffers(), contracts()])
      const recent = offers
        .filter(a => new Date(publishedAt(a)).getTime() >= since)
        .sort((a, b) =>
          (b.platformData?._analytics?.views ?? 0) - (a.platformData?._analytics?.views ?? 0) ||
          new Date(publishedAt(b)).getTime() - new Date(publishedAt(a)).getTime(),
        )
      return JSON.stringify({ periodDays: TRENDING_DAYS, offers: recent.slice(0, limit).map(a => compactOffer(a, names)) })
    },
    {
      name: 'trending_offers',
      description: `Offres tendance : publiées ces ${TRENDING_DAYS} derniers jours, classées par nombre de vues.`,
      schema: z.object({ limit: z.number().int().min(1).max(10).default(5) }),
    },
  )

  const myApplications = tool(
    async ({ limit }) => {
      const res = await stelace<List<any>>(
        `/transactions?takerId=${userId}&assetTypeId=${OFFER_TYPE},${COMPANY_TYPE}&orderBy=createdDate&order=desc&nbResultsPerPage=${limit}`,
        token,
      )
      return JSON.stringify(res.results.map(t => {
        const spontaneous = t.assetTypeId === COMPANY_TYPE
        return {
          applicationId: t.id,
          spontaneous,
          offerId: spontaneous ? null : t.assetId,
          offerTitle: spontaneous ? 'Candidature spontanée' : t.assetSnapshot?.name ?? null,
          company: spontaneous ? t.assetSnapshot?.name ?? null : undefined,
          places: (t.assetSnapshot?.locations ?? []).map((l: any) => l.formated ?? l.city),
          statusLabel: STATUS_LABELS[t.status] ?? t.status,
          ongoing: ONGOING_STATUSES.includes(t.status),
          appliedAt: t.createdDate,
        }
      }))
    },
    {
      name: 'my_applications',
      description: 'Liste les candidatures de l’utilisateur connecté (sur des offres et spontanées), avec leur statut. ongoing=true : candidature en cours, en attente du recruteur.',
      schema: z.object({ limit: z.number().int().min(1).max(20).default(20) }),
    },
  )

  // Uses the offer as it was when the user applied, so it works even once the offer is closed
  const getApplication = tool(
    async ({ applicationId }) => {
      const t = await stelace<any>(`/transactions/${encodeURIComponent(applicationId)}`, token)
      if (t.takerId !== userId) return JSON.stringify({ error: 'not_your_application' })
      const spontaneous = t.assetTypeId === COMPANY_TYPE
      return JSON.stringify({
        applicationId: t.id,
        spontaneous,
        statusLabel: STATUS_LABELS[t.status] ?? t.status,
        ongoing: ONGOING_STATUSES.includes(t.status),
        appliedAt: t.createdDate,
        offer: t.assetSnapshot ? compactOffer(t.assetSnapshot) : null,
      })
    },
    {
      name: 'get_application',
      description: 'Détail d’une candidature de l’utilisateur et de l’offre telle qu’elle était au moment de postuler (fonctionne même si l’offre est clôturée).',
      schema: z.object({ applicationId: z.string().regex(/^trn_\w+$/).describe('Id de la candidature, commence par trn_') }),
    },
  )

  return [searchOffers, getOffer, trendingOffers, myApplications, getApplication]
}