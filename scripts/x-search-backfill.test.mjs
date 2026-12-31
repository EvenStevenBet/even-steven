import fs from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runBackfill } from './x-search-backfill.mjs'
import { xSearchAll } from './x-search-client.mjs'
import { memoryCandidates, memoryStore, sumSpend, validateConfig } from './x-search.mjs'

const cfg = validateConfig({ seedQueries: [{ query: '"a bot"', group: 'g' }], maxPostsPerQuery: 50, dailyCapUsd: 3, monthlyCapUsd: 60 })
const NOW = new Date('2026-12-30T12:00:00Z')

// Every query has endless posts, each from a new user.
function endless() {
  let id = 0
  const calls = []
  const search = async o => {
    calls.push(o)
    const data = Array.from({ length: o.maxResults }, () => ({ id: String(++id), author_id: `${id}`, text: 'hi' }))
    return { data, includes: { users: data.map(t => ({ id: t.author_id, username: `u${t.id}` })) }, meta: { next_token: 'more' } }
  }
  return { search, calls }
}
const cands = (n, handles = []) => Object.assign(memoryCandidates(Array.from({ length: n }, (_, i) => [`"bot ${i}"`, 'g', 'yes'])), { loadHandles: async () => handles })
const go = o => runBackfill({ cfg, store: memoryStore(), credits: async () => 70, date: '2026-12-30', now: () => NOW, sleep: async () => {}, ...o })

test('SAFETY: full-archive search is a GET with the app token and no write parameter', async () => {
  let call
  await xSearchAll('tok', async (url, init) => { call = { url, init }; return { ok: true, json: async () => ({}) } })({ query: 'q', maxResults: 10, startTime: '2026-12-02T12:00:00Z' })
  assert.equal(call.url.origin + call.url.pathname, 'https://api.x.com/2/tweets/search/all')
  assert.equal(call.init.method, undefined)
  assert.equal(call.init.headers.Authorization, 'Bearer tok')
  assert.deepEqual([...call.url.searchParams.keys()], ['query', 'max_results', 'start_time', 'expansions', 'tweet.fields', 'user.fields'])
})

test('28 days back, 100 posts a query at most, never past $15, and every query gets a share', async () => {
  const x = endless()
  const r = await go({ search: x.search, cands: cands(26) })
  assert.ok(x.calls.every(c => c.startTime === '2026-12-02T12:00:00Z'))
  assert.ok(r.summary.computedUsd <= 15 && r.summary.computedUsd > 14.8, String(r.summary.computedUsd))
  assert.equal(r.summary.queriesRun, 26)
  assert.ok(r.summary.perQuery.every(q => q.posts > 0 && q.posts <= 100))
  assert.equal(r.summary.stoppedBecause, 'spend cap')
  const few = await go({ search: endless().search, cands: cands(2) })
  assert.deepEqual(few.summary.perQuery.map(q => q.posts), [100, 100])
})

test('the month cap limits it, and accounts already listed are not counted as new', async () => {
  const store = memoryStore({ spend: { dayMicro: 0, monthMicro: 59_000_000 } })
  const r = await go({ search: endless().search, store, cands: cands(1, ['U1', "'u2"]) })
  assert.ok(r.summary.computedUsd <= 1)
  assert.equal(r.summary.newAccounts, r.summary.perQuery[0].newAccounts + 2) // the memory store appends the two listed ones
  assert.equal(r.summary.perQuery[0].newAccounts, r.summary.postReads - 2)
  assert.equal(store.runs[0][2], 'backfill')
  assert.equal(store.state.meta.get('backfillDone'), '2026-12-30')
  assert.equal(store.state.since.size, 0, 'regular runs keep their own since ids')
  assert.ok(!store.state.meta.has('lastSearchAt'))
})

test('one time only, and nothing is bought when it already ran', async () => {
  const x = endless()
  await assert.rejects(go({ search: x.search, cands: cands(1), store: memoryStore({ meta: new Map([['backfillDone', '2026-12-30']]) }) }), /already ran/)
  assert.equal(x.calls.length, 0)
})

test('backfill spend counts toward the month, not the search day; the schedule never starts it', () => {
  assert.deepEqual(sumSpend([['t', '2026-12-30', 'backfill', 0, 0, 0, 15, 0, 0, 'done', '']], '2026-12-30'), { dayMicro: 0, emailDayMicro: 0, monthMicro: 15_000_000 })
  const wf = fs.readFileSync(new URL('../.github/workflows/x-search.yml', import.meta.url), 'utf8')
  assert.match(wf, /if: \$\{\{ inputs\.backfill && !inputs\.dry_run \}\}\s+run: node scripts\/x-search-backfill\.mjs/)
})
