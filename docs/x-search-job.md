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
read before the run, every tenth billed query and at the end
(X rate-limits that endpoint). The caps count the higher of actual and computed. Each request is sized so that even the
worst case cannot pass a cap. The job stops, with no retry, if the balance cannot be read or is zero; after a 401, 402 or 403
it makes no more X calls that UTC day. `_runs` is the budget ledger: do not edit or delete it.

## Who is not listed

Accounts whose handle or post mentions PrizePicks, Underdog Fantasy, DFS, ParlayPlay, Sleeper Picks or Pick6. Handles
already in Candidates are never added twice. With the repository variable `X_TRACKER_SHEET_ID` set, and that sheet shared
with the service account as Viewer, handles in the tracker are not listed either; if it cannot be read, nothing is bought.

## Retired queries

`retiredQueries` in `data/x-search-queries.json` lists queries that are never seeded again. The job sets their Queries row
to "no" on every tick, so setting one back to "yes" in the sheet does not stick: take it off the list first.

## One-time backfill

`scripts/x-search-backfill.mjs`, started by hand with the workflow inputs `backfill` ticked and `dry_run` unticked. Reads
the last 28 days of each active query from full-archive search (`/2/tweets/search/all`), at most 100 posts a query,
$15 in all and inside the $60 month. Each query first gets an equal share, then leftover money buys older pages. Same
filters, dedupe, sheets and 20-hour post-text retention. It refuses to run twice (`_state` meta `backfillDone`). Its
`_runs` row (mode `backfill`) counts toward the month, not a day. Regular runs stay on recent search.

## Query checks

Active rows only, at most 35. Letters, digits, spaces, quotes, parentheses, colon and hyphen only, which rules out URLs,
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

## Email finder

`scripts/x-email-finder.mjs`, `.github/workflows/x-email-finder.yml`: daily at 15:23 UTC and by hand. $1 X spend cap per
UTC day ($0.010 per user looked up), inside the $60 monthly cap: the finder writes its spend to `_runs` (mode `email`) and
stops at the month's cap. Its rows do not reduce the search's daily cap.

- Accounts: "Candidates" handles plus the "Email accounts" tab (handle, include). `no` = never looked up. The manual inputs
  `add_handles` and `exclude_handles` write that tab; handle lists are not kept in this public repository.
- Reads the X bio links, that site and its contact, about, terms and privacy pages, and pages a link-in-bio points to.
  Obeys robots.txt. No cookies or logins. Social networks and GitHub are never opened.
- Keeps a personal mailbox or the site's own domain (on a link-in-bio, the creator's business domain). Refuses platform,
  vendor and GitHub addresses. Nothing is guessed.
- Also skipped: press, media, editorial, billing, accounts, dispute and corrections mailboxes; `.uk`, `.eu` and EU country
  domains; and an address from a terms, privacy or legal page unless the site is named after the account. Rows written
  earlier are checked the same way, and a refused address is replaced with "skipped: reason".
- "Emails" tab: handle, email, page URL, date; one row per handle, including "none found". Delete a row to check it again.
- The log has counts only.
