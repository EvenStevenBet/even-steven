// One-time backfill of the X lead search: the last 28 days of each active query, from full-archive search. Started by
// hand only (workflow input "backfill"); the regular runs stay on recent search. Same Queries tab, filters, dedupe,
// sheets and post-text retention as x-search.mjs. READ-ONLY on X. Post text is data, written to the sheet only.
//
// Hard cap $15, inside the monthly cap. Its "_runs" rows have mode "backfill": they count toward the month, not a day.
// A second run is refused once one has bought anything (_state meta "backfillDone").
//
// The log is public: Queries row numbers and counts only.

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { xCredits, xSearchAll } from './x-search-client.mjs'
import {
  BACKFILL_MODE, PRICE_POST_MICRO, PRICE_USER_MICRO, applyEnv, buildQuery, cell, expiredTabs, googleCandidates, googleStore,
  planRequest, processResponse, requireSecrets, selectQueries, toMicro, usd, validateConfig,
} from './x-search.mjs'

export const BACKFILL_CAP_USD = 15
export const BACKFILL_DAYS = 28
export const PER_QUERY = 100
const WORST_POST_MICRO = PRICE_POST_MICRO + PRICE_USER_MICRO
const BALANCE_EVERY = 10
const PAUSE_MS = 1100 // full-archive search allows one request a second

/**
 * Two passes, so a cap cannot starve the later queries: first each query gets an equal share of what is left (unspent
 * money rolls on), then the rest of the money buys older pages, up to 100 posts per query.
 * store, cands, credits: as in runJob, plus cands.loadHandles() → [handle].
 * search: async ({query, maxResults, startTime, nextToken}) → X response body
 */
