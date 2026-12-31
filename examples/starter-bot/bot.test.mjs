import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyTypedData } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { readConfig, pickSide, run, USDC } from './bot.mjs'

const MARKET = '0x1111111111111111111111111111111111111111'
const GAME = 'NFL-2027-01-03-HOME-Bears-AWAY-Lions'
const env = { GAME_ID: GAME, MY_HOME_SPREAD: '-7', STAKE: '2' }

function deps(over = {}) {
  const lines = [], posts = []
  return {
    lines, posts,
    log: l => lines.push(l),
    fetchJson: async () => ({ markets: [{ gameId: GAME, marketAddress: MARKET, homeTeam: 'Bears', awayTeam: 'Lions', closeTime: null }] }),
    chain: {
      marketByGameId: async () => over.factoryMarket ?? MARKET,
      state: async () => ({ z: 45000n, isOpen: true }),
      feeBps: async () => over.feeBps ?? 200n,
    },
    post: async (url, body) => { posts.push({ url, body }); return { status: 200, body: { betId: '1', lockedZDisplay: '4.5', txHash: '0xabc' } } },
  }
}

test('side follows your number', () => {
  assert.equal(pickSide(45000n, -7, 1), 'home') // market Bears -4.5, you say -7
  assert.equal(pickSide(45000n, -3, 1), 'away')
  assert.equal(pickSide(45000n, -4, 1), null)
})

test('stake above the cap and missing numbers are refused', () => {
  assert.throws(() => readConfig({ ...env, STAKE: '6' }, []), /MAX_STAKE/)
  assert.throws(() => readConfig({ GAME_ID: GAME }, []), /MY_HOME_SPREAD/)
  assert.equal(readConfig(env, []).live, false)
})

test('dry run is the default: no key needed, nothing sent', async () => {
  const d = deps()
  await run({ cfg: readConfig(env, []), env, ...d })
  assert.equal(d.posts.length, 0)
  assert.match(d.lines.join('\n'), /DRY RUN, would bet 2 USDC on Bears, plus 0\.04 USDC fee/)
})

test('live: signs for the market, stake plus fee, and never logs the key', async () => {
  const key = generatePrivateKey() // throwaway, never funded
  const d = deps()
  await run({ cfg: readConfig(env, ['--live']), env: { ...env, BETTOR_PRIVATE_KEY: key }, now: () => 1000, ...d })
  const b = d.posts[0].body
  assert.ok(await verifyTypedData({
    address: privateKeyToAccount(key).address,
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
    types: { ReceiveWithAuthorization: [
      { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' } ] },
    primaryType: 'ReceiveWithAuthorization',
    message: { from: b.bettor, to: MARKET, value: 2_040_000n, validAfter: 0n, validBefore: 1300n, nonce: b.nonce },
    signature: b.signature,
  }))
  assert.ok(!(d.lines.join() + JSON.stringify(b)).includes(key.slice(2)))
})

test('refuses a market the factory does not know, or a higher fee', async () => {
  const cfg = readConfig(env, ['--live'])
  const wrong = deps({ factoryMarket: '0x2222222222222222222222222222222222222222' })
  await assert.rejects(run({ cfg, env, ...wrong }), /does not match the factory/)
  const pricey = deps({ feeBps: 300n })
  await assert.rejects(run({ cfg, env, ...pricey }), /above 200/)
  assert.equal(wrong.posts.length + pricey.posts.length, 0)
})
