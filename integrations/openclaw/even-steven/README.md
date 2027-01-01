# Even Steven

Bet on sports spreads on Base with USDC. Even Steven is a houseless parimutuel protocol: winners split the losing side's stakes. The fee is 2% of your stake, added on top when you bet. A balanced pool pays even money; your payout is set at settlement from the final pool, and a losing bet loses the stake.

## What you need

- Node 20 or newer. Nothing else to install: the script has its one dependency built in.
- A **separate** Bankr wallet and API key that hold only your betting money, with Wallet API on, Read Only off and Trusted Addresses empty, in `~/.bankr/config.json` or `BANKR_API_KEY`. Those two settings let anyone holding the key move everything in that wallet to any address ([details](SKILL.md#use-a-separate-wallet)).
- USDC on Base in the Bankr wallet. No ETH: the relay pays the gas.

## You approve every bet

`bet --prepare` only reads and prints. `bet --confirm` signs and sends, and only after you reply "confirm" to the exact prepared bet. The agent is told never to confirm unattended or on your behalf.

## Data, betting and claiming

- Market data, bet quotes and bet status are free over HTTP: `GET https://evensteven.bet/api/feed`, `/api/bet/quote` and `/api/bet/status`.
- There is one paid x402 endpoint, `GET /api/markets/agent`, at 0.01 USDC per call. This skill never calls it.
- Betting goes through `POST https://evensteven.bet/api/bet`.
- Claiming goes through `POST https://evensteven.bet/api/claim`.

The script itself reads markets, quotes and your bets directly from the chain.

## What it touches

The Bankr key is sent only to `api.bankr.bot` and is never printed or written. The script calls `api.bankr.bot`, `evensteven.bet` and a Base RPC. It writes prepared bets under `~/.bankr/even-steven/intents` (mode 0600). A signature is saved only while a bet is unresolved ([what is saved and for how long](references/runtime.md)).

Even Steven has had internal audit rounds, not a formal third-party audit.

Source: https://github.com/EvenStevenBet/even-steven
