// node --test scripts/x-search.test.mjs
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { xCredits, xSearch } from './x-search-client.mjs'
import { applyEnv, buildQuery, cell, estimateMicro, expiredTabs, fixtureSearch, googleStore, memoryStore, planRequest, processResponse, requireSecrets, runJob, validateConfig, toMicro, googleCandidates, memoryCandidates, planCandidates, queryProblem, selectQueries, usableSinceId, missingSeeds, trackerHandles, retiredRows, sumSpend } from './x-search.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const read = p => fs.readFileSync(path.join(root, p), 'utf8')
const fixture = JSON.parse(read('scripts/fixtures/x-search-fixture.json'))
const baseCfg = () => validateConfig({ seedQueries: [{ query: '"polymarket bot"', group: 'a' }, { query: '"kalshi bot"', group: 'b' }], maxPostsPerQuery: 50, dailyCapUsd: 3, monthlyCapUsd: 25 })
// A post id created at `ms`, as X would number it.
const idAt = ms => String((BigInt(ms) - 1288834974657n) << 22n)
const QROWS = [['"polymarket bot"', 'a', 'yes'], ['"kalshi bot"', 'b', 'yes']]
const credits = async () => 70
const run = o => runJob({ credits, cands: memoryCandidates(QROWS), ...o })
const jobFiles = ['scripts/x-search.mjs', 'scripts/x-search-backfill.mjs', 'scripts/x-search-client.mjs', '.github/workflows/x-search.yml', 'data/x-search-queries.json']

// ── Req 1: read-only, app-only, one endpoint ─────────────────────────────────

