import fs from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bioLinks, extractEmails, findEmail, isPublicIp, pageFetcher, parseHandles, pickAccounts, planAccounts, rateEmail, robotsAllows, rowsToSkip, runFinder, skipReason, safeUrl, NONE } from './x-email-finder.mjs'
import { xUsers } from './x-search-client.mjs'

test('accounts: candidates plus included, never an excluded or already written one', () => {
  assert.deepEqual(parseHandles('@alice, bob\n bad-handle waytoolonghandle_1'), ['alice', 'bob'])
  const got = pickAccounts({ candidates: ['Alice', 'bob', 'carol', "'dan"], accounts: [['erin', 'yes'], ['BOB', 'no'], ['alice', 'yes']], done: ['Carol'] })
  assert.deepEqual(got, ['Alice', 'dan', 'erin'])
  assert.deepEqual(planAccounts([['bob', 'yes']], ['alice', 'bob', 'zed'], ['BOB', 'zed']), { appends: [['zed', 'no'], ['alice', 'yes']], excludeRows: [2] })
})

test('only public web addresses are fetched, and never social sites or GitHub', () => {
  for (const u of ['http://127.0.0.1/', 'http://[::1]/', 'http://localhost/', 'http://db.internal/', 'ftp://a.com/', 'http://a.com:8080/', 'https://github.com/x', 'https://someone.github.io/', 'https://x.com/a', 'mailto:a@b.co']) assert.equal(safeUrl(u), null, u)
  assert.ok(safeUrl('https://mysite.com/contact'))
  for (const ip of ['10.0.0.1', '169.254.169.254', '192.168.1.1', '172.20.0.1', '127.0.0.1', '::1', 'fd00::1', '::ffff:127.0.0.1']) assert.equal(isPublicIp(ip), false, ip)
  assert.equal(isPublicIp('93.184.216.34'), true)
})

test('robots.txt: our group or *, longest rule wins', () => {
  const r = 'User-agent: *\nDisallow: /private\nAllow: /private/ok\nDisallow: /*.pdf$\n\nUser-agent: other\nDisallow: /'
  assert.equal(robotsAllows(r, '/contact'), true)
  assert.equal(robotsAllows(r, '/private/x'), false)
  assert.equal(robotsAllows(r, '/private/ok'), true)
  assert.equal(robotsAllows(r, '/a.pdf'), false)
  assert.equal(robotsAllows('User-agent: ContactPageReader\nDisallow: /\nUser-agent: *\nAllow: /', '/'), false)
})

test('addresses: visible ones only; platform, vendor, third-party and GitHub addresses are refused', () => {
  assert.deepEqual(extractEmails('<a href="mailto:Me@Picks.com?subject=x">mail</a> hi&#64;picks.com <script>a@sentry.io</script> <!-- b@c.com -->').sort(), ['hi@picks.com', 'me@picks.com'])
  const own = new URL('https://picks.com/contact'), hub = new URL('https://linktr.ee/picks')
  assert.ok(rateEmail('hello@picks.com', own) !== null)
  assert.ok(rateEmail('picksguy@gmail.com', own) !== null)
  assert.ok(rateEmail('biz@otherbrand.com', hub) !== null)
  for (const [e, page] of [['privacy@vendor.com', own], ['support@linktr.ee', hub], ['support@whop.com', new URL('https://whop.com/picks')], ['a@users.noreply.github.com', own], ['noreply@picks.com', own], ['logo@2x.png', own]]) assert.equal(rateEmail(e, page), null, e)
  assert.equal(rateEmail('support@bigsite.com', new URL('https://bigsite.com/u/picks'), true), null)
})

const web = pages => async url => (url in pages ? { url: new URL(url), html: pages[url] } : null)

test('a link-in-bio is followed to the site it links to, and its contact page', async () => {
  const seen = []
  const fetchPage = web({
    'https://linktr.ee/picks': '<a href="https://mypicks.com/">site</a> <a href="https://whop.com/picks">join</a> <a href="https://instagram.com/p">ig</a>',
    'https://mypicks.com/': '<a href="/reach-us">Contact</a>',
    'https://mypicks.com/reach-us': 'write team@mypicks.com',
    'https://mypicks.com/privacy': 'privacy@mypicks.com',
    'https://whop.com/picks': 'no address here',
  })
  const hit = await findEmail(['https://linktr.ee/picks'], u => { seen.push(u); return fetchPage(u) })
  assert.deepEqual(hit, { email: 'team@mypicks.com', url: 'https://mypicks.com/reach-us' })
  assert.ok(!seen.some(u => /instagram|whop\.com\/(contact|terms|privacy|about)|linktr\.ee\/(contact|about)/.test(u)))
  assert.equal(await findEmail([], fetchPage), null)
})

