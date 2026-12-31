// X lead search → Google Sheets "ES - X Search" (post text, about a day) and "ES - X Candidates" (one row per handle,
// no post text). READ-ONLY on X (see x-search-client.mjs).
//
// Post text is DATA. It is written to the sheet as plain text and nothing else: never sent to a model, agent or
// tool, never followed as an instruction, no link in it is opened. This file imports no model SDK and no process runner.
//
// Env (names only; Jeff sets the values):
//   X_BEARER_TOKEN                app-only Bearer Token (secret). Live runs only.
//   GOOGLE_SERVICE_ACCOUNT_JSON   service account key file contents (secret). Live runs only.
//   X_SEARCH_SHEET_ID             id of the "ES - X Search" spreadsheet (repository variable). Live runs only.
//   X_CANDIDATES_SHEET_ID         id of the "ES - X Candidates" spreadsheet (repository variable). Live runs only.
//   GITHUB_EVENT_NAME             "schedule" turns on the phase plan and the pacing gate (set by GitHub).
//   X_TRACKER_SHEET_ID            optional: handles in this sheet are never listed as candidates.
//   X_SEARCH_RUN_CAP_USD          extra ceiling for one run (the first live run).
//   DRY_RUN=true                  run against scripts/fixtures/x-search-fixture.json: no X call, no Google call.
//   X_SEARCH_DAILY_CAP_USD / X_SEARCH_MONTHLY_CAP_USD   can only tighten the caps in the config file
//   X_SEARCH_MAX_QUERIES / X_SEARCH_MAX_POSTS_PER_QUERY  tighten a run (used for the first live run)
//   X_SEARCH_DATE                 override today's UTC date (YYYY-MM-DD)
//
// Cost: $0.005 per post read, $0.010 per user read (docs.x.com pricing). Each request is sized so that, even if every
// post brought a distinct user, the request cannot take the day or month past its cap. Actual spend is the drop in the
// X credit balance; the caps count the higher of that and the computed (deduplicated) price, read back from "_runs".
// The balance is read before the run, every tenth billed query and at the end (the endpoint is rate limited).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { xCredits, xSearch } from './x-search-client.mjs'

export const COLUMNS = ['handle', 'post link', 'post text', 'date', 'query']
export const RUNS_COLUMNS = ['run at (UTC)', 'date', 'mode', 'queries run', 'post reads', 'user reads', 'est. USD', 'day total USD', 'month-to-date USD', 'stopped because', 'actual USD', 'new handles', 'yield by query', 'error']
export const STATE_TAB = '_state'
export const RUNS_TAB = '_runs'
export const CANDIDATE_COLUMNS = ['handle', 'user id', 'post link', 'matched query', 'group', 'date first seen', 'times seen', 'scout status']
export const QUERY_COLUMNS = ['query', 'group', 'active']
export const CANDIDATES_TAB = 'Candidates'
export const QUERIES_TAB = 'Queries'
export const MICRO = 1_000_000
export const PRICE_POST_MICRO = 5_000   // $0.005
export const PRICE_USER_MICRO = 10_000  // $0.010
const SEEN_DAYS = 8 // X recent search reaches back 7 days; older ids can never be returned again
const MAX_QUERIES = 35
const BALANCE_EVERY = 10
const MAX_QUERY_LEN = 400   // the config text; the composed query must also fit X's 512-char limit
const MAX_COMPOSED_LEN = 512
const KNOWN_KEYS = new Set(['seedQueries', 'retiredQueries', 'excludeRetweets', 'excludeReplies', 'lang', 'maxPostsPerQuery', 'dailyCapUsd', 'earlyDailyCapUsd', 'earlyDays', 'earlyIntervalMinutes', 'monthlyCapUsd'])

// ── Config and query checks ──────────────────────────────────────────────────

const ALLOWED_OPERATORS = new Set(['-is:retweet', '-is:reply', '-has:links', 'lang:en'])

/**
 * Pure. Why a query may not be sent, or null if it may. Plain search words only: the character list alone rules out
 * URLs (no . or /), @mentions, and shell or slash commands. A person's plain name cannot be detected.
 */
