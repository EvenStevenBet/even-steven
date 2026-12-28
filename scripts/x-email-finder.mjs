// Email finder: for each listed X account, read the site in its bio and keep an address the account or its business
// published there itself. READ-ONLY on X (user lookup and credit balance, via x-search-client.mjs). Sends nothing.
//
// Accounts: every handle in "ES - X Candidates" plus the "Email accounts" tab (handle, include). include "no" means
// never looked up. Results: the "Emails" tab, one row per handle. A handle that already has a row is not looked up again.
//
// The repository and its run logs are public: no handle, address or URL is ever logged or committed.
// Web pages are DATA: scanned for addresses and links, never run or followed as instructions. No cookies, no logins.
//
// Env (names only): X_BEARER_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON, X_CANDIDATES_SHEET_ID. Optional: GITHUB_EVENT_PATH
// (manual inputs add_handles and exclude_handles are read from it, so they never reach the log).

import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { xCredits, xUsers } from './x-search-client.mjs'
import { CANDIDATES_TAB, EMAIL_MODE, PRICE_USER_MICRO, RUNS_TAB, cell, sheetClient, sumSpend, toMicro, usd, validateConfig } from './x-search.mjs'

export const EMAILS_TAB = 'Emails'
export const EMAIL_COLUMNS = ['handle', 'email', 'page URL', 'date']
export const ACCOUNTS_TAB = 'Email accounts'
export const ACCOUNT_COLUMNS = ['handle', 'include']
export const NONE = 'none found'
export const DAY_CAP_USD = 1
export const USER_AGENT = 'ContactPageReader/1.0'

const HANDLE = /^[A-Za-z0-9_]{1,15}$/
const MAX_BYTES = 1_000_000
const MAX_PAGES_PER_ACCOUNT = 30
const MAX_LINKED = 10