test('SAFETY: the X client has four read endpoints, no verb override, no signing', () => {
  const src = read('scripts/x-search-client.mjs')
  assert.deepEqual(src.match(/\/2\/[A-Za-z0-9_/]+/g), ['/2/tweets/search/recent', '/2/tweets/search/all', '/2/usage/credits', '/2/users/by'])
  assert.doesNotMatch(src, /method\s*:|\.method|POST|PUT|PATCH|DELETE/)
  assert.equal((src.match(/fetchFn\(/g) ?? []).length, 4)
  assert.match(src, /Authorization: `Bearer \$\{token\}`/)
})

test('SAFETY: no other X endpoint or OAuth user-context signing anywhere in the job', () => {
  for (const f of jobFiles) {
    const src = read(f)
    for (const m of src.match(/\/2\/[A-Za-z0-9_/]+/g) ?? []) assert.ok(['/2/tweets/search/recent', '/2/usage/credits', '/2/users/by'].includes(m) || (m === '/2/tweets/search/all' && f === 'scripts/x-search-client.mjs'), `${f}: ${m}`)
    assert.doesNotMatch(src, /oauth_signature|oauth_consumer_key|oauth_nonce|oauth_token|HMAC-SHA1|createHmac|OAuth\s+oauth/i, f)
    assert.doesNotMatch(src, /X_ACCESS_TOKEN|X_API_KEY|X_API_SECRET|X_CONSUMER|ACCESS_TOKEN_SECRET|X_READ_BEARER|\/2\/(users(?!\/by\b)|dm|lists|likes|compliance|spaces)|\/1\.1\//i, f)
  }
  const hosts = new Set(read('scripts/x-search.mjs').concat(read('scripts/x-search-client.mjs')).match(/https?:\/\/[^\s'"`/$]+/g).map(h => h.replace(/^https?:\/\//, '')))
  for (const h of hosts) assert.ok(['api.x.com', 'x.com', 'oauth2.googleapis.com', 'sheets.googleapis.com', 'www.googleapis.com'].includes(h), `unexpected host ${h}`)
  const wf = read('.github/workflows/x-search.yml')
  assert.deepEqual([...new Set(wf.match(/secrets\.X_[A-Z_]+/g))], ['secrets.X_BEARER_TOKEN'])
})

test('SAFETY: at runtime every X request is a GET to the search endpoint with a Bearer header', async () => {
  const calls = []
  const fetchFn = async (url, init) => { calls.push({ url: new URL(url), init }); return { ok: true, json: async () => ({ data: [], meta: { result_count: 0 } }) } }
  await xSearch('tok', fetchFn)({ query: '(a) -is:retweet', maxResults: 10, sinceId: '5' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://api.x.com/2/tweets/search/recent')
  assert.ok(!calls[0].init.method || calls[0].init.method === 'GET')
  assert.equal(calls[0].init.body, undefined)
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok')
  assert.equal(calls[0].url.searchParams.get('since_id'), '5')
})

test('SAFETY: post text is never sent anywhere: no model SDK, process runner, eval, or Grok/other connector in the job', () => {
  const banned = new RegExp(['anthrop' + 'ic', 'open' + 'ai', 'api\\.x\\.ai', 'gr' + 'ok', 'child_' + 'process', 'eval\\(', 'new Function', 'spawn', 'exec\\('].join('|'), 'i')
  for (const f of jobFiles) assert.doesNotMatch(read(f), banned, f)
  const hostsInScript = read('scripts/x-search.mjs').match(/https?:\/\/[^\s'"`/$]+/g)
  assert.ok(hostsInScript.every(h => !/gr[o]k|x\.ai/i.test(h)))
})

// ── Req 2: config ────────────────────────────────────────────────────────────

test('the shipped config is valid: caps, about 12 seeds, retweets and replies excluded', () => {
  const cfg = validateConfig(JSON.parse(read('data/x-search-queries.json')))
  assert.deepEqual([cfg.earlyDailyCapUsd, cfg.earlyDays, cfg.earlyIntervalMinutes, cfg.dailyCapUsd, cfg.monthlyCapUsd], [10, 14, 180, 3, 60])
  assert.equal(cfg.seedQueries.length, 27)
  assert.deepEqual(['limited bettors', 'juice', 'exchange users', 'pickers'].map(g => cfg.seedQueries.filter(s => s.group === g).length), [1, 1, 2, 4])
  assert.equal(cfg.seedQueries.filter(s => s.group === 'sports models').length, 7)
  for (const s of cfg.seedQueries) assert.match(buildQuery(s.query, cfg), /-is:retweet -is:reply lang:en$/)
})

test('config validation: unknown keys, bad caps, bad seeds', () => {
  const ok = { seedQueries: [{ query: 'my bot' }], dailyCapUsd: 1, monthlyCapUsd: 5 }
  assert.ok(validateConfig(ok))
  assert.throws(() => validateConfig({ ...ok, seedQueries: [] }))
  assert.throws(() => validateConfig({ ...ok, seedQueries: [{ query: 'see evil.com' }] }), /refused/)
  assert.throws(() => validateConfig({ ...ok, postToX: true }), /unknown key/)
  assert.throws(() => validateConfig({ ...ok, dailyCapUsd: 0 }))
  assert.throws(() => validateConfig({ ...ok, monthlyCapUsd: 71 }))
  assert.throws(() => validateConfig({ ...ok, maxPostsPerQuery: 5 }))
})

test('a query with a URL, wallet, person or command is ignored; inactive rows and the 36th are too', () => {
  for (const bad of ['https://x.com/a bot', 'see evil.com', '0xabc123def456 bot', 'vitalik.eth bot', 'from:someone bot', '@someone bot', 'to:bob model',
    'rm -rf / bot', '/post hello', '$(id) bot', 'my bot; curl', 'bot -is:verified', 'url:polymarket bot', '"open quote bot', '(bot', 'my bot\nnext']) {
    assert.ok(queryProblem(bad), bad)
  }
  for (const good of ['my polymarket bot', '"I built" kalshi bot -has:links', '("my" OR "I built") (NFL OR NBA) model']) assert.equal(queryProblem(good), null, good)
  const rows = [['my bot', 'g', 'yes'], ['@bob bot', 'g', 'yes'], ['my model', 'g', 'no'], ...Array.from({ length: 40 }, (_, i) => [`model number ${i}`, 'g', 'yes'])]
  const r = selectQueries(rows, baseCfg())
  assert.equal(r.queries.length, 35)
  assert.equal(r.ignored[0].row, 3)
  assert.ok(!r.queries.some(x => x.query === 'my model' || x.query.includes('@')))
})

test('retweets excluded by default, only an explicit false opts out; no double operator', () => {
  assert.equal(buildQuery('"a b"', { lang: 'en' }), '("a b") -is:retweet -is:reply lang:en')
  assert.equal(buildQuery('a', { excludeRetweets: false, excludeReplies: false }), '(a)')
  assert.equal(buildQuery('a -is:retweet', {}), '(a -is:retweet) -is:reply')
})

test('env overrides tighten a run, never loosen it, and reject junk', () => {
  const cfg = baseCfg()
  const o = applyEnv(cfg, { X_SEARCH_MAX_QUERIES: '1', X_SEARCH_MAX_POSTS_PER_QUERY: '10', X_SEARCH_DAILY_CAP_USD: '1' })
  assert.deepEqual([o.maxQueries, o.maxPostsPerQuery, o.dailyCapUsd], [1, 10, 1])
  assert.equal(applyEnv(cfg, { X_SEARCH_MAX_QUERIES: '' }).maxQueries, undefined)
  assert.equal(applyEnv(cfg, { X_SEARCH_MONTHLY_CAP_USD: '999' }).monthlyCapUsd, 25)
  assert.throws(() => applyEnv(cfg, { X_SEARCH_DAILY_CAP_USD: 'lots' }))
})

// ── Req 3: plain text cells, dedupe, since_id ────────────────────────────────

test('cells starting with = + - @ (even after whitespace) are neutralized', () => {
  for (const s of ['=SUM(1)', '+1', '-5.5', '@all', ' =1', '\t=1', '\r+1']) assert.ok(cell(s).startsWith("'"), JSON.stringify(s))
  assert.equal(cell('hello =x'), 'hello =x')
  assert.equal(cell(undefined), '')
})

test('processResponse: neutralizes, validates handles, builds links from ids, skips retweets and repeats', () => {
  const seen = new Set()
  const r = processResponse('q', fixture.responses[0], seen)
  assert.equal(r.rows.length, 3) // the retweet is dropped
  assert.ok(r.rows[0][2].startsWith("'=HYPERLINK"))
  assert.equal(r.rows[0][1], 'https://x.com/alice_bets/status/1001')
  assert.ok(r.rows[0].length === 5)
  const r2 = processResponse('q2', fixture.responses[1], seen)
  assert.equal(r2.rows.length, 2) // 1002 already seen
  assert.equal(r2.rows[1][0], '') // invalid handle dropped
  assert.equal(r2.rows[1][1], 'https://x.com/i/status/2002')
})

test('a run writes values RAW only and advances since_id and seen only after the rows are written', async () => {
  const store = memoryStore()
  const r = await run({ cfg: baseCfg(), search: fixtureSearch(fixture), store, date: '2026-11-17', mode: 'dry-run' })
  assert.equal(r.rows.length, 5)
  assert.equal(store.tabs.get('2026-11-17').length, 5)
  assert.equal(store.state.since.size, 2)
  assert.ok([...store.state.since.values()].includes('2002'))
  assert.ok(store.state.seen.has('1002'))

  // second run: state says what was read; since_id is sent per query and ids never repeat
  // The fixture's tiny ids read as years old, so give the stored values recent ones.
  const recent = [idAt(Date.now() - 3600_000), idAt(Date.now() - 7200_000)]
  const since = new Map([...store.state.since.keys()].map((k, i) => [k, recent[i]]))
  const sent = []
  const store2 = { ...memoryStore(), loadState: async () => ({ ...store.state, since }), saveState: async () => {} }
  await run({ cfg: baseCfg(), search: async a => { sent.push(a.sinceId); return fixtureSearch(fixture)() }, store: store2, date: '2026-11-18', mode: 'dry-run' })
  assert.deepEqual(sent.sort(), [...recent].sort())
})

test('a since_id older than 6 days is not sent to X', async () => {
  const now = Date.parse('2026-12-25T12:00:00Z'), day = 86400_000
  assert.equal(usableSinceId(idAt(now - 6 * day), now), idAt(now - 6 * day))
  assert.equal(usableSinceId(idAt(now - 6 * day - 1), now), undefined)
  assert.equal(usableSinceId(undefined, now), undefined)

  // In a run: the old id is left out of the request, the recent one is sent.
  const first = memoryStore()
  await run({ cfg: baseCfg(), search: fixtureSearch(fixture), store: first, date: '2026-12-25', mode: 'dry-run' })
  const [a, b] = [...first.state.since.keys()]
  const since = new Map([[a, idAt(now - 30 * day)], [b, idAt(now - day)]])
  const sent = []
  const store = { ...memoryStore(), loadState: async () => ({ ...first.state, since }), saveState: async () => {} }
  await run({ cfg: baseCfg(), search: async x => { sent.push(x.sinceId); return { data: [], meta: {} } }, store, date: '2026-12-25', mode: 'dry-run', now: () => new Date(now) })
  assert.deepEqual(sent, [undefined, idAt(now - day)])
})

test('a failed sheet write leaves since_id and state untouched, and the run still records its cost', async () => {
  const store = memoryStore()
  let saved = null
  store.appendRows = async () => { throw new Error('sheet down') }
  store.saveState = async s => { saved = { since: s.since.size, seen: s.seen.size } }
  const origLog = console.log; console.log = () => {}
  const r = await run({ cfg: baseCfg(), search: fixtureSearch(fixture), store, date: '2026-11-17', mode: 'live' })
  console.log = origLog
  assert.deepEqual(saved, { since: 0, seen: 0 })
  assert.equal(r.stop, 'error')
  assert.equal(store.runs.length, 1)
})

test('Google store: RAW only, hidden _state tab, _runs tab, no formulas ever submitted as USER_ENTERED', async () => {
  const calls = []
  const origFetch = globalThis.fetch
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const sa = { client_email: 'sa@example.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ url: u, method: init.method ?? 'GET', body: init.body })
    const json = o => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) })
    if (u.includes('oauth2.googleapis.com')) return json({ access_token: 'g' })
    if (u.includes('fields=sheets.properties')) return json({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] })
    if (u.includes('/values/') && (init.method ?? 'GET') === 'GET') return json({ values: [] })
    return json({})
  }
  try {
    const store = await googleStore({ sa, sheetId: 'abcdefghijklmnopqrstuvwxyz' })
    await store.appendRows('2026-11-17', [['h', 'l', "'=1", 'd', 'q']])
    await store.saveState({ since: new Map([['k', '5']]), seen: new Map([['1', '2026-11-17']]) })
    await store.appendRun(['t'])
  } finally { globalThis.fetch = origFetch }
  const all = calls.filter(c => !c.url.includes('oauth2'))
  assert.ok(all.some(c => c.body?.includes('"hidden":true')), 'state tab is created hidden')
  assert.ok(all.some(c => decodeURIComponent(c.url).includes("'_runs'")))
  assert.ok(!all.some(c => /USER_ENTERED/.test(c.url)))
  for (const c of all.filter(c => /\/values\/.*(PUT|POST)/.test(c.method + c.url) && !c.url.includes(':clear'))) assert.match(c.url, /valueInputOption=RAW/)
  assert.ok(all.every(c => c.url.startsWith('https://sheets.googleapis.com/')))
})

// ── Req 5: cost caps ─────────────────────────────────────────────────────────

test('prices: $0.005 per post, $0.010 per user', () => {
  assert.equal(estimateMicro(1000, 0), 5_000_000)
  assert.equal(estimateMicro(100, 50), 1_000_000)
})

test('planRequest sizes the worst case under both caps and stops below X\'s 10-post minimum', () => {
  const m = d => toMicro(d)
  assert.equal(planRequest({ perQuery: 50, dailyLeftMicro: m(3), monthLeftMicro: m(25) }), 50)
  assert.equal(planRequest({ perQuery: 50, dailyLeftMicro: m(0.30), monthLeftMicro: m(25) }), 20)
  assert.equal(planRequest({ perQuery: 50, dailyLeftMicro: m(3), monthLeftMicro: m(0.14) }), 0)
  assert.equal(planRequest({ perQuery: 50, dailyLeftMicro: -5, monthLeftMicro: m(25) }), 0)
})

test('the daily cap stops the run before it is exceeded', async () => {
  const store = memoryStore({ spend: { dayMicro: toMicro(2.9), monthMicro: toMicro(2.9) } })
  let calls = 0
  const origLog = console.log; console.log = () => {}
  const r = await run({ cfg: baseCfg(), search: async () => { calls++; return { data: [] } }, store, date: '2026-11-17', mode: 'live' })
  console.log = origLog
  assert.equal(calls, 0)
  assert.equal(r.stop, 'daily cap')
})

test('the monthly cap stops the run, and a run never plans past the remaining dollars', async () => {
  const store = memoryStore({ spend: { dayMicro: 0, monthMicro: toMicro(24.5) } })
  const asked = []
  const origLog = console.log; console.log = () => {}
  const r = await run({ cfg: baseCfg(), search: async a => { asked.push(a.maxResults); return { data: [] } }, store, date: '2026-11-17', mode: 'live' })
  console.log = origLog
  assert.ok(asked.every(n => n * 15_000 <= toMicro(0.5)))
  assert.ok(asked.length > 0 || r.stop === 'monthly cap')
})

test('every run logs reads, users, dollars and month-to-date, and writes a _runs row', async () => {
  const store = memoryStore({ spend: { dayMicro: toMicro(1), monthMicro: toMicro(4) } })
  const lines = []
  const origLog = console.log; console.log = l => lines.push(l)
  await run({ cfg: baseCfg(), search: fixtureSearch(fixture), store, date: '2026-11-17', mode: 'dry-run' })
  console.log = origLog
  const s = JSON.parse(lines.at(-1))
  assert.equal(s.postReads, 7)
  assert.equal(s.userReads, 7)
  assert.equal(s.computedUsd, 0.09) // one post and one user repeat, billed once a day
  assert.equal(s.monthToDateUsd, 4.09)
  assert.equal(store.runs.length, 1)
  assert.equal(store.runs[0][6], 0.09)
})

// ── Req 6: dry run makes no network call ─────────────────────────────────────

test('dry run runs end to end with fetch disabled and no secrets', () => {
  const r = spawnSync(process.execPath, ['--import', path.join(here, 'fixtures/no-network.mjs'), path.join(here, 'x-search.mjs')],
    { env: { PATH: process.env.PATH, DRY_RUN: 'true', X_SEARCH_DATE: '2026-11-17' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /DRY RUN \(fixture, no X call, nothing written\)/)
  assert.match(r.stdout, /"event":"run"/)
})

test('a live run without its secrets fails before any X request, naming them without values', () => {
  const r = spawnSync(process.execPath, ['--import', path.join(here, 'fixtures/no-network.mjs'), path.join(here, 'x-search.mjs')],
    { env: { PATH: process.env.PATH, X_BEARER_TOKEN: 'abc' }, encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /GOOGLE_SERVICE_ACCOUNT_JSON/)
  assert.doesNotMatch(r.stderr + r.stdout, /abc/)
  assert.throws(() => requireSecrets({}), /X_BEARER_TOKEN/)
})

test('the workflow is a dry run unless explicitly made live, and a manual live run is small', () => {
  const wf = read('.github/workflows/x-search.yml')
  assert.match(wf, /cron: '7,27,47 \* \* \* \*'/)
  assert.match(wf, /workflow_dispatch/)
  assert.match(wf, /vars\.X_SEARCH_ENABLED == 'true'\)\) && 'false' \|\| 'true'/)
  assert.match(wf, /dry_run:[\s\S]*?default: true/)
  assert.match(wf, /max_queries:[\s\S]*?default: '3'/)
  assert.match(wf, /run_cap_usd:[\s\S]*?default: '0\.50'/)
  assert.match(wf, /max_posts_per_query:[\s\S]*?default: '10'/)
})

// ── Retention: post text must not outlive about a day ───────────────────────

const H = 3600_000
const NOW = Date.parse('2026-11-19T13:30:00Z')
const iso = hoursAgo => new Date(NOW - hoursAgo * H).toISOString()
const OTHER = ['_state', '_runs', 'Leads', 'Sheet1', '2026-11-01']  // 2026-11-01 matches the name pattern but the job did not create it
const RECORDS = new Map([['2026-11-17', iso(48)], ['2026-11-18', iso(23.9)], ['2026-11-19', iso(1)]])

test('expiredTabs: recorded tabs at least 20h old go; younger ones stay', () => {
  assert.deepEqual(expiredTabs(RECORDS, NOW).sort(), ['2026-11-17', '2026-11-18'])
  assert.deepEqual(expiredTabs(new Map([['2026-11-18', iso(19.9)]]), NOW), [])
  assert.deepEqual(expiredTabs(new Map([['2026-11-18', iso(20)]]), NOW), ['2026-11-18'])
})

test('expiredTabs never returns a tab the job did not record, or a non-date name even if recorded', () => {
  assert.deepEqual(expiredTabs(new Map(), NOW), [])
  assert.deepEqual(expiredTabs(new Map([['Leads', iso(99)], ['_state', iso(99)], ['_runs', iso(99)], ['2026-11-10 copy', iso(99)], ['2026-11-18', 'garbage']]), NOW), [])
})

const runAt = (store, mode, now = new Date(NOW)) => {
  const lines = []; const orig = console.log; console.log = l => lines.push(l)
  return run({ cfg: baseCfg(), search: fixtureSearch(fixture), store, date: '2026-11-19', mode, now: () => now }).finally(() => { console.log = orig }).then(r => ({ r, last: JSON.parse(lines.at(-1)) }))
}

test('a live run deletes the old recorded tabs after writing; Leads, _state, _runs and unrecorded tabs are never touched', async () => {
  const store = memoryStore({ existingTabs: [...OTHER, ...RECORDS.keys()], tabRecords: RECORDS })
  const { last } = await runAt(store, 'live')
  assert.deepEqual(store.deletedTabs.sort(), ['2026-11-17', '2026-11-18'])
  for (const t of [...OTHER, '2026-11-19']) assert.ok(store.tabs.has(t), t)
  assert.deepEqual(last.tabsDeleted.sort(), ['2026-11-17', '2026-11-18'])
  // the records of deleted tabs are dropped; today's tab (first write now) is recorded
  assert.deepEqual([...store.state.tabs.keys()].sort(), ['2026-11-19'])
})

test('a brand-new day tab is recorded with its first-write time and not deleted by the run that wrote it', async () => {
  const store = memoryStore()
  await runAt(store, 'live')
  assert.equal(store.state.tabs.get('2026-11-19'), new Date(NOW).toISOString())
  assert.deepEqual(store.deletedTabs, [])
})

test('a dry run deletes nothing and logs what it would delete', async () => {
  const store = memoryStore({ existingTabs: [...OTHER, ...RECORDS.keys()], tabRecords: RECORDS })
  const { last } = await runAt(store, 'dry-run')
  assert.deepEqual(store.deletedTabs, [])
  for (const t of [...OTHER, ...RECORDS.keys()]) assert.ok(store.tabs.has(t), t)
  assert.deepEqual(last.tabsWouldDelete.sort(), ['2026-11-17', '2026-11-18'])
  assert.deepEqual(last.tabsDeleted, [])
})

test('retention runs even when the write failed: old post text never waits on a good search', async () => {
  const store = memoryStore({ existingTabs: [...RECORDS.keys()], tabRecords: RECORDS })
  store.appendRows = async () => { throw new Error('sheet down') }
  await runAt(store, 'live')
  assert.deepEqual(store.deletedTabs.sort(), ['2026-11-17', '2026-11-18'])
})

test('Google store: tab records round-trip through _state, and deleting sends deleteSheet only for day-named tabs asked for', async () => {
  const calls = []
  const origFetch = globalThis.fetch
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const sa = { client_email: 'sa@example.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  const sheets = [['_state', 1], ['_runs', 2], ['Leads', 3], ['2026-11-17', 4], ['2026-11-19', 5]].map(([title, sheetId]) => ({ properties: { sheetId, title, hidden: title === '_state' } }))
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ url: u, method: init.method ?? 'GET', body: init.body })
    const json = o => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) })
    if (u.includes('oauth2.googleapis.com')) return json({ access_token: 'g' })
    if (u.includes('fields=sheets.properties')) return json({ sheets })
    if (u.includes('_state') && u.includes('/values/') && (init.method ?? 'GET') === 'GET') return json({ values: [['tab', '2026-11-17', iso(30)]] })
    return json({})
  }
  try {
    const store = await googleStore({ sa, sheetId: 'abcdefghijklmnopqrstuvwxyz' })
    const st = await store.loadState()
    assert.deepEqual([...st.tabs], [['2026-11-17', iso(30)]])
    await store.saveState({ since: new Map(), seen: new Map(), tabs: st.tabs })
    await store.deleteTabs(['2026-11-17', '_state', 'Leads'])  // the guard drops the two that are not day tabs
  } finally { globalThis.fetch = origFetch }
  const del = calls.filter(c => String(c.body ?? '').includes('deleteSheet'))
  assert.equal(del.length, 1)
  assert.deepEqual(JSON.parse(del[0].body).requests, [{ deleteSheet: { sheetId: 4 } }])
  assert.ok(calls.some(c => String(c.body ?? '').includes('"tab"') && c.url.includes('valueInputOption=RAW')))
  assert.ok(calls.every(c => c.url.startsWith('https://sheets.googleapis.com/') || c.url.includes('oauth2.googleapis.com')))
})

test('SAFETY: the X request asks for no location or profile fields beyond what the five columns need', () => {
  const src = read('scripts/x-search-client.mjs')
  assert.match(src, /'tweet\.fields': 'created_at,author_id,referenced_tweets'/)
  assert.match(src, /'user\.fields': 'username'/)
  assert.match(src, /expansions: 'author_id'/)
  const code = src.split('/** Public profiles')[0].split('\n').filter(l => !l.trim().startsWith('//')).join('\n')
  assert.doesNotMatch(code, /geo|place|location|public_metrics|description|entities|profile/i)
  assert.match(src, /'user\.fields': 'url,entities' \}/) // the email finder's lookup: bio links, nothing else
})

