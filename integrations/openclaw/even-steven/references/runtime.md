# What the script needs and writes

## Needs

- Node 20 or newer. The script is a single file with its dependency built in.
- Outbound HTTPS to `api.bankr.bot`, `evensteven.bet` and a Base RPC (`https://mainnet.base.org` unless `BASE_RPC_URL` is set).
- A filesystem that persists between `bet --prepare` and `bet --confirm`. If the pending bet is gone, prepare again.

## The Bankr key

The script reads `BANKR_API_KEY` first, then the config file. With neither, it sends no key header, for hosts that attach the credential on the network.

## Writes

Only the pending-bet store: `~/.bankr/even-steven/intents/<id>.json` (mode 0600, no key) and a short-lived `<id>.lock`. `ES_STATE_DIR` moves it. The Bankr key is never written.
