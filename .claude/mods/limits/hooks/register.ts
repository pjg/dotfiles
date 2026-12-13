import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const TICK_MS = 60_000
const FETCH_EVERY_MS = 20 * 60_000
const MAX_WAIT_MS = 60 * 60_000

const USAGE_KEY = 'usage'
const NEXT_FETCH_KEY = 'nextFetchAt'
const WAIT_KEY = 'waitMs'
type Item = { label: string; percent: number }

type Stored = { items: Item[]; fetchedAt: number }

type Limit = {
  kind?: unknown
  percent?: unknown
  scope?: { model?: { display_name?: unknown } | null } | null
}

type Usage = { limits?: unknown }

const LABELS: Record<string, string> = { session: '5h', weekly_all: 'Week' }

function labelOf(limit: Limit): string | null {
  const model = limit.scope?.model?.display_name

  if (typeof model === 'string') {
    return model
  }

  return typeof limit.kind === 'string' ? (LABELS[limit.kind] ?? null) : null
}

export function itemsFromUsage(body: Usage): Item[] {
  if (!Array.isArray(body.limits)) {
    return []
  }

  const items: Item[] = []

  for (const limit of body.limits as Limit[]) {
    const label = labelOf(limit)

    if (label === null || typeof limit.percent !== 'number') {
      continue
    }

    items.push({ label, percent: limit.percent })
  }

  return items
}

function itemsFromRateLimits(limits: SessionRateLimit[]): Item[] {
  return limits.map(limit => ({
    label: limit.kind === 'five_hour' ? '5h' : 'Week',
    percent: limit.percentUsed,
  }))
}

export function nextWait(previousMs: number, retryAfter: string | undefined): number {
  const doubled = Math.min(Math.max(previousMs * 2, FETCH_EVERY_MS), MAX_WAIT_MS)
  const seconds = Number(retryAfter)

  return Number.isFinite(seconds) && seconds * 1000 > doubled ? seconds * 1000 : doubled
}

async function claimFetch($: EngineInterface, now: number): Promise<boolean> {
  const dueAt = await $.store.get(NEXT_FETCH_KEY)

  if (typeof dueAt === 'number' && now < dueAt) {
    return false
  }

  await $.store.set(NEXT_FETCH_KEY, now + FETCH_EVERY_MS)

  return true
}

async function fetchService($: EngineInterface, now: number) {
  const authorization = await $.session.authorize()
  const response =
    authorization === null
      ? null
      : await $.http
          .fetch(USAGE_URL, {
            auth: authorization.handle,
            headers: { 'anthropic-beta': 'oauth-2025-04-20' },
          })
          .catch(() => null)


  const items = response?.ok ? itemsFromUsage(JSON.parse(response.text) as Usage) : []

  if (items.length > 0) {
    const stored: Stored = { items, fetchedAt: now }
    await $.store.set(USAGE_KEY, stored)
    await $.store.set(WAIT_KEY, 0)

    return
  }

  const previous = await $.store.get(WAIT_KEY)
  const wait = nextWait(typeof previous === 'number' ? previous : 0, response?.headers['retry-after'])
  await $.store.set(WAIT_KEY, wait)
  await $.store.set(NEXT_FETCH_KEY, now + wait)
}

async function shownItems($: EngineInterface): Promise<Item[]> {
  const stored = (await $.store.get(USAGE_KEY)) as Stored | undefined

  if (stored !== undefined && stored.items.length > 0) {
    return stored.items
  }

  return itemsFromRateLimits((await $.session.usage()).rateLimits)
}

let lastLine: string | undefined

async function refresh($: EngineInterface) {
  try {
    const now = await $.clock.now()
    const isClaimed = await claimFetch($, now)

    if (isClaimed) {
      await fetchService($, now)
    }

    const line = (await shownItems($))
      .map(item => `${item.label} ${Math.round(item.percent)}%`)
      .join(' · ')

    lastLine = line === '' ? undefined : line
    $.ui.status(lastLine)
  } catch {
    // Keep the line as it is: the next tick tries again.
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)

    await refresh($)
    $.clock.every(TICK_MS, () => refresh($))

    return result
  })

  on('session.attach', async ($, e, next) => {
    const result = await next(e)

    $.ui.status(undefined)
    $.ui.status(lastLine)

    return result
  })
}