// ── Candidates, caps and actual cost ─────────────────────────────────────────

const quiet = async fn => { const o = console.log; const lines = []; console.log = l => lines.push(l); try { return { r: await fn(), lines } } finally { console.log = o } }

test('a repeat handle updates "times seen" only, and "scout status" is never overwritten', async () => {
  const existing = ['Alice_Bets', 'u1', 'https://x.com/alice_bets/status/1', 'old query', 'old group', '2026-11-01', 2, 'done']
  const cands = memoryCandidates(QROWS, [existing])
  await quiet(() => run({ cfg: baseCfg(), search: fixtureSearch(fixture), store: memoryStore(), cands, date: '2026-12-22', mode: 'live' }))
  assert.deepEqual(cands.rows[0], [...existing.slice(0, 6), 3, 'done'])
  assert.equal(cands.rows.filter(r => r[0].toLowerCase() === 'alice_bets').length, 1)
  const plan = planCandidates([], [{ handle: 'bob', userId: 'u', link: 'l', query: 'q', group: 'g' }, { handle: 'BOB', userId: 'u', link: 'l2', query: 'q', group: 'g' }], 'd')
  assert.deepEqual(plan.appends, [['bob', 'u', 'l', 'q', 'g', 'd', 2]])
})

test('post text never reaches Candidates, _runs or the log', async () => {
  const cands = memoryCandidates(QROWS), store = memoryStore()
  const { lines } = await quiet(() => run({ cfg: baseCfg(), search: fixtureSearch(fixture), store, cands, date: '2026-12-22', mode: 'live' }))
  const texts = fixture.responses.flatMap(r => r.data.map(d => d.text))
  const out = JSON.stringify([cands.rows, store.runs, lines])
  for (const text of texts) assert.ok(!out.includes(text.slice(0, 20)), text)
  assert.ok(!lines.join().includes('alice_bets'), 'no handles in the public log')
  assert.ok(cands.rows.length > 0 && cands.rows.every(r => r.length === 7))
})

