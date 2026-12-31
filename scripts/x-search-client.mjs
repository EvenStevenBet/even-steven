// The ONLY place this job talks to X. Four read endpoints (recent search, full-archive search for the
// one-time backfill, credit balance, user lookup), one verb, app-only Bearer Token.
// No posting, replying, following, liking, messaging or DM reading; no user-context (OAuth 1.0a / OAuth 2 user) token.
// scripts/x-search.test.mjs fails if this file gains another endpoint, another verb, or any signing code.

const SEARCH_URL = 'https://api.x.com/2/tweets/search/recent'
const SEARCH_ALL_URL = 'https://api.x.com/2/tweets/search/all'
const CREDITS_URL = 'https://api.x.com/2/usage/credits'
const USERS_URL = 'https://api.x.com/2/users/by'

export function xSearch(token, fetchFn = fetch) {
  return async ({ query, maxResults, sinceId }) => {
    const u = new URL(SEARCH_URL)
    const params = {
      query, max_results: String(maxResults), expansions: 'author_id',
      'tweet.fields': 'created_at,author_id,referenced_tweets', 'user.fields': 'username',
    }
    if (sinceId) params.since_id = String(sinceId)
    u.search = new URLSearchParams(params)
    const res = await fetchFn(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) {
      let detail = ''
      try { const b = await res.json(); detail = [b.title, b.detail].filter(Boolean).join(' | ').slice(0, 200) } catch { /* not JSON */ }
      throw new Error(`X search answered ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    return res.json()
  }
}

/** Full-archive search, for the one-time backfill only (x-search-backfill.mjs). Same fields as recent search. */
export function xSearchAll(token, fetchFn = fetch) {
  return async ({ query, maxResults, startTime, nextToken }) => {
    const u = new URL(SEARCH_ALL_URL)
    const params = {
      query, max_results: String(maxResults), start_time: startTime, expansions: 'author_id',
      'tweet.fields': 'created_at,author_id,referenced_tweets', 'user.fields': 'username',
    }
    if (nextToken) params.next_token = nextToken
    u.search = new URLSearchParams(params)
    const res = await fetchFn(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) {
      let detail = ''
      try { const b = await res.json(); detail = [b.title, b.detail].filter(Boolean).join(' | ').slice(0, 200) } catch { /* not JSON */ }
      throw new Error(`X full-archive search answered ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    return res.json()
  }
}

/** The pay-per-use credit balance in USD. Used to report actual cost; throws if it cannot be read. */
export function xCredits(token, fetchFn = fetch) {
  return async () => {
    const res = await fetchFn(new URL(CREDITS_URL), { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`X credit balance answered ${res.status}`)
    const n = (await res.json())?.data?.total_balance
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('X credit balance response has no total_balance')
    return n
  }
}

/** Public profiles for up to 100 usernames: the website and bio links the email finder reads. */
export function xUsers(token, fetchFn = fetch) {
  return async usernames => {
    const u = new URL(USERS_URL)
    u.search = new URLSearchParams({ usernames: usernames.join(','), 'user.fields': 'url,entities' })
    const res = await fetchFn(u, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`X user lookup answered ${res.status}`)
    return res.json()
  }
}
