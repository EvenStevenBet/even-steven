// The opening line comes from the approved CSV row. eligibility.ts reads config at import, so stub env first.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const STUBS = {
  RPC_URL: 'https://stub', PRIVATE_KEY: '0x' + 'a'.repeat(64), PRODUCTION_WALLET: '0x' + 'a'.repeat(40),
  FACTORY_ADDRESS: '0x' + 'b'.repeat(40), USDC_ADDRESS: '0x' + 'c'.repeat(40), GITHUB_TOKEN: 'stub-token',
  GITHUB_REPO_OWNER: 'EvenStevenBet', GITHUB_REPO_NAME: 'even-steven', GITHUB_CSV_PATH: 'data/markets.csv',
  BOT_ENABLED: 'false', DRY_RUN: 'true',
};
for (const [k, v] of Object.entries(STUBS)) process.env[k] ||= v;

let mod: typeof import('./eligibility.js');
before(async () => { mod = await import('./eligibility.js'); });

const row = (openLine: string) => ({
  rowNumber: 2, gameId: 'NFL-2027-01-03-HOME-Bears-AWAY-Lions', sport: 'NFL', homeTeam: 'Bears', awayTeam: 'Lions',
  gameDate: '2027-01-03T21:25:00Z', status: 'coming_soon', marketAddress: '', openLine,
  bettingOpensAt: '2026-12-29T12:00:00Z', notes: '', approved: 'yes',
});
const now = new Date('2026-12-29T13:00:00Z');

test('whole and half points parse; anything else is rejected', () => {
  for (const [s, z] of [['0', 0n], ['30000', 30000n], ['-35000', -35000n], ['+5000', 5000n]] as const) assert.equal(mod.parseOpenLine(s), z);
  for (const s of ['', ' ', '3', '-3.5', '3.0', '1000', '305000', '-400000', 'PK', '3e4']) assert.equal(mod.parseOpenLine(s), null, s);
});

test('an approved, due row opens at its own line', () => {
  assert.deepEqual(mod.evaluate(row('-35000'), now), { deploy: true, oracleZ: -35000n });
});

test('a blank or bad line never opens, and is surfaced', () => {
  for (const s of ['', '-3.5']) {
    const d = mod.evaluate(row(s), now);
    assert.equal(d.deploy, false);
    assert.ok(!d.deploy && d.notable && d.reason.startsWith('missing_or_invalid_openLine'));
  }
});