test('Google candidates: only column G of an old row is written, and nothing is ever cleared or deleted', async () => {
  const calls = []
  const origFetch = globalThis.fetch
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const sa = { client_email: 'sa@example.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  globalThis.fetch = async (url, init = {}) => {
    const u = decodeURIComponent(String(url)); calls.push({ url: u, method: init.method ?? 'GET', body: init.body })
    const json = o => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) })
    if (u.includes('oauth2.googleapis.com')) return json({ access_token: 'g' })
    if (u.includes('fields=sheets.properties')) return json({ sheets: [{ properties: { sheetId: 1, title: 'Candidates' } }, { properties: { sheetId: 2, title: 'Queries' } }] })
    if (u.includes("'Candidates'!A2:G")) return json({ values: [['bob', 'u', 'l', 'q', 'g', 'd', 1]] })
    return json({})
  }
  try {
    const c = await googleCandidates({ sa, sheetId: 'abcdefghijklmnopqrstuvwxyz', seedQueries: [] })
    assert.deepEqual(await c.upsert([{ handle: 'bob', userId: 'u', link: 'l2', query: 'q', group: 'g' }], 'd2'), { added: 0, updated: 1 })
  } finally { globalThis.fetch = origFetch }
  const writes = calls.filter(c => c.method !== 'GET' && !c.url.includes('oauth2'))
  assert.equal(writes.length, 1)
  assert.match(writes[0].url, /'Candidates'!G2\?valueInputOption=RAW/)
})