export async function runBackfill({ cfg, search, credits, store, cands, date, now = () => new Date(), sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const state = await store.loadState()
  const meta = new Map(state.meta ?? []), tabs = new Map(state.tabs), users = new Map(state.users ?? [])
  if (meta.has('backfillDone')) throw new Error(`the backfill already ran on ${meta.get('backfillDone')}. Nothing was requested from X.`)
  const nowMs = now().getTime()
  const snapshot = () => ({ since: state.since, seen: state.seen, tabs, users, meta })
  const expired = expiredTabs(tabs, nowMs)
  if (expired.length) { await store.deleteTabs(expired); for (const t of expired) tabs.delete(t); await store.saveState(snapshot()) }

  // Everything that could stop the run is read before anything is bought.
  const known = (await cands.loadKnown?.()) ?? new Set()
  const listed = new Set((await cands.loadHandles()).map(h => String(h).replace(/^'/, '').toLowerCase()))
  const queryRows = await cands.loadQueryRows()
  const { queries, ignored } = selectQueries(queryRows, cfg)
  if (!queries.length) throw new Error('no valid active query')
  const rowOf = q => queryRows.findIndex(r => String(r[0]).trim() === q) + 2
  const { monthMicro } = await store.loadSpend(date)
  const before = toMicro(await credits())
  const cap = Math.min(toMicro(BACKFILL_CAP_USD), toMicro(cfg.monthlyCapUsd) - monthMicro, before)
  if (!(cap >= 10 * WORST_POST_MICRO)) throw new Error('nothing left to spend: monthly cap or X credits. Nothing was requested from X.')

  const startTime = new Date(nowMs - BACKFILL_DAYS * 86400_000).toISOString().replace(/\.\d+Z$/, 'Z')
  const seen = new Set(state.seen.keys())
  const billedPosts = new Set([...state.seen].filter(([, d]) => d === date).map(([id]) => id))
  const billedUsers = new Set([...users].filter(([, d]) => d === date).map(([id]) => id))
  const per = queries.map(q => ({ ...q, row: rowOf(q.query), posts: 0, newAccounts: 0, next: null, asked: false }))
  const rows = [], found = []
  let computed = 0, actual = null, requests = 0, posts = 0, userReads = 0, stop = 'done', error = null
  const spent = () => Math.max(computed, actual ?? 0)
  const readBalance = async () => Math.max(0, before - toMicro(await credits()))

  // false = the money is used up.
  const buy = async (q, share) => {
    const perQuery = Math.min(PER_QUERY - q.posts, Math.max(10, Math.floor(share / WORST_POST_MICRO)))
    const n = planRequest({ perQuery, dailyLeftMicro: cap - spent(), monthLeftMicro: cap - spent() })
    if (n === 0) return false
    if (requests) await sleep(PAUSE_MS)
    const body = await search({ query: buildQuery(q.query, cfg), maxResults: n, startTime, nextToken: q.next ?? undefined })
    requests++
    q.asked = true
    q.next = body.meta?.next_token ?? null
    for (const t of body.data ?? []) if (!billedPosts.has(String(t.id))) { billedPosts.add(String(t.id)); computed += PRICE_POST_MICRO }
    for (const u of body.includes?.users ?? []) if (!billedUsers.has(String(u.id))) { billedUsers.add(String(u.id)); users.set(String(u.id), date); computed += PRICE_USER_MICRO }
    const r = processResponse(q.query, body, seen, cfg)
    rows.push(...r.rows)
    for (const f of r.found) {
      const k = f.handle.toLowerCase()
      if (known.has(k)) continue
      if (!listed.has(k)) { listed.add(k); q.newAccounts++ }
      found.push({ ...f, query: q.query, group: q.group })
    }
    q.posts += r.posts; posts += r.posts; userReads += r.users
    if (requests % BALANCE_EVERY === 0) actual = await readBalance()
    if (r.posts > n) throw new Error('X returned more posts than requested')
    return true
  }

  try {
    for (const [i, q] of per.entries()) if (!await buy(q, (cap - spent()) / (per.length - i))) { stop = 'spend cap'; break }
    let more = per.filter(q => q.next && q.posts <= PER_QUERY - 10)
    while (stop === 'done' && more.length) {
      for (const [i, q] of more.entries()) if (!await buy(q, (cap - spent()) / (more.length - i))) { stop = 'spend cap'; break }
      more = more.filter(q => q.next && q.posts <= PER_QUERY - 10)
    }
  } catch (err) {
    error = err; stop = 'error'
    if (/answered 40[12]\b/.test(err.message)) meta.set('blockedDate', date)
  }
  try { actual = await readBalance() } catch { /* the computed price stands */ }

  // Keep what was paid for, even when a later request failed.
  let added = 0, repeats = 0
  try {
    if (computed > 0) meta.set('backfillDone', date)
    if (rows.length) {
      if (!tabs.has(date)) { tabs.set(date, now().toISOString()); await store.saveState(snapshot()) }
      await store.appendRows(date, rows)
      const r = await cands.upsert(found, date)
      added = r.added; repeats = r.updated
    }
    for (const id of seen) if (!state.seen.has(id)) state.seen.set(id, date)
    await store.saveState(snapshot())
  } catch (err) { error = error ?? err; stop = 'error' }

  const summary = { event: 'backfill', date, queries: per.length, queriesRun: per.filter(q => q.asked).length, requests, postReads: posts, userReads,
    newPosts: rows.length, newAccounts: added, repeatAccounts: repeats, computedUsd: usd(computed), actualUsd: actual === null ? null : usd(actual),
    monthToDateUsd: usd(monthMicro + spent()), trackerChecked: known.size > 0,
    perQuery: per.map(q => ({ row: q.row, asked: q.asked, posts: q.posts, newAccounts: q.newAccounts })), ignored, stoppedBecause: stop, error: error?.message ?? null }
  try {
    await store.appendRun([now().toISOString(), date, BACKFILL_MODE, summary.queriesRun, posts, userReads, summary.computedUsd, usd(spent()), summary.monthToDateUsd, stop,
      summary.actualUsd ?? '', added, cell(per.map(q => `${q.query}=${q.asked ? q.newAccounts : 'not run'}`).join('; ')), cell(error?.message ?? '')])
  } catch (e) { error = error ?? e; summary.error = e.message }
  console.log(JSON.stringify(summary))
  return { summary, rows, found, error }
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME === 'schedule') throw new Error('the backfill is started by hand only')
  const cfg = applyEnv(validateConfig(JSON.parse(fs.readFileSync(new URL('../data/x-search-queries.json', import.meta.url), 'utf8'))), {})
  const { token, sa, sheetId, candidatesId } = requireSecrets(process.env)
  const r = await runBackfill({
    cfg, search: xSearchAll(token), credits: xCredits(token), store: await googleStore({ sa, sheetId }),
    cands: await googleCandidates({ sa, sheetId: candidatesId, seedQueries: cfg.seedQueries, retiredQueries: cfg.retiredQueries, trackerId: process.env.X_TRACKER_SHEET_ID?.trim() }),
    date: new Date().toISOString().slice(0, 10),
  })
  if (r.error) throw r.error
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(err => { console.error(`::error::${(err.message || '').split('\n')[0]}`); process.exit(1) })
}
