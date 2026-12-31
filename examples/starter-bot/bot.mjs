// Even Steven starter bot: compare a market's spread with your own number and bet the side you like.
// Dry run unless you pass --live. Settings come from environment variables; see README.md.

import { pathToFileURL } from 'node:url'
import {
  createPublicClient, http, parseAbi, parseUnits, formatUnits,
  encodeAbiParameters, keccak256, toHex,
} from 'viem'
import { base } from 'viem/chains'
import { privateKeyToAccount } from 'viem/accounts'

export const SITE = 'https://evensteven.bet'
export const FACTORY = '0x5906370b9831728ec523b647137a1bbf0ab45390'
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const FEE_BPS = 200n

const abi = parseAbi([
  'function marketByGameId(string) view returns (address)',
  'function getMarketState() view returns (string gameId, int256 z, uint256 gPool, uint256 lePool, uint256 tPool, bool isOpen, bool isSettled)',
  'function FEE_PERCENT() view returns (uint256)',
])

export function readConfig(env, argv) {
  const number = (name, fallback) => {
    const raw = env[name] ?? fallback
    if (raw === undefined || raw === '' || !Number.isFinite(Number(raw))) throw new Error(`${name} must be a number`)
    return Number(raw)
  }
  if (!env.GAME_ID) throw new Error('GAME_ID is required')
  const cfg = {
    gameId: env.GAME_ID,
    myHomeSpread: number('MY_HOME_SPREAD'),
    minEdge: number('MIN_EDGE', '1'),
    stake: number('STAKE', '1'),
    maxStake: number('MAX_STAKE', '5'),
    live: argv.includes('--live'),
  }
  if (cfg.minEdge <= 0) throw new Error('MIN_EDGE must be above 0')
  if (cfg.stake < 1) throw new Error('STAKE must be at least 1 USDC')
  if (cfg.stake > cfg.maxStake) throw new Error(`STAKE ${cfg.stake} is above MAX_STAKE ${cfg.maxStake}`)
  return cfg
}

/**
 * Spreads are written the way a bettor reads them: -3 means the home team lays 3.
 * z is the contract's line (4 decimals, home margin), so the market's home spread is -z / 10000.
 * Returns 'home', 'away' or null.
 */
export function pickSide(z, myHomeSpread, minEdge) {
  const marketHomeSpread = -Number(z) / 10_000
  if (marketHomeSpread - myHomeSpread >= minEdge) return 'home' // the market gives home more points than you would
  if (myHomeSpread - marketHomeSpread >= minEdge) return 'away'
  return null
}

export async function run({ cfg, env, fetchJson, chain, post, log, now = () => Math.floor(Date.now() / 1000) }) {
  const { markets } = await fetchJson(`${SITE}/api/feed`)
  const listed = markets.find(m => m.gameId === cfg.gameId)
  if (!listed) return log(`No open market for ${cfg.gameId}. Open now: ${markets.map(m => m.gameId).join(', ') || 'none'}`)
  if (listed.closeTime && Date.parse(listed.closeTime) / 1000 <= now()) return log('The game has started. Not betting.')

  // Never sign for an address just because a web page listed it: ask the factory on-chain.
  const market = await chain.marketByGameId(cfg.gameId)
  if (market.toLowerCase() !== listed.marketAddress.toLowerCase()) throw new Error('feed market address does not match the factory; not signing')
  const { z, isOpen } = await chain.state(market)
  if (!isOpen) return log('Betting is closed on this market.')

  const side = pickSide(z, cfg.myHomeSpread, cfg.minEdge)
  log(`Market home spread ${-Number(z) / 10_000}, yours ${cfg.myHomeSpread}, edge needed ${cfg.minEdge}.`)
  if (!side) return log('No bet: the line is too close to your number.')

  const feeBps = await chain.feeBps(market)
  if (feeBps > FEE_BPS) throw new Error(`market fee is ${feeBps} bps, above 200; not signing`)
  const stake = parseUnits(String(cfg.stake), 6)
  const fee = (stake * feeBps) / 10_000n
  log(`${cfg.live ? 'Betting' : 'DRY RUN, would bet'} ${cfg.stake} USDC on ${side === 'home' ? listed.homeTeam : listed.awayTeam}, plus ${formatUnits(fee, 6)} USDC fee.`)
  if (!cfg.live) return log('Nothing was signed or sent. Pass --live to place it.')

  if (!env.BETTOR_PRIVATE_KEY) throw new Error('--live needs BETTOR_PRIVATE_KEY in the environment')
  let account
  try {
    account = privateKeyToAccount(env.BETTOR_PRIVATE_KEY)
  } catch {
    throw new Error('BETTOR_PRIVATE_KEY is not a 0x-prefixed 32-byte key') // never echo the value
  }
  const greaterThan = side === 'home'
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)))
  const nonce = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bool' }], [salt, greaterThan]))
  const validBefore = BigInt(now() + 300)
  const signature = await account.signTypedData({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
    types: {
      ReceiveWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'ReceiveWithAuthorization',
    message: { from: account.address, to: market, value: stake + fee, validAfter: 0n, validBefore, nonce },
  })
  const { status, body } = await post(`${SITE}/api/bet`, {
    marketAddress: market, bettor: account.address, greaterThan, stake: stake.toString(),
    validAfter: '0', validBefore: validBefore.toString(), nonce, salt, signature,
  })
  if (status === 200) return log(`Bet placed. betId ${body.betId}, line ${body.lockedZDisplay}, tx ${body.txHash}`)
  // 504 and some 502s mean a transaction may already be on its way: check before trying again.
  throw new Error(`bet not confirmed: HTTP ${status} ${body.error ?? ''}${body.txHash ? ` tx ${body.txHash}` : ''}`)
}

function liveDeps(env) {
  const client = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL || 'https://mainnet.base.org') })
  const read = (address, functionName, args) => client.readContract({ address, abi, functionName, args })
  return {
    chain: {
      marketByGameId: id => read(FACTORY, 'marketByGameId', [id]),
      state: async market => {
        const [, z, , , , isOpen] = await read(market, 'getMarketState')
        return { z, isOpen }
      },
      feeBps: market => read(market, 'FEE_PERCENT'),
    },
    fetchJson: async url => {
      const res = await fetch(url)
      if (!res.ok) throw new Error(`${url} answered ${res.status}`)
      return res.json()
    },
    post: async (url, payload) => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      return { status: res.status, body: await res.json().catch(() => ({})) }
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cfg = readConfig(process.env, process.argv.slice(2))
    await run({ cfg, env: process.env, log: console.log, ...liveDeps(process.env) })
  } catch (err) {
    // Short message only: full viem errors print the RPC URL, which may hold a key.
    console.error(`Error: ${err.shortMessage ?? err.message}`)
    process.exitCode = 1
  }
}