test('a run appends only the seed queries the Queries tab lacks, and writes no existing row', async () => {
  const seeds = [{ query: 'my bot', group: 'a' }, { query: '"my picks" NFL', group: 'b' }, { query: 'new one', group: 'b' }]
  const header = ['query', 'group', 'active']
  assert.deepEqual(missingSeeds([header, ['My Bot ', 'x', 'no'], ['"my picks" NFL', 'b', 'yes']], seeds), [['new one', 'b', 'yes']])

  const origFetch = globalThis.fetch
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const sa = { client_email: 'sa@example.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  const writesFor = async rows => {
    const writes = []
    globalThis.fetch = async (url, init = {}) => {
      const u = decodeURIComponent(String(url)), method = init.method ?? 'GET'
      const json = o => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) })
      if (u.includes('oauth2.googleapis.com')) return json({ access_token: 'g' })
      if (u.includes('fields=sheets.properties')) return json({ sheets: [{ properties: { sheetId: 1, title: 'Candidates' } }, { properties: { sheetId: 2, title: 'Queries' } }] })
      if (method !== 'GET') writes.push({ url: u, method, values: JSON.parse(init.body).values })
      return json(u.includes("'Queries'!A1:C") ? { values: rows } : {})
    }
    await googleCandidates({ sa, sheetId: 'abcdefghijklmnopqrstuvwxyz', seedQueries: seeds })
    return writes
  }
  try {
    const writes = await writesFor([header, ['my bot', 'a', 'no']])
    assert.equal(writes.length, 1)
    assert.match(writes[0].url, /'Queries'!A1:append\?valueInputOption=RAW&insertDataOption=INSERT_ROWS/)
    assert.deepEqual(writes[0].values, [['"my picks" NFL', 'b', 'yes'], ['new one', 'b', 'yes']])
    assert.deepEqual(await writesFor([header, ...seeds.map(s => [s.query, s.group, 'no'])]), [])
  } finally { globalThis.fetch = origFetch }
})

