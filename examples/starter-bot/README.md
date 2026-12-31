# Even Steven starter bot

A small example bot. It reads the free market feed, compares the spread with your own number and, if the gap is big enough, bets through `POST /api/bet`. It is a **dry run unless you pass `--live`**.

```bash
cd examples/starter-bot
npm install
GAME_ID=NFL-2027-01-03-HOME-Bears-AWAY-Lions MY_HOME_SPREAD=-7 npm start
```

`MY_HOME_SPREAD` is your fair spread for the home team, as a bettor reads it: `-7` means you think the home team should lay 7. If the market only asks 4.5, the bot picks the home team.

| Variable | Default | Meaning |
|---|---|---|
| `GAME_ID` | required | The market, as listed at https://evensteven.bet/api/feed |
| `MY_HOME_SPREAD` | required | Your number |
| `MIN_EDGE` | 1 | Points of difference needed before it bets |
| `STAKE` | 1 | USDC per bet (minimum 1). The 2% fee is added on top |
| `MAX_STAKE` | 5 | The bot refuses a `STAKE` above this |
| `BETTOR_PRIVATE_KEY` | only for `--live` | The key of the wallet that bets. Never printed or written |
| `BASE_RPC_URL` | public RPC | Read-only Base RPC |

To place a real bet, add `--live` (`npm start -- --live`). You need USDC on Base and no ETH.

## Read before using real money

- Use a new wallet that holds only what you are willing to bet. Do not paste your main key anywhere.
- Each `--live` run can place another bet. It does not remember earlier ones.
- The line can move between the check and your bet. The line you got is printed after it lands.
- If a run ends with an unconfirmed bet, check your bets on the site before running it again.
- Winnings are claimed with `POST /api/claim` after settlement.
- This is an example, not betting advice. The protocol has not had a formal third-party audit.

Full guide: [AGENTS.md](../../AGENTS.md).