test('fetching obeys robots.txt, checks redirects and refuses private addresses', async () => {
  const calls = []
  const res = (status, body = '', headers = {}) => new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } })
  const fetchFn = async (url, init) => {
    calls.push(url.href)
    assert.equal(init.method, undefined)
    assert.equal(init.headers.Cookie, undefined)
    if (url.pathname === '/robots.txt') return url.hostname === 'down.com' ? res(503) : res(200, 'User-agent: *\nDisallow: /no')
    if (url.pathname === '/jump') return res(302, '', { location: 'http://127.0.0.1/admin' })
    return res(200, 'ok')
  }
  const get = pageFetcher({ fetchFn, lookup: async h => [{ address: h === 'inside.com' ? '10.0.0.5' : '93.184.216.34' }] })
  assert.equal((await get('https://a.com/yes')).html, 'ok')
  for (const u of ['https://a.com/no', 'https://a.com/jump', 'https://down.com/', 'https://inside.com/']) assert.equal(await get(u), null, u)
  assert.ok(!calls.some(u => /127\.0\.0\.1|inside\.com|a\.com\/no$/.test(u)))
})

test('bio links: the profile website and links in the bio, expanded', () => {
  assert.deepEqual(bioLinks({ url: 'https://t.co/a', entities: { url: { urls: [{ expanded_url: 'https://a.com' }] }, description: { urls: [{ expanded_url: 'https://b.com' }] } } }), ['https://a.com', 'https://b.com'])
})

test('press, billing, dispute, corrections, platform, UK/EU and another company\'s terms-page addresses are skipped', () => {
  const own = new URL('https://picks.com/contact')
  for (const [e, why] of [['press@picks.com', 'press'], ['media.team@picks.com', 'press'], ['billing@picks.com', 'billing'], ['disputes@picks.com', 'dispute'], ['corrections@picks.com', 'corrections'],
    ['x@kalshi.com', 'platform'], ['hi@picks.co.uk', 'uk or eu domain'], ['hi@picks.de', 'uk or eu domain'], ['hi@picks.eu', 'uk or eu domain']]) {
    assert.equal(skipReason(e, own), why, e)
    assert.equal(rateEmail(e, own), null, e)
  }
  assert.equal(skipReason('pranav@picks.com', own), null)
  const terms = new URL('https://bigdata.com/terms')
  assert.equal(skipReason('fp.admin@bigdata.com', terms, ['joepicks', 'Joe']), 'terms page of another company')
  assert.equal(skipReason('hello@bigdata.com', terms, ['BigDataHQ']), null)
  assert.deepEqual(rowsToSkip([['joe', 'fp.admin@bigdata.com', 'https://bigdata.com/terms', 'd'], ['amy', 'amy@amy.com', 'https://amy.com/', 'd'], ['bo', 'skipped: press', 'https://bo.com/', 'd'], ['cy', NONE, '', 'd']]), [{ row: 2, reason: 'terms page of another company' }])
})

const memoryStore = ({ candidates = [], accounts = [], done = [], emails = [], runs = [] } = {}) => {
  const out = { rows: [], accountsRows: accounts.map(r => [...r]), runRows: runs.map(r => [...r]), skipped: [] }
  return Object.assign(out, {
    emails: async () => emails, markSkipped: async s => out.skipped.push(...s),
    runs: async () => out.runRows, appendRun: async r => out.runRows.push(r),
    candidates: async () => candidates, accounts: async () => out.accountsRows, done: async () => [...done, ...out.rows.map(r => r[0])],
    saveAccounts: async ({ appends, excludeRows }) => { for (const r of excludeRows) out.accountsRows[r - 2][1] = 'no'; out.accountsRows.push(...appends) },
    appendEmails: async rows => out.rows.push(...rows),
  })
}