test('tracker handles and DFS accounts are never listed as candidates', async () => {
  const known = trackerHandles([[['ID', 'Handle', 'contact channel'], ['L1', '@Alice_Bets', 'X @predmkt (site); mail a@b.com'], ['L2', 'x', 'https://x.com/Carol/status/1']]])
  assert.deepEqual([...known].sort(), ['alice_bets', 'carol', 'predmkt', 'x'])
  const body = { data: [{ id: '1', author_id: 'a', text: 'my PrizePicks slip' }, { id: '2', author_id: 'b', text: 'my picks' }], includes: { users: [{ id: 'a', username: 'dfsfan' }, { id: 'b', username: 'bettor' }] } }
  assert.deepEqual(processResponse('q', body, new Set()).found.map(f => f.handle), ['bettor'])
  const cands = Object.assign(memoryCandidates(QROWS), { loadKnown: async () => new Set(['bettor']) })
  await quiet(() => run({ cfg: baseCfg(), search: async () => body, store: memoryStore(), cands, date: '2026-12-28', mode: 'live' }))
  assert.equal(cands.rows.length, 0)
  let asked = 0
  cands.loadKnown = async () => { throw new Error('not shared') }
  const { r } = await quiet(() => run({ cfg: baseCfg(), search: async () => { asked++; return body }, store: memoryStore(), cands, date: '2026-12-28', mode: 'live' }))
  assert.equal(asked, 0)
  assert.match(r.error.message, /not shared/)
})