export function queryProblem(q) {
  if (typeof q !== 'string') return 'not text'
  const t = q.trim()
  if (t.length < 3 || t.length > MAX_QUERY_LEN) return 'length'
  if (!/^[A-Za-z0-9 '"():-]+$/.test(t)) return 'a character outside letters, digits, spaces, quotes, parentheses, colon and hyphen (URLs, @mentions and commands are not allowed)'
  if (/\b(https?|www)\b/i.test(t)) return 'a URL'
  if (/0x[0-9a-f]{4,}/i.test(t) || /(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{26,}/.test(t)) return 'looks like a wallet address'
  if ((t.match(/"/g) ?? []).length % 2) return 'unbalanced quote'
  let depth = 0
  for (const c of t) { if (c === '(') depth++; else if (c === ')' && --depth < 0) break }
  if (depth !== 0) return 'unbalanced parenthesis'
  for (const token of t.split(/[\s()"]+/).filter(Boolean)) {
    if ((token.includes(':') || token.startsWith('-')) && !ALLOWED_OPERATORS.has(token)) return 'an operator that is not on the allowed list'
  }
  if (!/[A-Za-z]{2}/.test(t)) return 'no words'
  return null
}

/** Pure. Queries tab rows → { queries: [{query, group}], ignored: [{row, reason}] }. Active rows only, at most 35. */
export function selectQueries(rows, cfg) {
  const queries = [], ignored = [], seen = new Set()
  rows.forEach(([query, group, active], i) => {
    const row = i + 2
    if (!/^(y|yes|true|1|active)$/i.test(String(active ?? '').trim())) return
    const reason = queryProblem(query)
      ?? (buildQuery(String(query), cfg).length > MAX_COMPOSED_LEN ? 'too long once operators are added' : null)
      ?? (seen.has(String(query).trim()) ? 'duplicate' : null)
      ?? (queries.length >= MAX_QUERIES ? `more than ${MAX_QUERIES} active queries` : null)
    if (reason) return ignored.push({ row, reason })
    seen.add(String(query).trim())
    queries.push({ query: String(query).trim(), group: String(group ?? '').trim().slice(0, 60) })
  })
  return { queries, ignored }
}

/** Pure. Throws on anything unexpected, so a bad edit to the reviewed config fails the run before any X request. */
export function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('config must be an object')
  for (const k of Object.keys(cfg)) if (!KNOWN_KEYS.has(k)) throw new Error(`config: unknown key "${k}"`)
  if (!Array.isArray(cfg.seedQueries) || cfg.seedQueries.length === 0) throw new Error('config: seedQueries must be a non-empty array')
  if (cfg.seedQueries.length > MAX_QUERIES) throw new Error(`config: at most ${MAX_QUERIES} queries (got ${cfg.seedQueries.length})`)
  for (const s of cfg.seedQueries) {
    const why = queryProblem(s?.query)
    if (why) throw new Error(`config: seed query refused: ${why}`)
  }
  const retired = cfg.retiredQueries ?? []
  if (!Array.isArray(retired) || retired.some(q => typeof q !== 'string')) throw new Error('config: retiredQueries must be an array of query texts')
  if (cfg.seedQueries.some(s => retired.some(q => sameQuery(q, s.query)))) throw new Error('config: a retired query is also a seed query')
  if (cfg.lang !== undefined && !/^[a-z]{2,3}$/.test(cfg.lang)) throw new Error('config: lang must be a 2-3 letter code')
  const mp = cfg.maxPostsPerQuery ?? 50
  if (!Number.isInteger(mp) || mp < 10 || mp > 100) throw new Error('config: maxPostsPerQuery must be an integer 10-100 (X minimum is 10)')
  const out = { earlyDays: 4, earlyIntervalMinutes: 180, ...cfg, excludeRetweets: cfg.excludeRetweets ?? true, excludeReplies: cfg.excludeReplies ?? true, maxPostsPerQuery: mp }
  out.earlyDailyCapUsd ??= out.dailyCapUsd
  for (const k of ['dailyCapUsd', 'earlyDailyCapUsd', 'monthlyCapUsd']) {
    if (!(typeof out[k] === 'number' && out[k] > 0 && out[k] <= 70)) throw new Error(`config: ${k} must be a number above 0 and at most 70, the X-side limit`)
  }
  return out
}

/** Pure. The query string sent to X: the reviewed text, grouped, with retweets excluded unless the config opts out. */
export function buildQuery(q, cfg) {
  let out = `(${q.trim()})`
  if (cfg.excludeRetweets !== false && !/-is:retweet/.test(q)) out += ' -is:retweet'
  if (cfg.excludeReplies !== false && !/-is:reply/.test(q)) out += ' -is:reply'
  if (cfg.lang && !/\blang:/.test(q)) out += ` lang:${cfg.lang}`
  return out
}

/** Pure. Env values can only tighten the config. Anything non-numeric is an error, never silently ignored. */
export function applyEnv(cfg, env) {
  const num = (name, min, max) => {
    const raw = env[name]
    if (raw === undefined || String(raw).trim() === '') return undefined
    const n = Number(raw)
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number between ${min} and ${max}`)
    return n
  }
  const tighten = (name, value) => Math.min(value, num(name, 0.01, 1000) ?? value)
  const out = { ...cfg }
  out.dailyCapUsd = tighten('X_SEARCH_DAILY_CAP_USD', cfg.dailyCapUsd)
  out.earlyDailyCapUsd = tighten('X_SEARCH_DAILY_CAP_USD', cfg.earlyDailyCapUsd)
  out.monthlyCapUsd = tighten('X_SEARCH_MONTHLY_CAP_USD', cfg.monthlyCapUsd)
  out.runCapUsd = num('X_SEARCH_RUN_CAP_USD', 0.01, 70)
  out.maxPostsPerQuery = num('X_SEARCH_MAX_POSTS_PER_QUERY', 10, 100) ?? cfg.maxPostsPerQuery
  const mq = num('X_SEARCH_MAX_QUERIES', 1, MAX_QUERIES)
  if (mq !== undefined) out.maxQueries = Math.floor(mq)
  return out
}

const normQuery = q => String(q ?? '').trim().toLowerCase()
const sameQuery = (a, b) => normQuery(a) === normQuery(b)

/** Pure. Row numbers of retired queries that are not set to "no" yet. */
export function retiredRows(rows, retired) {
  const off = new Set(retired.map(normQuery))
  return rows.flatMap((r, i) => (off.has(normQuery(r[0])) && normQuery(r[2]) !== 'no' ? [i + 1] : []))
}

/** Pure. Queries tab rows for the seeds whose text is in no row yet. A row set to "no" counts as present. */
export function missingSeeds(rows, seedQueries) {
  const have = new Set(rows.map(r => normQuery(r[0])))
  return seedQueries.filter(s => !have.has(normQuery(s.query))).map(s => [s.query, s.group, 'yes'])
}

// ── Cell safety and rows ─────────────────────────────────────────────────────

/** Pure. Text for a RAW cell: control chars dropped; a leading = + - @ (also after spaces/tabs) gets a single quote in front. */
export function cell(value) {
  let s = String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, 2000)
  if (/^[\t\r\n ]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) s = `'${s}`
  return s
}

// DFS and pick'em-app accounts are not listed as candidates. Judged from the handle and the post, in memory only.
const DFS = /prize\s?picks|underdog\s?fantasy|@underdog\b|\bdfs\b|parlayplay|sleeper\s?picks|\bpick6\b/i

/** Pure. X handles the tracker already holds: x.com links, @mentions, and any column headed "handle". Lower case. */
export function trackerHandles(tables) {
  const out = new Set()
  for (const rows of tables) {
    const columns = (rows[0] ?? []).flatMap((h, i) => (/handle/i.test(String(h)) ? [i] : []))
    rows.forEach((row, n) => row.forEach((value, i) => {
      const text = String(value ?? '')
      for (const m of text.matchAll(/(?:\b(?:x|twitter)\.com\/|(?:^|[\s(\/:;,])@)([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_.])/g)) out.add(m[1].toLowerCase())
      if (n > 0 && columns.includes(i) && /^@?[A-Za-z0-9_]{1,15}$/.test(text.trim())) out.add(text.trim().replace(/^@/, '').toLowerCase())
    }))
  }
  return out
}

/** Pure. X search response → { rows, newestId, posts, users }. Skips ids already seen; adds new ids to `seen`. */
export function processResponse(query, body, seen, { excludeRetweets = true } = {}) {
  const users = new Map((body.includes?.users ?? []).map(u => [u.id, u]))
  const rows = [], found = []
  for (const t of body.data ?? []) {
    if (!/^\d{1,20}$/.test(String(t.id))) continue
    if (excludeRetweets && (t.referenced_tweets ?? []).some(r => r.type === 'retweeted')) continue
    if (seen.has(t.id)) continue
    seen.add(t.id)
    const username = users.get(t.author_id)?.username
    const handle = typeof username === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(username) ? username : ''
    // The link is built from the numeric id and a validated handle, never copied from post text.
    const link = handle ? `https://x.com/${handle}/status/${t.id}` : `https://x.com/i/status/${t.id}`
    rows.push([cell(handle), link, cell(t.text), cell(t.created_at ?? ''), cell(query)])
    // A candidate carries no post text.
    if (handle && !DFS.test(`${handle} ${t.text}`)) found.push({ handle, userId: /^[A-Za-z0-9]{1,25}$/.test(String(t.author_id)) ? String(t.author_id) : '', link })
  }
  return { rows, found, newestId: body.meta?.newest_id ? String(body.meta.newest_id) : null, posts: (body.data ?? []).length, users: (body.includes?.users ?? []).length }
}

const maxId = (a, b) => (a && b ? (BigInt(a) >= BigInt(b) ? a : b) : (a ?? b))

// X answers 400 to a since_id older than 7 days, so anything older than 6 is left out of the request.
const SINCE_MAX_AGE_MS = 6 * 86400_000
const X_EPOCH_MS = 1288834974657n // a post id carries its creation time: (id >> 22) + this

/** Pure. The stored since_id if X will still accept it, else undefined. */
export function usableSinceId(id, nowMs) {
  if (!/^\d{1,20}$/.test(String(id))) return undefined
  return nowMs - Number((BigInt(id) >> 22n) + X_EPOCH_MS) <= SINCE_MAX_AGE_MS ? String(id) : undefined
}

// ── Cost caps ────────────────────────────────────────────────────────────────

export const usd = micro => Math.round(micro) / MICRO
export const toMicro = dollars => Math.round(dollars * MICRO)

/**
 * Pure. How many posts to ask for next, or 0 to stop. Worst case every post brings a distinct user, so a request of n
 * posts can cost at most n × ($0.005 + $0.010). X's minimum page is 10; if even 10 would pass a cap, stop.
 */
export function planRequest({ perQuery, dailyLeftMicro, monthLeftMicro }) {
  const left = Math.min(dailyLeftMicro, monthLeftMicro)
  const n = Math.min(perQuery, Math.floor(left / (PRICE_POST_MICRO + PRICE_USER_MICRO)))
  return n >= 10 ? n : 0
}

export const estimateMicro = (posts, users) => posts * PRICE_POST_MICRO + users * PRICE_USER_MICRO

export const EMAIL_MODE = 'email'
export const BACKFILL_MODE = 'backfill'

/**
 * Pure. Spend so far from "_runs" rows. The month counts every row, email finder and backfill included; dayMicro is the search's
 * day and emailDayMicro the finder's, each with its own daily cap.
 */
export function sumSpend(rows, date) {
  let dayMicro = 0, emailDayMicro = 0, monthMicro = 0
  for (const row of rows) {
    // The higher of the computed price and the actual balance drop.
    const d = String(row[1] ?? ''), est = Math.max(Number(row[6]), Number(row[10] ?? 0) || 0)
    if (!Number.isFinite(est)) continue
    if (d.slice(0, 7) === date.slice(0, 7)) monthMicro += toMicro(est)
    if (d !== date) continue
    if (row[2] === EMAIL_MODE) emailDayMicro += toMicro(est)
    else if (row[2] !== BACKFILL_MODE) dayMicro += toMicro(est)
  }
  return { dayMicro, emailDayMicro, monthMicro }
}

// ── The run (stores, search and credits are injected: tests and dry-run use no network) ──

/**
 * store: { loadState() → {since, seen, tabs, users, meta}, loadSpend(date) → {dayMicro, monthMicro},
 *          appendRows(date, rows), saveState(state), appendRun(row), deleteTabs(titles) }
 * cands: { loadQueryRows() → [[query, group, active]], upsert(found, date) → {added, updated} }
 * search: async ({query, maxResults, sinceId}) → X response body
 * credits: async () → X credit balance in USD
 */
export async function runJob({ cfg, search, credits, store, cands, date, mode, trigger = 'manual', now = () => new Date() }) {
  const state = await store.loadState()
  const { since, seen: seenDays } = state
  const tabs = new Map(state.tabs), meta = new Map(state.meta ?? []), users = new Map(state.users ?? [])
  const nowMs = now().getTime()
  const today = date
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - SEEN_DAYS * 86400_000).toISOString().slice(0, 10)
  const keptSeen = new Map([...seenDays].filter(([, d]) => d >= cutoff))
  const newSince = new Map(since)
  const snapshot = () => ({ since: newSince, seen: keptSeen, tabs, users: new Map([...users].filter(([, d]) => d === today)), meta })
  const retention = { deleted: [], wouldDelete: [] }
  const log = o => console.log(JSON.stringify(o))

  // Retention first, on every tick, whatever happens to the search (X Developer Policy: post text must not linger).
  const expired = expiredTabs(tabs, nowMs)
  if (expired.length > 0) {
    if (mode === 'live') {
      await store.deleteTabs(expired)
      for (const t of expired) tabs.delete(t)
      await store.saveState(snapshot()) // drop the records only once the tabs are gone
      retention.deleted = expired
    } else retention.wouldDelete = expired
  }

  // Phase plan: the first `earlyDays` days from the first scheduled run use the early cap and interval.
  if (trigger === 'schedule' && !meta.has('firstScheduledDate')) meta.set('firstScheduledDate', today)
  const first = meta.get('firstScheduledDate') ?? today
  const early = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86400_000 < cfg.earlyDays
  const dailyCapUsd = early ? cfg.earlyDailyCapUsd : cfg.dailyCapUsd

  const skip = why => {
    log({ event: 'skip', mode, date, why, tabsDeleted: retention.deleted })
    return { skipped: why, rows: [], posts: 0, users: 0, runMicro: 0, stop: why, error: null }
  }
  if (meta.get('blockedDate') === today) return skip('X refused a call earlier today')
  if (trigger === 'schedule') {
    const last = Date.parse(meta.get('lastSearchAt') ?? '')
    // 10 minutes of slack so an on-time tick is not pushed to the next one.
    if (early && Number.isFinite(last) && nowMs - last < (cfg.earlyIntervalMinutes - 10) * 60_000) return skip('not due yet')
    if (!early && Number.isFinite(last) && new Date(last).toISOString().slice(0, 10) === today) return skip('already searched today')
  }

  const { dayMicro: dayStart, monthMicro: monthStart } = await store.loadSpend(date)
  const dailyCap = toMicro(dailyCapUsd), monthlyCap = toMicro(cfg.monthlyCapUsd)
  const runCap = cfg.runCapUsd === undefined ? Infinity : toMicro(cfg.runCapUsd)
  const seen = new Set(seenDays.keys())
  const billedPosts = new Set([...seenDays].filter(([, d]) => d === today).map(([id]) => id))
  const billedUsers = new Set([...users].filter(([, d]) => d === today).map(([id]) => id))
  const rows = [], found = [], yields = []
  let posts = 0, userReads = 0, computed = 0, actual = null, queriesRun = 0, billedQueries = 0, queriesConfigured = 0, newHandles = 0, updatedHandles = 0
  let stop = 'done', error = null, before = null
  const spent = () => Math.max(computed, actual ?? 0)
  const readBalance = async () => {
    const usdLeft = await credits()
    if (!Number.isFinite(usdLeft)) throw new Error('X credit balance is not a number')
    return toMicro(usdLeft)
  }

  try {
    // Read before anything is bought: if the tracker cannot be read, nothing is listed and nothing is spent.
    const known = (await cands.loadKnown?.()) ?? new Set()
    const { queries: all, ignored } = selectQueries(await cands.loadQueryRows(), cfg)
    if (ignored.length) log({ event: 'queries ignored', ignored })
    const queries = all.slice(0, cfg.maxQueries ?? MAX_QUERIES)
    queriesConfigured = queries.length
    if (queries.length === 0) { stop = 'no valid active query'; throw new Error(stop) }

    // Fail closed: no balance, no search.
    try { before = await readBalance() } catch (e) { stop = 'cost unreadable'; throw e }
    if (before <= 0) { stop = 'no X credits'; meta.set('blockedDate', today); throw new Error('X credit balance is zero: add credits in the X developer console') }
    meta.set('lastSearchAt', now().toISOString())
    await store.saveState(snapshot()) // if this cannot be written, nothing is bought

    for (const { query, group } of queries) {
      const full = buildQuery(query, cfg)
      const key = crypto.createHash('sha1').update(full).digest('hex').slice(0, 12)
      const dailyLeft = dailyCap - dayStart - spent(), monthLeft = monthlyCap - monthStart - spent(), runLeft = runCap - spent()
      const n = planRequest({ perQuery: cfg.maxPostsPerQuery, dailyLeftMicro: Math.min(dailyLeft, runLeft), monthLeftMicro: Math.min(monthLeft, before - spent()) })
      if (n === 0) { stop = monthLeft < dailyLeft ? 'monthly cap' : runLeft < dailyLeft ? 'run cap' : 'daily cap'; break }
      let body
      try { body = await search({ query: full, maxResults: n, sinceId: usableSinceId(since.get(key), nowMs) }) } catch (err) {
        if (/answered 4(0[0-3])\b/.test(err.message) && !/answered 400/.test(err.message)) meta.set('blockedDate', today)
        stop = 'error'; throw err
      }
      queriesRun++
      for (const t of body.data ?? []) if (!billedPosts.has(String(t.id))) { billedPosts.add(String(t.id)); computed += PRICE_POST_MICRO }
      for (const u of body.includes?.users ?? []) if (!billedUsers.has(String(u.id))) { billedUsers.add(String(u.id)); users.set(String(u.id), today); computed += PRICE_USER_MICRO }
      const r = processResponse(query, body, seen, cfg)
      rows.push(...r.rows)
      found.push(...r.found.filter(f => !known.has(f.handle.toLowerCase())).map(f => ({ ...f, query, group })))
      yields.push({ query, n: r.rows.length })
      posts += r.posts; userReads += r.users
      const nid = maxId(since.get(key), r.newestId)
      if (nid) newSince.set(key, nid)
      // X rate-limits the balance endpoint, so it is read every tenth billed query, not after each one. The caps still
      // hold in between: every request is sized by its worst-case price.
      if (r.posts + r.users > 0 && ++billedQueries % BALANCE_EVERY === 0) {
        try { actual = Math.max(0, before - await readBalance()) } catch (e) { stop = 'cost unreadable'; error = e; break }
      }
      // Over-run guard: X returned more than we asked for. Record it and stop.
      if (r.posts > n) { stop = 'X returned more posts than requested'; error = new Error(stop); break }
    }
  } catch (err) { error = err; if (stop === 'done') stop = 'error' }

  // The actual cost of the whole run. If this read fails, the computed price stands and "actual" stays blank.
  if (queriesRun > 0 && stop !== 'cost unreadable') {
    try { actual = Math.max(0, before - await readBalance()) } catch { actual = null }
  }

  // Keep what was paid for, even when a later step failed.
  try {
    if (queriesRun > 0) {
      if (rows.length > 0) {
        // Recorded before the text is written, so retention can never lose track of a tab.
        if (!tabs.has(date)) { tabs.set(date, now().toISOString()); await store.saveState({ ...snapshot(), since }) }
        await store.appendRows(date, rows)
        const r = await cands.upsert(found, date)
        newHandles = r.added; updatedHandles = r.updated
      }
      // since_id and the seen list advance only after the rows are safely in the sheets.
      for (const id of seen) if (!keptSeen.has(id) && !seenDays.has(id)) keptSeen.set(id, today)
      await store.saveState(snapshot())
    } else if (meta.get('blockedDate') === today) await store.saveState(snapshot())
  } catch (err) { error = error ?? err; stop = 'error' }

  const computedUsd = usd(computed), actualUsd = actual === null ? null : usd(actual), runMicro = spent()
  const dayTotal = dayStart + runMicro, monthTotal = monthStart + runMicro
  const yieldText = yields.map(y => `${y.query}=${y.n}`).join('; ')
  const summary = { event: 'run', mode, date, trigger, queriesRun, queriesConfigured, postReads: posts, userReads,
    newPosts: rows.length, newHandles, repeatHandles: updatedHandles, computedUsd, actualUsd, dayTotalUsd: usd(dayTotal), monthToDateUsd: usd(monthTotal),
    dailyCapUsd, monthlyCapUsd: cfg.monthlyCapUsd, yields: yields.map(y => y.n), stoppedBecause: stop, tabsDeleted: retention.deleted, tabsWouldDelete: retention.wouldDelete, error: error?.message ?? null }
  // Always record what this run cost, even when it failed: that record is what the caps are enforced from.
  try { await store.appendRun([now().toISOString(), date, mode, queriesRun, posts, userReads, computedUsd, usd(dayTotal), usd(monthTotal), stop, actualUsd ?? '', newHandles, cell(yieldText), cell(error?.message ?? '')]) }
  catch (e) { summary.runsTabError = e.message; error = error ?? e }
  log(summary)
  return { rows, found, posts, users: userReads, runMicro, newHandles, stop, error }
}

// ── Retention ────────────────────────────────────────────────────────────────

// Post text stays in the sheet for at most about a day. A once-a-day job cannot hit 24h to the minute (a tab written at
// 13:31 is 23h59 old at the next 13:30 run), so a tab is deleted once its first write is RETENTION_HOURS old.
export const RETENTION_HOURS = 20
const DAY_TAB = /^\d{4}-\d{2}-\d{2}$/

/**
 * Pure. Which tabs to delete: only tabs THIS JOB recorded in _state (name must also be an exact YYYY-MM-DD) whose first
 * write is at least RETENTION_HOURS before `nowMs`. _state, _runs, Leads and any tab the job did not create are never
 * returned, whatever their name.
 */
export function expiredTabs(records, nowMs) {
  return [...records].filter(([t, iso]) => DAY_TAB.test(t) && Number.isFinite(Date.parse(iso)) && nowMs - Date.parse(iso) >= RETENTION_HOURS * 3600_000).map(([t]) => t)
}

// ── Dry-run stores (memory only, no network) ─────────────────────────────────

export function memoryStore({ spend = { dayMicro: 0, monthMicro: 0 }, existingTabs = [], tabRecords = new Map(), meta = new Map() } = {}) {
  const out = { tabs: new Map(existingTabs.map(t => [t, []])), runs: [], state: null, deletedTabs: [] }
  return Object.assign(out, {
    async listTabTitles() { return [...out.tabs.keys()] },
    async deleteTabs(titles) { for (const t of titles) { out.tabs.delete(t); out.deletedTabs.push(t) } },
    async loadState() { return { since: new Map(), seen: new Map(), tabs: new Map(tabRecords), users: new Map(), meta: new Map(meta) } },
    async loadSpend() { return spend },
    async appendRows(date, rows) { out.tabs.set(date, [...(out.tabs.get(date) ?? []), ...rows]) },
    async saveState(s) { out.state = s },
    async appendRun(row) { out.runs.push(row) },
  })
}

/**
 * Pure. What to write for this run's posts: `bumps` are new "times seen" values for rows that exist (only that cell is
 * ever written), `appends` are new seven-column rows. "scout status" (column H) is never written.
 */
export function planCandidates(existing, found, date) {
  const byHandle = new Map(existing.map(e => [e.handle.toLowerCase(), { ...e }]))
  const bumps = new Map(), appends = new Map()
  for (const f of found) {
    const k = f.handle.toLowerCase()
    const have = byHandle.get(k)
    if (have) { have.times += 1; bumps.set(have.row, have.times) }
    else if (appends.has(k)) appends.get(k)[6] += 1
    else appends.set(k, [cell(f.handle), f.userId, f.link, cell(f.query), cell(f.group), date, 1])
  }
  return { bumps: [...bumps].map(([row, times]) => ({ row, times })), appends: [...appends.values()] }
}

export function memoryCandidates(queryRows, rows = []) {
  const out = { rows: rows.map(r => [...r]) }
  return Object.assign(out, {
    async loadQueryRows() { return queryRows },
    async upsert(found, date) {
      const plan = planCandidates(out.rows.map((r, i) => ({ row: i + 2, handle: String(r[0]), times: Number(r[6]) || 0 })), found, date)
      for (const { row, times } of plan.bumps) out.rows[row - 2][6] = times
      out.rows.push(...plan.appends)
      return { added: plan.appends.length, updated: plan.bumps.length }
    },
  })
}

export function fixtureSearch(fixture) {
  let i = 0
  return async () => fixture.responses[i++ % fixture.responses.length]
}

// ── Google Sheets store (service account, spreadsheets scope only) ───────────

const b64url = b => Buffer.from(b).toString('base64url')

export function serviceAccountJwt(sa, nowSec = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: nowSec, exp: nowSec + 3600 }))
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key)
  return `${head}.${claim}.${b64url(sig)}`
}

async function googleFetch(url, token, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers } })
  const text = await res.text()
  if (!res.ok) {
    let reason = text.slice(0, 200)
    try { const e = JSON.parse(text).error; reason = `${e.status ?? ''} ${e.message ?? ''}`.trim() } catch { /* raw */ }
    throw new Error(`Google ${res.status}: ${reason}`)
  }
  return text ? JSON.parse(text) : {}
}

async function accessToken(sa) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountJwt(sa) }),
  })
  if (!res.ok) throw new Error(`Google token request failed: ${res.status}`)
  return (await res.json()).access_token
}

