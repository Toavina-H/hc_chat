import { tool } from '@langchain/core/tools'
import { z } from 'zod'
import { stelace } from '../stelace'

export const OFFER_TYPE = 'typ_c3YRL1E1Ikh1kfndiIkh'
const COMPANY_TYPE = 'typ_kvY7dVE1XR01kuTwiXR0' // spontaneous applications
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
export function compactOffer(a: any) {
  return {
    id: a.id,
    title: a.name,
    description: a.description ? String(a.description).slice(0, 800) : null,
    places: (a.locations ?? []).map((l: any) => l.formated ?? l.city),
    publishedAt: publishedAt(a),
    views: a.platformData?._analytics?.views ?? null,
    details: a.customAttributes ?? {},
  }
}

async function activeOffers(token: string) {
  const res = await stelace<List<any>>(
    `/assets?assetTypeId=${OFFER_TYPE}&orderBy=createdDate&order=desc&nbResultsPerPage=100`,
    token,
  )
  return res.results.filter(a => a.active)
}

export function makeTools(token: string, userId: string) {
  const searchOffers = tool(
    async ({ keywords, city, limit }) => {
      const offers = await activeOffers(token)
      
      // Every word must appear, in any order
      const words = norm(keywords).split(/[^a-z0-9]+/).filter(w => w.length > 1)
      const c = norm(city)
      const hits = offers.filter(a => {
        const text = norm(`${a.name} ${a.description ?? ''} ${JSON.stringify(a.customAttributes ?? {})}`)
        return words.every(w => text.includes(w)) &&
          (!c || (a.locations ?? []).some((l: any) => norm(`${l.city} ${l.formated} ${l.postcode}`).includes(c)))
      })
      return JSON.stringify({ count: hits.length, offers: hits.slice(0, limit).map(compactOffer) })
    },
    {
      name: 'search_offers',
      description: 'Cherche des offres d’emploi actives sur HappyCab par mots-clés et/ou ville.',
      schema: z.object({
        keywords: z.string().nullish().describe('Métier ou mots-clés, ex: "chauffeur VTC"'),
        city: z.string().nullish().describe('Ville ou code postal, ex: "Agen" ou "47000"'),
        limit: z.number().int().min(1).max(10).default(5),
      }),
    },
  )

  const getOffer = tool(
    async ({ offerId }) => {
      const a = await stelace<any>(`/assets/${offerId}`, token)
      if (a.assetTypeId !== OFFER_TYPE) return JSON.stringify({ error: 'not_an_offer' })
      return JSON.stringify(compactOffer(a))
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
      const recent = (await activeOffers(token))
        .filter(a => new Date(publishedAt(a)).getTime() >= since)
        .sort((a, b) =>
          (b.platformData?._analytics?.views ?? 0) - (a.platformData?._analytics?.views ?? 0) ||
          new Date(publishedAt(b)).getTime() - new Date(publishedAt(a)).getTime(),
        )
      return JSON.stringify({ periodDays: TRENDING_DAYS, offers: recent.slice(0, limit).map(compactOffer) })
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