test('daily and monthly caps stop the job, counting actual cost when it is higher than the computed price', async () => {
  let calls = 0
  const search = async () => { calls++; return { data: [] } }
  for (const [spend, stop] of [[{ dayMicro: toMicro(3), monthMicro: toMicro(3) }, 'daily cap'], [{ dayMicro: 0, monthMicro: toMicro(25) }, 'monthly cap']]) {
    const { r } = await quiet(() => run({ cfg: baseCfg(), search, store: memoryStore({ spend }), date: '2026-12-22', mode: 'live' }))
    assert.equal(r.stop, stop)
  }
  assert.equal(calls, 0)
  // Actual cost is read every tenth billed query: a $3 drop seen there stops the run at the daily cap.
  let id = 0, reads = 0
  const billed = async () => ({ data: [{ id: String(++id), author_id: 'a', text: 't' }] })
  const cands = memoryCandidates(Array.from({ length: 25 }, (_, i) => [`model number ${i}`, 'g', 'yes']))
  const { r } = await quiet(() => run({ cfg: baseCfg(), search: billed, credits: async () => (++reads === 1 ? 70 : 67), cands, store: memoryStore(), date: '2026-12-22', mode: 'live' }))
  assert.equal(r.stop, 'daily cap')
  assert.equal(id, 10)
  assert.equal(reads, 3) // before, the tenth billed query, the end
  assert.equal(r.runMicro, toMicro(3))
  // Queries that return nothing cost nothing and add no balance reads.
  reads = 0
  await quiet(() => run({ cfg: baseCfg(), search: async () => ({ data: [] }), credits: async () => { reads++; return 70 }, cands, store: memoryStore(), date: '2026-12-22', mode: 'live' }))
  assert.equal(reads, 2)
})