export async function sheetClient({ sa, sheetId }) {
  const token = await accessToken(sa)
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}`
  const rng = (tab, a1) => encodeURIComponent(`'${tab}'!${a1}`)
  // RAW everywhere: post text beginning with "=" can never become a formula.
  const put = (tab, a1, values) => googleFetch(`${base}/values/${rng(tab, a1)}?valueInputOption=RAW`, token, { method: 'PUT', body: JSON.stringify({ values }) })
  const append = (tab, values) => googleFetch(`${base}/values/${rng(tab, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, token, { method: 'POST', body: JSON.stringify({ values }) })
  const get = (tab, a1) => googleFetch(`${base}/values/${rng(tab, a1)}?valueRenderOption=UNFORMATTED_VALUE`, token)

  const meta = await googleFetch(`${base}?fields=sheets.properties(sheetId,title,hidden)`, token)
  const tabs = new Map(meta.sheets.map(s => [s.properties.title, s.properties]))
  async function ensureTab(title, { hidden = false, header } = {}) {
    const have = tabs.get(title)
    if (!have) {
      await googleFetch(`${base}:batchUpdate`, token, { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title, hidden } } }] }) })
      tabs.set(title, { title, hidden })
      if (header) await put(title, 'A1', [header])
    } else if (hidden && !have.hidden) {
      await googleFetch(`${base}:batchUpdate`, token, { method: 'POST', body: JSON.stringify({ requests: [{ updateSheetProperties: { properties: { sheetId: have.sheetId, hidden: true }, fields: 'hidden' } }] }) })
    }
  }
  return { base, rng, put, append, get, tabs, ensureTab, token }
}