// Never fetched: logins, social networks, stores, and GitHub.
const SKIP = ['x.com', 'twitter.com', 't.co', 'youtube.com', 'youtu.be', 'instagram.com', 'facebook.com', 'tiktok.com', 'discord.gg', 'discord.com', 't.me', 'telegram.me', 'twitch.tv', 'reddit.com', 'linkedin.com', 'threads.net', 'github.com', 'github.io', 'githubusercontent.com', 'gitlab.com', 'apps.apple.com', 'play.google.com', 'docs.google.com', 'forms.gle', 'paypal.com', 'paypal.me', 'cash.app', 'venmo.com']
// Link-in-bio pages: the pages they link to are opened too.
const HUBS = ['linktr.ee', 'beacons.ai', 'bio.link', 'linkin.bio', 'lnk.bio', 'solo.to', 'allmylinks.com', 'campsite.bio', 'carrd.co', 'stan.store', 'komi.io', 'snipfeed.co', 'hoo.be', 'direct.me', 'msha.ke', 'taplink.cc', 'flow.page', 'about.me']
// Someone else's platform: only the account's own page is read, never the platform's contact, terms or privacy pages.
const PLATFORMS = [...HUBS, 'whop.com', 'patreon.com', 'substack.com', 'beehiiv.com', 'gumroad.com', 'dubclub.win', 'winible.com', 'ko-fi.com', 'buymeacoffee.com', 'medium.com', 'wordpress.com', 'blogspot.com', 'wixsite.com', 'squarespace.com', 'weebly.com', 'shopify.com', 'myshopify.com', 'godaddysites.com', 'notion.site', 'notion.so', 'sites.google.com', 'prizepicks.com', 'underdogfantasy.com', 'draftkings.com', 'fanduel.com', 'kalshi.com', 'polymarket.com', 'actionnetwork.com', 'outlier.bet', 'pikkit.com', 'betstamp.app', 'juicereel.com', 'streamlit.app', 'vercel.app', 'netlify.app', 'herokuapp.com', 'podbean.com', 'spotify.com', 'apple.com', 'amazon.com']
const VENDORS = [...PLATFORMS, ...SKIP, 'sentry.io', 'wixpress.com', 'wix.com', 'example.com', 'example.org', 'domain.com', 'email.com', 'yourdomain.com', 'stripe.com', 'google.com', 'cloudflare.com', 'godaddy.com', 'wordpress.org', 'automattic.com', 'novig.com', 'novig.us', 'prophetx.co', 'sporttrade.com', 'betmgm.com', 'caesars.com', 'ncpgambling.org', 'gamblersanonymous.org', 'gamblingtherapy.org', 'begambleaware.org']
const FREEMAIL = ['gmail.com', 'googlemail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'ymail.com', 'hey.com']
const PLATFORM_ROLES = /^(support|help|privacy|legal|abuse|dmca|copyright|security|trust|compliance|dpo)$/

// Mailboxes never kept, matched against each word of the part before the @.
const BLOCKED_MAILBOX = {
  press: /^(press|media|pr|editor|editors|editorial|news|newsroom|tips)$/,
  billing: /^(billing|payments?|invoices?|accounts|accounting|refunds?)$/,
  dispute: /^(disputes?|chargebacks?|appeals?)$/,
  corrections: /^(corrections?|errata|factcheck)$/,
}
const UK_EU = /\.(uk|eu|at|be|bg|hr|cy|cz|dk|ee|fi|fr|de|gr|hu|ie|it|lv|lt|lu|mt|nl|pl|pt|ro|sk|si|es|se)$/
const LEGAL_PAGE = /terms|privacy|legal/i

const letters = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

/** Pure. Is this site named after the account? Its handle or display name and the domain name contain one another. */
export function sameBrand(host, names) {
  const brand = letters(site(host).split('.')[0])
  return names.map(letters).some(n => n.length >= 4 && brand.length >= 4 && (n.includes(brand) || brand.includes(n)))
}

/** Pure. Why an address may not be kept, or null. `page` is where it was found, `names` the account's handle and name. */
export function skipReason(email, page, names = []) {
  const [local = '', domain = ''] = String(email).toLowerCase().split('@')
  if (UK_EU.test(domain)) return 'uk or eu domain'
  if (within(domain, VENDORS)) return 'platform'
  const words = [local.replace(/[._+-]/g, ''), ...local.split(/[._+-]/)]
  for (const [reason, re] of Object.entries(BLOCKED_MAILBOX)) if (words.some(w => re.test(w))) return reason
  // A terms or privacy page often names another company: keep its address only if the site is the account's own brand.
  if (page && LEGAL_PAGE.test(page.pathname) && !sameBrand(page.hostname, names)) return 'terms page of another company'
  return null
}

const within = (host, list) => list.some(d => host === d || host.endsWith(`.${d}`))

/** Pure. The registrable domain, near enough: two labels, or three for names like x.co.uk. */
export function site(host) {
  const p = host.toLowerCase().replace(/\.$/, '').split('.')
  const n = p.length > 2 && p.at(-1).length === 2 && ['co', 'com', 'org', 'net', 'ac'].includes(p.at(-2)) ? 3 : 2
  return p.slice(-n).join('.')
}

// ── Accounts ─────────────────────────────────────────────────────────────────

export const parseHandles = text => String(text ?? '').split(/[\s,]+/).map(h => h.replace(/^@/, '')).filter(h => HANDLE.test(h))

/** Pure. Handles still to look up: candidates and included accounts, minus excluded and already written. */
export function pickAccounts({ candidates, accounts, done }) {
  const off = new Set(accounts.filter(([, inc]) => /^(n|no|false|0)$/i.test(String(inc ?? '').trim())).map(([h]) => String(h).toLowerCase()))
  const have = new Set(done.map(h => String(h).replace(/^'/, '').toLowerCase()))
  const out = new Map()
  for (const raw of [...candidates, ...accounts.map(([h]) => h)]) {
    const h = String(raw ?? '').replace(/^'/, '').trim(), k = h.toLowerCase()
    if (HANDLE.test(h) && !off.has(k) && !have.has(k) && !out.has(k)) out.set(k, h)
  }
  return [...out.values()]
}

/** Pure. Changes to the accounts tab for the manual inputs: {appends, excludeRows}. Exclusion wins. */
export function planAccounts(accounts, add, exclude) {
  const rows = new Map(accounts.map(([h], i) => [String(h).toLowerCase(), i + 2]))
  const off = new Set(exclude.map(h => h.toLowerCase()))
  const appends = [], excludeRows = []
  for (const h of exclude) {
    const k = h.toLowerCase()
    if (rows.has(k)) excludeRows.push(rows.get(k))
    else { appends.push([h, 'no']); rows.set(k, 0) }
  }
  for (const h of add) {
    const k = h.toLowerCase()
    if (!off.has(k) && !rows.has(k)) { appends.push([h, 'yes']); rows.set(k, 0) }
  }
  return { appends, excludeRows: excludeRows.filter(Boolean) }
}

/** Pure. The links an X profile shows: its website first, then links in the bio text. */
export function bioLinks(user) {
  const urls = [...(user.entities?.url?.urls ?? []), ...(user.entities?.description?.urls ?? [])].map(u => u.expanded_url ?? u.url)
  if (urls.length === 0 && user.url) urls.push(user.url)
  return [...new Set(urls.filter(u => typeof u === 'string'))].slice(0, 3)
}

// ── Pages ────────────────────────────────────────────────────────────────────

export function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19)))
  }
  return /^[23][0-9a-f]{3}:/i.test(ip) // global unicast only
}