test('fail closed: unreadable balance, no credits, or a refused call, with no retry', async () => {
  let calls = 0
  const search = async () => { calls++; return { data: [] } }
  const bad = await quiet(() => run({ cfg: baseCfg(), search, credits: async () => { throw new Error('X credit balance answered 500') }, store: memoryStore(), date: '2026-12-22', mode: 'live' }))
  assert.equal(bad.r.stop, 'cost unreadable')
  const empty = await quiet(() => run({ cfg: baseCfg(), search, credits: async () => 0, store: memoryStore(), date: '2026-12-22', mode: 'live' }))
  assert.equal(empty.r.stop, 'no X credits')
  assert.equal(calls, 0)
  const store = memoryStore()
  const refused = await quiet(() => run({ cfg: baseCfg(), search: async () => { calls++; throw new Error('X search answered 402: credits') }, store, date: '2026-12-22', mode: 'live' }))
  assert.ok(refused.r.error)
  assert.equal(calls, 1)
  assert.equal(store.state.meta.get('blockedDate'), '2026-12-22')
  const again = await quiet(() => run({ cfg: baseCfg(), search, store: memoryStore({ meta: store.state.meta }), date: '2026-12-22', mode: 'live' }))
  assert.equal(again.r.skipped, 'X refused a call earlier today')
  await assert.rejects(xCredits('t', async () => ({ ok: true, json: async () => ({ data: {} }) }))(), /total_balance/)
})

test('schedule: every 3 hours at $10 for fourteen days, then once a day at $3', async () => {
  const cfg = validateConfig(JSON.parse(read('data/x-search-queries.json')))
  const at = async (iso, meta) => {
    const store = memoryStore({ meta: new Map(meta) })
    const { r, lines } = await quiet(() => run({ cfg, search: async () => ({ data: [] }), store, date: iso.slice(0, 10), mode: 'live', trigger: 'schedule', now: () => new Date(iso) }))
    return { r, store, s: JSON.parse(lines.at(-1)) }
  }
  const first = await at('2026-12-22T06:00:00Z', [])
  assert.equal(first.s.dailyCapUsd, 10)
  assert.equal(first.store.state.meta.get('firstScheduledDate'), '2026-12-22')
  const started = [['firstScheduledDate', '2026-12-22']]
  assert.equal((await at('2026-12-23T08:00:00Z', [...started, ['lastSearchAt', '2026-12-23T06:00:00Z']])).r.skipped, 'not due yet')
  assert.equal((await at('2027-01-04T09:00:00Z', [...started, ['lastSearchAt', '2027-01-04T06:00:00Z']])).s.dailyCapUsd, 10)
  assert.equal((await at('2027-01-05T00:10:00Z', started)).s.dailyCapUsd, 3)
  assert.equal((await at('2027-01-05T15:00:00Z', [...started, ['lastSearchAt', '2027-01-05T00:10:00Z']])).r.skipped, 'already searched today')
})

test('retired queries are set to "no" and never seeded again', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../data/x-search-queries.json', import.meta.url), 'utf8'))
  assert.equal(cfg.retiredQueries.length, 3)
  const rows = [['query', 'group', 'active'], [cfg.retiredQueries[0], 'g', 'yes'], ['keep me', 'g', 'yes'], [cfg.retiredQueries[1], 'g', 'no'], [cfg.retiredQueries[2].toUpperCase(), 'g', 'yes']]
  assert.deepEqual(retiredRows(rows, cfg.retiredQueries), [2, 5])
  const added = missingSeeds([], cfg.seedQueries).map(r => r[0])
  assert.ok(cfg.retiredQueries.every(q => !added.includes(q)))
  assert.throws(() => validateConfig({ ...cfg, seedQueries: [...cfg.seedQueries, { query: cfg.retiredQueries[0], group: 'g' }] }), /retired/)
})

test('spend: email finder rows count toward the month, not the search day', () => {
  const row = (date, mode, est, actual = '') => ['t', date, mode, 0, 0, 0, est, 0, 0, 'done', actual]
  assert.deepEqual(sumSpend([row('2026-12-28', 'live', 2), row('2026-12-28', 'email', 1, 1.5), row('2026-12-01', 'email', 1), row('2026-11-30', 'live', 9)], '2026-12-28'),
    { dayMicro: 2_000_000, emailDayMicro: 1_500_000, monthMicro: 4_500_000 })
})