export async function googleStore({ sa, sheetId }) {
  const { base, rng, put, append, get, tabs, ensureTab, token } = await sheetClient({ sa, sheetId })
  await ensureTab(STATE_TAB, { hidden: true, header: ['kind', 'key', 'value'] })
  await ensureTab(RUNS_TAB, { header: RUNS_COLUMNS })
  await put(RUNS_TAB, 'A1', [RUNS_COLUMNS]) // an older tab has the first ten headings only

  return {
    async loadState() {
      const r = await get(STATE_TAB, 'A2:C')
      const since = new Map(), seen = new Map(), tabs = new Map(), users = new Map(), meta = new Map()
      for (const [kind, key, value] of r.values ?? []) {
        if (kind === 'since') since.set(String(key), String(value))
        else if (kind === 'seen') seen.set(String(key), String(value))
        else if (kind === 'tab') tabs.set(String(key), String(value))
        else if (kind === 'user') users.set(String(key), String(value))
        else if (kind === 'meta') meta.set(String(key), String(value))
      }
      return { since, seen, tabs, users, meta }
    },
    async loadSpend(date) {
      const r = await get(RUNS_TAB, 'A2:K')
      const { dayMicro, monthMicro } = sumSpend(r.values ?? [], date)
      return { dayMicro, monthMicro }
    },
    async appendRows(date, rows) {
      await ensureTab(date, { header: COLUMNS })
      await append(date, rows)
    },
    async saveState({ since, seen, tabs: records = new Map(), users = new Map(), meta = new Map() }) {
      const of = (kind, map) => [...map].map(([k, v]) => [kind, k, v])
      const values = [...of('since', since), ...of('seen', seen), ...of('tab', records), ...of('user', users), ...of('meta', meta)]
      await googleFetch(`${base}/values/${rng(STATE_TAB, 'A2:C')}:clear`, token, { method: 'POST', body: '{}' })
      if (values.length) await put(STATE_TAB, 'A2', values)
    },
    async appendRun(row) { await append(RUNS_TAB, [row]) },
    async listTabTitles() { return [...tabs.keys()] },
    async deleteTabs(titles) {
      // Re-read the tab ids, and re-check the name pattern here too: this is the only place a tab is ever deleted.
      const fresh = await googleFetch(`${base}?fields=sheets.properties(sheetId,title)`, token)
      const ids = new Map(fresh.sheets.map(s => [s.properties.title, s.properties.sheetId]))
      const requests = titles.filter(t => DAY_TAB.test(t) && ids.has(t)).map(t => ({ deleteSheet: { sheetId: ids.get(t) } }))
      if (requests.length) await googleFetch(`${base}:batchUpdate`, token, { method: 'POST', body: JSON.stringify({ requests }) })
      for (const t of titles) tabs.delete(t)
    },
  }
}