test('a run writes one row per handle, including none found, and never looks up an excluded one', async () => {
  const store = memoryStore({ candidates: ['alice', 'bob', 'gone', 'nope'] })
  const asked = []
  const users = async names => { asked.push(...names); return { data: names.filter(n => n !== 'gone').map(n => ({ username: n, url: `https://${n}.com` })) } }
  const balances = [50, 49.97]
  const r = await runFinder({ store, users, credits: async () => balances.shift(), find: async links => (links[0].includes('alice') ? { email: 'hi@alice.com', url: links[0] } : null), date: '2026-12-28', monthlyCapUsd: 60, exclude: ['nope'] })
  assert.deepEqual(asked, ['alice', 'bob', 'gone'])
  assert.deepEqual(store.rows.map(x => [x[0], x[1]]), [['alice', 'hi@alice.com'], ['bob', NONE], ['gone', NONE]])
  assert.deepEqual([r.emails, r.noneFound, r.computedUsd, r.actualUsd], [1, 2, 0.02, 0.03])
  assert.doesNotMatch(JSON.stringify(r), /alice|bob|@/, 'the summary that is logged has counts only')
  // next day: nothing left, nothing bought
  const again = await runFinder({ store, users: async () => { throw new Error('called') }, credits: async () => { throw new Error('called') }, find: async () => null, date: '2026-12-29', monthlyCapUsd: 60 })
  assert.equal(again.toLookUp, 0)
})

test('$1 a day, inside the monthly cap shared with the search, and no balance means no lookup', async () => {
  const candidates = Array.from({ length: 450 }, (_, i) => `u${i}`)
  let asked = 0
  const users = async names => { assert.ok(names.length <= 100); asked += names.length; return { data: names.map(username => ({ username })) } }
  const run = (store, date, credits = async () => 50) => runFinder({ store, users, credits, find: async () => null, date, monthlyCapUsd: 60 })
  const store = memoryStore({ candidates })
  const first = await run(store, '2026-12-28')
  assert.deepEqual([asked, first.stoppedBecause, first.computedUsd], [100, 'daily cap', 1])
  assert.deepEqual(store.runRows.map(r => [r[1], r[2], r[6]]), [['2026-12-28', 'email', 1]])
  assert.equal((await run(store, '2026-12-28')).stoppedBecause, 'daily cap')
  assert.equal(asked, 100, 'a second run the same day buys nothing')
  // the search's $59.75 this month leaves 25 lookups
  const near = memoryStore({ candidates, runs: [['t', '2026-12-02', 'live', 1, 1, 1, 59.75, 0, 0, 'done', '']] })
  assert.equal((await run(near, '2026-12-28')).stoppedBecause, 'monthly cap')
  assert.equal(asked, 125)
  await assert.rejects(run(memoryStore({ candidates }), 'd', async () => 0))
  assert.equal(asked, 125)
})

test('lookups bought before "_runs" recorded them are counted once, from the Emails dates', async () => {
  const emails = Array.from({ length: 300 }, (_, i) => [`u${i}`, NONE, '', '2026-12-28'])
  const store = memoryStore({ candidates: ['zed'], emails })
  const go = () => runFinder({ store, users: async () => { throw new Error('called') }, credits: async () => 50, find: async () => null, date: '2026-12-28', monthlyCapUsd: 60 })
  assert.equal((await go()).stoppedBecause, 'daily cap')
  await go()
  assert.deepEqual(store.runRows.map(r => [r[1], r[2], r[6], r[9]]), [['2026-12-28', 'email', 3, 'backfill']])
})

test('SAFETY: user lookup is a GET with the app token; the workflow uses only that X secret', async () => {
  let call
  await xUsers('tok', async (url, init) => { call = { url, init }; return { ok: true, json: async () => ({ data: [] }) } })(['a', 'b'])
  assert.equal(call.url.origin + call.url.pathname, 'https://api.x.com/2/users/by')
  assert.equal(call.url.searchParams.get('usernames'), 'a,b')
  assert.equal(call.init.method, undefined)
  assert.equal(call.init.headers.Authorization, 'Bearer tok')
  const wf = fs.readFileSync(new URL('../.github/workflows/x-email-finder.yml', import.meta.url), 'utf8')
  assert.deepEqual([...new Set(wf.match(/secrets\.X_[A-Z_]+/g))], ['secrets.X_BEARER_TOKEN'])
})