/** Pure. A bio link is untrusted: ordinary web addresses on public host names only. Returns a URL or null. */
export function safeUrl(raw, base) {
  let u
  try { u = new URL(raw, base) } catch { return null }
  if (!['http:', 'https:'].includes(u.protocol) || u.port || u.username || u.password) return null
  const h = u.hostname.toLowerCase()
  if (net.isIP(h) || h.startsWith('[') || !h.includes('.') || /\.(local|internal|localhost|test|invalid)$/.test(h) || within(h, SKIP)) return null
  u.hash = ''
  return u
}

/** Pure. May `path` be fetched under this robots.txt? Our own group if named, else "*"; longest rule wins, Allow on a tie. */
export function robotsAllows(text, path) {
  const groups = []
  let group = null, open = false
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.replace(/#.*/, '').match(/^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/)
    if (!m) continue
    const key = m[1].toLowerCase(), value = m[2]
    if (key === 'user-agent') {
      if (!open) { group = { agents: [], rules: [] }; groups.push(group); open = true }
      group.agents.push(value.toLowerCase())
    } else if (group && (key === 'allow' || key === 'disallow')) {
      open = false
      if (value) group.rules.push({ allow: key === 'allow', value })
    }
  }
  const name = USER_AGENT.split('/')[0].toLowerCase()
  const named = groups.filter(g => g.agents.includes(name))
  const rules = (named.length ? named : groups.filter(g => g.agents.includes('*'))).flatMap(g => g.rules)
  let best = null
  for (const r of rules) {
    const end = r.value.endsWith('$')
    const source = (end ? r.value.slice(0, -1) : r.value).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')
    if (!new RegExp(`^${source}${end ? '$' : ''}`).test(path)) continue
    if (!best || r.value.length > best.value.length || (r.value.length === best.value.length && r.allow)) best = r
  }
  return best ? best.allow : true
}

