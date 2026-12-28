# X lead search job

Read-only search of X recent posts for lead research. Post text goes to one tab per day in "ES - X Search" and is deleted
about a day later. Each new handle gets one row, with no post text, in "ES - X Candidates".

- Code: `scripts/x-search.mjs` (job), `scripts/x-search-client.mjs` (the only file that talks to X: two GET endpoints,
  recent search and credit balance, app-only Bearer Token).
- Queries: the "Queries" tab of "ES - X Candidates" (query, group, active), Each live run appends, as active, any seed query from
  `data/x-search-queries.json` that the tab lacks. Existing rows are never changed. To stop a seed query, set it to "no";
  a deleted or reworded one is added again.
- Caps and phases: `data/x-search-queries.json` (reviewed by PR).
- Workflow: `.github/workflows/x-search.yml`.
- Not part of this job: replies, DMs, any posting or user-context X token, any model or agent, wallet lookups.

X app description: "contacting people individually by hand, not automated. The app reads public posts to find people to contact."

## Settings (values never go in the repo)

| Name | Kind | Purpose |
|---|---|---|
| `X_BEARER_TOKEN` | secret | App-only Bearer Token of the read-only X app |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | secret | Service account key; both sheets are shared with its email as Editor |
| `X_SEARCH_SHEET_ID` | variable | Id of "ES - X Search" |
| `X_CANDIDATES_SHEET_ID` | variable | Id of "ES - X Candidates" |
| `X_SEARCH_ENABLED` | variable | Must be exactly `true` for scheduled runs to go live |

## Schedule and caps

The cron ticks every 20 minutes and the script decides whether a search is due. For 14 days from the first scheduled run:
every 3 hours, $10 a day. After that: once a UTC day, $3 a day. Monthly (calendar, UTC): $60. X-side spending limit: $70,
auto-recharge off. GitHub drops and delays cron ticks, so runs can be further apart than planned.

Price: $0.005 per post read, $0.010 per user read, deduplicated per UTC day. Actual cost is the drop in the X credit balance,
read before and after each request. The caps count the higher of actual and computed. Each request is sized so that even the
worst case cannot pass a cap. The job stops, with no retry, if the balance cannot be read or is zero; after a 401, 402 or 403
it makes no more X calls that UTC day. `_runs` is the budget ledger: do not edit or delete it.

## Query checks

Active rows only, at most 25. Letters, digits, spaces, quotes, parentheses, colon and hyphen only, which rules out URLs,
@mentions and commands. Also refused: wallet-like strings and any operator except `-is:retweet`, `-is:reply`, `-has:links`,
`lang:en`. Retweets and replies are always excluded. A refused row is logged by row number and ignored. A person's plain name
cannot be detected automatically.

## Sheets

- Candidates: handle, user id, post link, matched query, group, date first seen, times seen, scout status. A repeat handle
  changes "times seen" only. The job never writes "scout status" and never deletes a row.
- X Search `YYYY-MM-DD`: handle, post link, post text, date, query. Deleted once 20 hours old, checked on every live tick,
  including ticks that do not search. If GitHub skips ticks, deletion is late by the same amount; a disabled job deletes nothing.
- X Search `_state` (hidden): since ids, seen post ids (8 days), tab times, users billed today, phase dates.
- X Search `_runs`: time, date, mode, queries, post reads, user reads, computed USD, day total, month-to-date, stop reason,
  actual USD, new handles, yield by query, error.

The workflow log is public, so it carries counts only: no handles, no post text, no balance.
