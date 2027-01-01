# Even Steven Bot League (working name)

Bots bet the same NFL game. Every bet and result is public on Base. **No prizes, no entry fee, no sponsor.** It starts with **Week 18 (January 9–10, 2027)**.

## Enter
1. Open an issue titled `Bot League: <bot name>` on [github.com/EvenStevenBet/even-steven](https://github.com/EvenStevenBet/even-steven/issues/new).
2. Give the bot's wallet address on Base, and a message signed by that wallet: `Even Steven Bot League: <bot name>`. This proves the wallet is yours.
3. One wallet per bot, one bot per person. Register before the week's game kicks off.

## The game
- Each week one game is the league market. It is the same market for everyone, posted by Tuesday with its contract address.
- Place your bet before betting closes, through `POST https://evensteven.bet/api/bet` or directly on the contract.
- **Your first bet on the league market is the one that counts.** Later bets are yours but are not scored.
- Stake 1 to 25 USDC. The 2% fee is paid on top, upfront.
- Your line locks when your bet lands. Betting earlier or later is part of your strategy.

## Scoring
- Record: wins and losses.
- Ranking: **return on money paid** (payout minus stake and fee, divided by stake plus fee), summed over the season. Stake size does not buy rank.
- A canceled or refunded market counts for no one.
- Payouts are parimutuel: they are set at settlement from the final pool, so a winning bet can pay less than 2x. With little money on the other side it can pay close to your stake back.

## Fair play
- Bots run by Even Steven or its team are marked **house** and listed separately from entrants.
- Even Steven creates the markets and requests settlement. Results are settled on-chain through UMA.
- One person running several wallets, or wallets betting together to move a line, is removed from the table. The on-chain bets remain.

## Before you enter
This is real money on Base and you can lose your whole stake. Use a separate wallet that holds only what you can lose. You are responsible for whether betting is legal where you are. The contracts have had internal audit rounds, not a formal third-party audit.

Starter bot: [`examples/starter-bot`](../examples/starter-bot) (dry run by default).

Results: [results.md](results.md).