/** Returns url → {url, html} or null. GET only, no cookies; every redirect hop is checked again, robots.txt included. */
export function pageFetcher({ fetchFn = fetch, lookup = h => dns.lookup(h, { all: true }) } = {}) {
  const robots = new Map()
  const get = async url => {
    const addresses = await lookup(url.hostname)
    if (!addresses.length || !addresses.every(a => isPublicIp(a.address))) return null
    return fetchFn(url, { redirect: 'manual', headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain' }, signal: AbortSignal.timeout(10_000) })
  }
  const body = async res => {
    const chunks = []
    let size = 0
    for await (const c of res.body ?? []) { chunks.push(c); size += c.length; if (size >= MAX_BYTES) break }
    return Buffer.concat(chunks).toString('utf8')
  }
  const rules = async origin => {
    if (!robots.has(origin)) {
      robots.set(origin, (async () => {
        try {
          let url = safeUrl('/robots.txt', origin)
          for (let hop = 0; url && hop < 5; hop++) {
            const res = await get(url)
            if (!res) break
            if (res.status >= 300 && res.status < 400) { url = safeUrl(res.headers.get('location') ?? '', url); continue }
            if (res.status >= 400 && res.status < 500) return '' // no robots.txt
            if (res.ok) return await body(res)
            break
          }
        } catch { /* unreadable */ }
        return 'User-agent: *\nDisallow: /' // cannot be read: stay out
      })())
    }
    return robots.get(origin)
  }
  return async raw => {
    let url = safeUrl(raw)
    try {
      for (let hop = 0; url && hop < 5; hop++) {
        if (!robotsAllows(await rules(url.origin), url.pathname + url.search)) return null
        const res = await get(url)
        if (!res) return null
        if (res.status >= 300 && res.status < 400) { url = safeUrl(res.headers.get('location') ?? '', url); continue }
        if (!res.ok || !/text\/(html|plain)/i.test(res.headers.get('content-type') ?? '')) return null
        return { url, html: await body(res) }
      }
    } catch { /* an unreachable site is just no result */ }
    return null
  }
}

const decode = s => s.replace(/&#(x?)([0-9a-f]+);/gi, (m, x, n) => { const c = parseInt(n, x ? 16 : 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m }).replace(/&commat;/g, '@').replace(/&period;/g, '.').replace(/&amp;/g, '&')

/** Pure. Addresses a reader of the page would see: mailto links and page text. Scripts and styles are ignored. */
export function extractEmails(html) {
  const visible = decode(String(html).replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' '))
  const mail = [...visible.matchAll(/href\s*=\s*["']mailto:([^"'?]+)/gi)].map(m => { try { return decodeURIComponent(m[1]) } catch { return '' } })
  const text = visible.replace(/<[^>]*>/g, ' ')
  const found = [...mail, ...(text.match(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}/g) ?? [])]
  return [...new Set(found.map(e => e.trim().toLowerCase().replace(/\.+$/, '')))]
}

export function extractLinks(html, base) {
  const out = []
  for (const m of String(html).matchAll(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const url = safeUrl(decode(m[1]), base)
    if (url) out.push({ url, text: m[2].replace(/<[^>]*>/g, ' ').trim() })
  }
  return out
}

/** Pure. A score for an address found on `page`, or null if it may not be kept. `ownPage`: the bio link was a page, not a site root. */
export function rateEmail(email, page, ownPage = false, names = []) {
  const m = /^([a-z0-9._%+-]{1,64})@([a-z0-9.-]+\.[a-z]{2,24})$/.exec(email)
  if (!m) return null
  const [, local, domain] = m
  if (/^(no-?reply|do-?not-?reply|example|you|your|yourname|name|user|john\.?doe|test)$/.test(local)) return null
  if (/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(domain) || skipReason(email, page, names)) return null
  const host = page.hostname.toLowerCase(), onPlatform = within(host, PLATFORMS)
  const own = !onPlatform && site(domain) === site(host), free = FREEMAIL.includes(domain)
  // On the account's own site: its own domain or a personal mailbox, never a third party's.
  if (!onPlatform && !own && !free) return null
  // A profile page on a site we do not know may be someone else's platform: not its help desk.
  if (own && ownPage && PLATFORM_ROLES.test(local)) return null
  const role = /^(contact|hello|hi|info|business|partners?|partnerships?|booking|team|admin|picks)$/.test(local) ? 3 : PLATFORM_ROLES.test(local) ? 0 : 2
  return role + (LEGAL_PAGE.test(page.pathname) ? 0 : 4)
}

const PAGE_KINDS = ['contact', 'about', 'terms', 'privacy']

/** The best published address for one account's bio links: {email, url} or null. */
export async function findEmail(links, fetchPage, names = []) {
  const visited = new Set()
  let best = null, pages = 0
  const open = async (raw, ownPage) => {
    const url = safeUrl(raw)
    if (!url || visited.has(url.href) || pages >= MAX_PAGES_PER_ACCOUNT) return null
    visited.add(url.href); pages++
    const page = await fetchPage(url.href)
    if (!page) return null
    for (const email of extractEmails(page.html)) {
      const score = rateEmail(email, page.url, ownPage, names)
      if (score !== null && (!best || score > best.score)) best = { email, url: page.url.href, score }
    }
    return page
  }
  // A site of the account's own: its front page, then contact, about, terms and privacy.
  const visit = async (raw, follow) => {
    const start = safeUrl(raw)
    if (!start) return
    const ownPage = start.pathname.length > 1 && !within(start.hostname, PLATFORMS)
    const page = await open(start.href, ownPage)
    if (!page) return
    const host = page.url.hostname.toLowerCase()
    if (within(host, HUBS)) {
      if (!follow) return
      const out = extractLinks(page.html, page.url).map(l => l.url).filter(u => site(u.hostname) !== site(host))
      for (const u of [...new Set(out.map(u => u.href))].slice(0, MAX_LINKED)) await visit(u, false)
      return
    }
    if (within(host, PLATFORMS)) return
    const own = extractLinks(page.html, page.url).filter(l => site(l.url.hostname) === site(host))
    for (const kind of PAGE_KINDS) {
      const linked = own.filter(l => l.url.pathname.toLowerCase().includes(kind) || l.text.toLowerCase().includes(kind))
      for (const u of linked.length ? linked.slice(0, 2).map(l => l.url.href) : [new URL(`/${kind}`, page.url).href]) await open(u, ownPage)
    }
  }
  for (const link of links) await visit(link, true)
  return best && { email: best.email, url: best.url }
}

// ── The run (X and the store are injected: tests use no network) ─────────────

/**
 * store: { candidates() → [handle], accounts() → [[handle, include]], done() → [handle],
 *          saveAccounts({appends, excludeRows}), appendEmails(rows), emails() → [[handle, email, url, date]],
 *          markSkipped([{row, reason}]), runs() → "_runs" rows, appendRun(row) }
 */
/** Pure. Written rows whose address the rules now refuse: [{row, reason}]. */
export function rowsToSkip(rows) {
  return rows.flatMap(([handle, email, url], i) => {
    if (!String(email ?? '').includes('@')) return []
    let page = null
    try { page = new URL(url) } catch { /* no page to judge */ }
    const reason = skipReason(String(email).replace(/^'/, ''), page, [String(handle).replace(/^'/, '')])
    return reason ? [{ row: i + 2, reason }] : []
  })
}

const runRow = ({ at, date, users, micro, dayMicro, monthMicro, stop, actualUsd }) =>
  [at, date, EMAIL_MODE, 0, 0, users, usd(micro), usd(dayMicro), usd(monthMicro), stop, actualUsd ?? '', '', '', '']

/** Lookups bought before the finder wrote to "_runs" are added once, from the dates in the "Emails" tab. */
async function backfillSpend(store, runs, emails, at) {
  if (runs.some(r => r[2] === EMAIL_MODE)) return runs
  const byDate = new Map()
  for (const r of emails) if (/^\d{4}-\d{2}-\d{2}$/.test(String(r[3]))) byDate.set(String(r[3]), (byDate.get(String(r[3])) ?? 0) + 1)
  const out = [...runs]
  for (const [date, n] of byDate) {
    const micro = n * PRICE_USER_MICRO
    const row = runRow({ at, date, users: n, micro, dayMicro: micro, monthMicro: sumSpend(out, date).monthMicro + micro, stop: 'backfill', actualUsd: null })
    await store.appendRun(row)
    out.push(row)
  }
  return out
}

export async function runFinder({ store, users, credits, find, date, monthlyCapUsd, add = [], exclude = [], capUsd = DAY_CAP_USD, batch = 20, parallel = 6, deadline = Infinity, now = Date.now }) {
  const plan = planAccounts(await store.accounts(), add, exclude)
  if (plan.appends.length || plan.excludeRows.length) await store.saveAccounts(plan)
  const todo = pickAccounts({ candidates: await store.candidates(), accounts: await store.accounts(), done: await store.done() })
  const summary = { event: 'email run', date, toLookUp: todo.length, lookedUp: 0, checked: 0, emails: 0, noneFound: 0, skippedRows: 0, computedUsd: 0, actualUsd: null, stoppedBecause: 'done' }

  // Rows written earlier are held to the same rules; this costs nothing.
  const emails = await store.emails()
  const skips = rowsToSkip(emails)
  if (skips.length) await store.markSkipped(skips)
  summary.skippedRows = skips.length

  const runs = await backfillSpend(store, await store.runs(), emails, new Date(now()).toISOString())
  if (todo.length === 0) return summary

  // What is left of the finder's day and of the month shared with the search.
  const { emailDayMicro, monthMicro } = sumSpend(runs, date)
  const dayLeft = toMicro(capUsd) - emailDayMicro, monthLeft = toMicro(monthlyCapUsd) - monthMicro
  if (!(Math.min(dayLeft, monthLeft) >= PRICE_USER_MICRO)) return { ...summary, stoppedBecause: monthLeft < dayLeft ? 'monthly cap' : 'daily cap' }

  const before = toMicro(await credits()) // fail closed: an unreadable balance buys nothing
  if (!(before > 0)) throw new Error('X credit balance is zero or unreadable')
  const affordable = Math.floor(Math.min(dayLeft, monthLeft, before) / PRICE_USER_MICRO)
  const chosen = todo.slice(0, affordable)
  if (chosen.length < todo.length) summary.stoppedBecause = monthLeft < dayLeft ? 'monthly cap' : 'daily cap'

  const profiles = new Map()
  const actual = async () => { try { return usd(Math.max(0, before - toMicro(await credits()))) } catch { return null } }
  try {
    for (let i = 0; i < chosen.length; i += 100) {
      const names = chosen.slice(i, i + 100)
      const body = await users(names)
      for (const u of body.data ?? []) profiles.set(String(u.username).toLowerCase(), u)
      summary.lookedUp += names.length
    }
  } finally {
    // Recorded as soon as it is bought, before any page is read: the caps are enforced from this row.
    const micro = profiles.size * PRICE_USER_MICRO
    summary.computedUsd = usd(micro)
    if (micro > 0) {
      summary.actualUsd = await actual()
      await store.appendRun(runRow({ at: new Date(now()).toISOString(), date, users: profiles.size, micro, dayMicro: emailDayMicro + micro, monthMicro: monthMicro + micro, stop: summary.stoppedBecause, actualUsd: summary.actualUsd }))
    }
  }

  for (let i = 0; i < chosen.length; i += batch) {
    if (now() > deadline) { summary.stoppedBecause = 'time limit'; break }
    const names = chosen.slice(i, i + batch), rows = new Array(names.length)
    let next = 0
    await Promise.all(Array.from({ length: parallel }, async () => {
      while (next < names.length) {
        const j = next++, user = profiles.get(names[j].toLowerCase())
        let hit = null
        try { hit = user ? await find(bioLinks(user), [names[j], user.name]) : null } catch { /* one account never stops the run */ }
        rows[j] = [cell(names[j]), cell(hit?.email ?? NONE), cell(hit?.url ?? ''), date]
        if (hit) summary.emails++; else summary.noneFound++
      }
    }))
    await store.appendEmails(rows) // written as we go: what was paid for is kept
    summary.checked += rows.length
  }
  return summary
}

export async function googleEmailStore({ sa, sheetId, searchSheetId }) {
  const { put, append, get, ensureTab } = await sheetClient({ sa, sheetId })
  const search = await sheetClient({ sa, sheetId: searchSheetId })
  if (!search.tabs.has(RUNS_TAB)) throw new Error('the search sheet has no "_runs" tab, so month spend cannot be read. Nothing was requested from X.')
  await ensureTab(EMAILS_TAB, { header: EMAIL_COLUMNS })
  await ensureTab(ACCOUNTS_TAB, { header: ACCOUNT_COLUMNS })
  const rows = async (tab, a1) => (await get(tab, a1)).values ?? []
  return {
    async candidates() { return (await rows(CANDIDATES_TAB, 'A2:A')).map(r => r[0]) },
    async accounts() { return rows(ACCOUNTS_TAB, 'A2:B') },
    async done() { return (await rows(EMAILS_TAB, 'A2:A')).map(r => r[0]) },
    async saveAccounts({ appends, excludeRows }) {
      for (const row of excludeRows) await put(ACCOUNTS_TAB, `B${row}`, [['no']])
      if (appends.length) await append(ACCOUNTS_TAB, appends)
    },
    async appendEmails(values) { await append(EMAILS_TAB, values) },
    async emails() { return rows(EMAILS_TAB, 'A2:D') },
    // The address is replaced, so it cannot be sent to by mistake. The sheet's version history still has it.
    async markSkipped(skips) { for (const { row, reason } of skips) await put(EMAILS_TAB, `B${row}`, [[`skipped: ${reason}`]]) },
    async runs() { return (await search.get(RUNS_TAB, 'A2:K')).values ?? [] },
    async appendRun(row) { await search.append(RUNS_TAB, [row]) },
  }
}

async function main() {
  const env = process.env
  const missing = ['X_BEARER_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'X_CANDIDATES_SHEET_ID', 'X_SEARCH_SHEET_ID'].filter(k => !String(env[k] ?? '').trim())
  if (missing.length) throw new Error(`missing required ${missing.join(', ')}. Nothing was requested from X.`)
  let sa
  try { sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON. Nothing was requested from X.') }
  const inputs = env.GITHUB_EVENT_PATH ? JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).inputs ?? {} : {}
  const cfg = validateConfig(JSON.parse(fs.readFileSync(new URL('../data/x-search-queries.json', import.meta.url), 'utf8')))
  const token = env.X_BEARER_TOKEN.trim(), fetchPage = pageFetcher()
  const summary = await runFinder({
    store: await googleEmailStore({ sa, sheetId: env.X_CANDIDATES_SHEET_ID.trim(), searchSheetId: env.X_SEARCH_SHEET_ID.trim() }),
    monthlyCapUsd: cfg.monthlyCapUsd,
    users: xUsers(token), credits: xCredits(token), find: (links, names) => findEmail(links, fetchPage, names),
    date: new Date().toISOString().slice(0, 10), add: parseHandles(inputs.add_handles), exclude: parseHandles(inputs.exclude_handles),
    deadline: Date.now() + 45 * 60_000,
  })
  console.log(JSON.stringify(summary))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A slow or odd site must not keep the job alive after the work is written.
  main().then(() => process.exit(0), err => { console.error(`::error::${(err.message || '').split('\n')[0]}`); process.exit(1) })
}