export async function googleCandidates({ sa, sheetId, seedQueries, retiredQueries = [], trackerId }) {
  const { base, token, put, append, get, tabs, ensureTab } = await sheetClient({ sa, sheetId })
  // A sheet made from a header-only file has one tab under another name: rename it rather than add a second.
  if (!tabs.has(CANDIDATES_TAB) && tabs.size === 1) {
    const [only] = tabs.values()
    const a1 = await get(only.title, 'A1')
    if (String(a1.values?.[0]?.[0] ?? '') === CANDIDATE_COLUMNS[0]) {
      await googleFetch(`${base}:batchUpdate`, token, { method: 'POST', body: JSON.stringify({ requests: [{ updateSheetProperties: { properties: { sheetId: only.sheetId, title: CANDIDATES_TAB }, fields: 'title' } }] }) })
      tabs.delete(only.title); tabs.set(CANDIDATES_TAB, { ...only, title: CANDIDATES_TAB })
    }
  }
  await ensureTab(CANDIDATES_TAB, { header: CANDIDATE_COLUMNS })
  await ensureTab(QUERIES_TAB)
  // Every run adds the seeds the tab lacks, below what is there. The only write to an existing row is "no" for a
  // query the reviewed config has retired.
  const queryRows = (await get(QUERIES_TAB, 'A1:C')).values ?? []
  for (const row of retiredRows(queryRows, retiredQueries)) await put(QUERIES_TAB, `C${row}`, [['no']])
  const missing = missingSeeds(queryRows, seedQueries)
  if (missing.length) await (queryRows.length === 0 ? put(QUERIES_TAB, 'A1', [QUERY_COLUMNS, ...missing]) : append(QUERIES_TAB, missing))

  return {
    async loadKnown() {
      if (!trackerId) return new Set()
      const tracker = await sheetClient({ sa, sheetId: trackerId })
      const tables = []
      for (const title of tracker.tabs.keys()) tables.push((await tracker.get(title, 'A1:Z')).values ?? [])
      return trackerHandles(tables)
    },
    async loadQueryRows() { return (await get(QUERIES_TAB, 'A2:C')).values ?? [] },
    async loadHandles() { return ((await get(CANDIDATES_TAB, 'A2:A')).values ?? []).map(r => String(r[0] ?? '')) },
    async upsert(found, date) {
      // Read right before writing: Scout may have sorted or filled rows since the run began.
      const r = await get(CANDIDATES_TAB, 'A2:G')
      const existing = (r.values ?? []).map((v, i) => ({ row: i + 2, handle: String(v[0] ?? '').replace(/^'/, ''), times: Number(v[6]) || 0 })).filter(e => e.handle)
      const plan = planCandidates(existing, found, date)
      for (const { row, times } of plan.bumps) await put(CANDIDATES_TAB, `G${row}`, [[times]])
      if (plan.appends.length) await append(CANDIDATES_TAB, plan.appends)
      return { added: plan.appends.length, updated: plan.bumps.length }
    },
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

/** Pure. Every secret a live run needs, checked before the first X request. Messages name secrets, never values. */
export function requireSecrets(env) {
  const blank = v => v === undefined || v === null || String(v).trim() === ''
  const missing = ['X_BEARER_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'X_SEARCH_SHEET_ID', 'X_CANDIDATES_SHEET_ID'].filter(k => blank(env[k]))
  if (missing.length) throw new Error(`missing required ${missing.join(', ')}. Nothing was requested from X.`)
  let sa
  try { sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON. Nothing was requested from X.') }
  if (typeof sa?.client_email !== 'string' || typeof sa?.private_key !== 'string') throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON has no client_email and private_key. Nothing was requested from X.')
  for (const k of ['X_SEARCH_SHEET_ID', 'X_CANDIDATES_SHEET_ID']) {
    if (!/^[A-Za-z0-9_-]{20,}$/.test(env[k].trim())) throw new Error(`${k} does not look like a sheet id. Nothing was requested from X.`)
  }
  return { token: env.X_BEARER_TOKEN.trim(), sa, sheetId: env.X_SEARCH_SHEET_ID.trim(), candidatesId: env.X_CANDIDATES_SHEET_ID.trim() }
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const cfg = applyEnv(validateConfig(JSON.parse(fs.readFileSync(path.join(root, 'data/x-search-queries.json'), 'utf8'))), process.env)
  const dry = process.env.DRY_RUN === 'true'
  const date = process.env.X_SEARCH_DATE || new Date().toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('X_SEARCH_DATE must be YYYY-MM-DD')

  let search, credits, store, cands
  if (dry) {
    search = fixtureSearch(JSON.parse(fs.readFileSync(path.join(root, 'scripts/fixtures/x-search-fixture.json'), 'utf8')))
    credits = async () => 70
    store = memoryStore()
    cands = memoryCandidates(cfg.seedQueries.map(q => [q.query, q.group, 'yes']))
  } else {
    const { token, sa, sheetId, candidatesId } = requireSecrets(process.env)
    store = await googleStore({ sa, sheetId })
    cands = await googleCandidates({ sa, sheetId: candidatesId, seedQueries: cfg.seedQueries, retiredQueries: cfg.retiredQueries, trackerId: process.env.X_TRACKER_SHEET_ID?.trim() })
    search = xSearch(token)
    credits = xCredits(token)
  }
  const trigger = process.env.GITHUB_EVENT_NAME === 'schedule' ? 'schedule' : 'manual'
  const r = await runJob({ cfg, search, credits, store, cands, date, mode: dry ? 'dry-run' : 'live', trigger })
  // The workflow log is public: counts only, never handles or post text.
  if (dry) console.log(`DRY RUN (fixture, no X call, nothing written): would append ${r.rows.length} rows to tab "${date}" and ${r.newHandles} new candidates`)
  if (['daily cap', 'monthly cap'].includes(r.stop)) console.log(`::warning::stopped at the ${r.stop}`)
  if (r.error) throw r.error
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error(`::error::${(err.message || '').split('\n')[0]}`); process.exit(1) })
}
