# ARK Invest

One of the app's features lets you select ARK Invest ETFs in the Watchlist and aggregate their holdings to see how often each ticker appears across the selected funds. Repeated holdings make overlapping exposure visible: the more selected funds include a ticker, the greater its potential influence on the portfolio; gains in that holding may help, while declines may hurt, and actual impact also depends on each fund's position size.  Another feature makes it faster and easier to find funds with stronger growth over different periods, higher dividend yields or distributions, greater Total Return (price performance plus dividends), and other key performance metrics. A single-file client-side tool that reads the generated `./api/ark` static feed (ark-funds.com ETF pages and per-fund overview, NAV-history and performance JSON — official NAV returns, expenses, net assets and whole-life NAV/market-price history — plus the official daily holdings CSV files, with SEC EDGAR N-PORT-P and Yahoo Finance as fallbacks) into a searchable ETF/asset-class catalog with per-fund tabs, watchlist aggregation, ticker copy and CSV/TXT export — the same look, feel, columns and business logic as the sibling applications.

## Using Bun

```bash
bunx degit daggerok/ARK#main ./12345 && cd $_
bun install
bun run serve
open http://localhost:1234
```

`bun run serve` starts the Parcel dev server (it copies `api/` to `dist/api`), `bun run build` writes the production site to `dist/` and `bun run build-github-pages` does the same with the `/ARK/` public URL used by the GitHub Pages workflow.

The published application is available at <https://daggerok.github.io/ARK/>.

### Column types and filters

Every column of the ETF catalog and of the Watchlist, Holdings, History and Distributions tabs has a type: text (`ABC`), number (`123`), percentage (`%`), money (`$`), date (`D`), date and time (`DT`) or time of day (`T`). The type is detected from the texts the column shows (80% of the filled cells must agree, otherwise text) and is written in the badge next to the column title: click it to cycle the type, Shift+click to return to auto-detection. Dates are read as `2024-06-15`, `6/15/2024`, `15.06.2024`, `Jun 15, 2024` or `15-Jun-2024`, date and time as `2024-06-15T09:30:00Z` or `2024-06-15 09:30`, time as `09:30`, `16:00:00` or `9:30 PM`

A row of filter inputs sits under the column headers (the `Filters` button hides it; `Clear Filters`, a button above the table while something narrows it, empties these filters and the search). Filters of different columns are combined with AND, the search box applies on top, and Copy Tickers and the exports use the filtered rows. Filters and type overrides are remembered in the browser. `Sticky #` (next to `Filters`, off by default, remembered in the browser) numbers the rows by their rank in the table sorted by the current column before the column filters, so a filtered fund keeps its rank and the numbers keep gaps; the sort, the search and the category and blacklist choices rank again. The catalog starts sorted by Net Assets, largest first, unavailable values sort last in both directions, and every export starts with the `#` column. The action buttons (Copy Tickers, Upload / Drop N-PORT XML, Export .csv, Export .txt, Clear, Blacklist) sit in the `☰ Actions` menu at the right end of the toolbar: `Enter`, `Space` or the down arrow opens it, the arrows move between the items, `Esc` or a click outside closes it. The 📖 button right before ☰ opens the Guide: how the page works and a reference of every column with its type badge and header tooltip, found by one search; ✕, `Esc` or a click on the dim page closes it. The red `Clear` item opens a dialog that lists what can be reset (the selection, searches, sort order, open tab, shown columns, column filters, remembered table views and the blacklist), all ticked the first time and afterwards as they were left at the last OK; `Enter` confirms, `Esc` or a click outside cancels, the theme is always kept, so the page looks like a first visit (also after a reload)

Inside one filter: a space means AND, a comma means OR, a leading `!` means NOT, `?` matches an empty or unavailable value and `!?` a value that is there; a value that is unavailable matches only `?` and negated conditions. An unquoted space ends the value, so quote values that contain one (`>="2024-06-15 09:30"`)

| Type | Examples |
| --- | --- |
| Text | `bank` contains, `"two words"`, `!bank`, `=exact`, `^starts`, `ends$`, `/regex/`, `tech, health` |
| Number, percentage, money | `>10`, `>=10 <50`, `=22` (matches what rounds to 22), `!=22`, `10..50`, `..50`, `10..`, `>1B` and `K` `M` `B` `T` suffixes, an optional `$` or `%` |
| Date, date and time | `>2024-06-01`, `2024` (the whole year), `2024-06` (the whole month), `2024-01..2024-06`, `today`, `yesterday`, `-7d..` (the last 7 days), `+2w`, `-3m`, `-1y` |
| Time | `>09:30`, `09:30..16:00`, `=12:00` (the whole minute) |

The `Columns` menu next to `Filters` lists every column of the ETF table from the first to the last, all of them shown by default, with a search box and the `All`, `Clear`, `Toggle` and `Reset` buttons. `Use` and `Ticker` are listed but locked. Hiding a column only removes it from the table: the filters, the sorting, the exports and Copy Tickers still use it. The choice is remembered in the browser (localStorage, never the data) and the menu is shown on the ETF catalog only

The asset classes are one `Asset classes` multi-select next to the `All ETFs` pill instead of one tab per class: every class is selected by default (= all ETFs), `Only` or unchecking narrows the table, and the `All ETFs` pill is lit only while nothing narrows it (all or none of the classes checked); clicking the pill clears the selection. The choice is remembered in the browser (localStorage, never the data)

## Updating the static ARK Invest data

Run the updater with Bun:

```bash
bun test
bun scripts/update-data.ts
```

Run `bun scripts/update-data.ts -h` (or `--help`) to print every configuration variable with its default and usage examples.

Defaults live in `scripts/update-data.config.json` (every control as a string). Explicit environment variables override the file; an `ARK_<KEY>` alias (for example `ARK_CONCURRENCY`) wins over the plain `<KEY>` when both are set. The **Update ARK Invest ETF data** GitHub Actions workflow uses the same `resolveControls` resolver: individual `workflow_dispatch` inputs are blank by default and inherit the file, the `advanced` input accepts a JSON object with any control, and the precedence is file defaults < advanced JSON < nonblank individual inputs < protected Actions variable/env. GitHub allows at most 25 inputs, so controls without an individual input (see the workflow) are set through `advanced` (for example `{"VERBOSE":"true"}`). Scheduled runs have no inputs and use the file defaults. The SEC contact comes from the environment (`SEC_UA` in your shell, the repository secret `SEC_UA` in the workflow), else from `~/.config/daggerok/sec-ua`, never from a repo file. An explicitly set environment variable wins even when empty (it clears the control), and invalid values fail with an error instead of falling back silently. All supplied filters use **AND** logic.

### Data sources

| Block | Source |
| --- | --- |
| Catalog (13 ARK ETFs, plus ARKB with its last ARK data) | `https://www.ark-funds.com/our-etfs/` (the official [ETF overview page](https://www.ark-funds.com/our-etfs/); ARKVX, an interval fund, is excluded) |
| Fund facts per fund | `https://www.ark-funds.com/api/fund/overview/{ID}` (the JSON behind each fund page, e.g. [ARKK](https://www.ark-funds.com/funds/arkk); the page ID is discovered from the page at run time) |
| Holdings per fund | `https://assets.ark-funds.com/fund-documents/funds-etf-csv/{FUND}_HOLDINGS.csv` (the official daily holdings CSV linked from each fund page; ARKY uses a structured-note layout) |
| Daily history | `https://www.ark-funds.com/api/fund/nav-historical-change/{ID}` (official NAV and market-price history) |
| Returns | `https://www.ark-funds.com/api/fund/performance/{ID}` (official month-end and quarter-end NAV returns) |
| Distributions | Yahoo Finance chart API dividend events (ARK publishes no dividend-history endpoint) |
| Fallback | SEC EDGAR N-PORT-P (ARK ETF Trust, CIK 0001579982; ARKB until 2026-12-14, CIK 0001869699) + Yahoo Finance chart API as fallbacks |

All issuer requests go directly to ark-funds.com with the plain User-Agent `daggerok ETF feed` (the `SEC_UA` contact goes to sec.gov only). The site's Cloudflare WAF answers HTTP 403 to any User-Agent that contains a URL (the crawler-style `(+https://github.com/…)`) and challenges browser User-Agents sent from a non-browser TLS stack, so the updater deliberately uses neither. A first HTTP 403 is retried once directly (a transient WAF challenge may pass); if that is denied too, this very request and all remaining issuer requests go through the read-only `r.jina.ai` reader (one `[ issuer    ]` notice; that reader is limited to roughly 20 requests per minute, so proxied requests are spaced at least 3.2 seconds apart across the whole run and retried at most once). A previously published fund page ID is reused when the overview endpoint confirms it still answers for the same ticker, which skips the heaviest page download on repeat runs; IDs are never hard-coded. Holdings CSVs, SEC EDGAR and Yahoo Finance are always fetched directly. A fund is either fully refreshed or kept exactly as published: when a required source fails (official fund page, overview, NAV history, performance, holdings CSV, Yahoo chart) the fund's previous complete state stays untouched and the run reports it as failed. The workflow may therefore commit a partial run safely. A fund that has never been published is written best-effort from whatever sources answered, and so is a fund launched in the last 60 days with no official history published yet (the issuer has no NAV history for it in its first days, Capital-Group CGBI and CGMI in November 2026): its empty NAV history is not a failed source. A run in which every selected fund failed exits non-zero.

ARKB left ARK on 2026-12-14: the trust is now the 21Shares Bitcoin ETF and trades as TBIT ([8-K](https://www.sec.gov/Archives/edgar/data/1869699/000121390026129288/ea0315308-8k_21shares.htm)). The updater no longer requests it, its row keeps the last published data and carries the badge `Now TBIT since 2026-12-14`

### Metrics and caveats

Each fund carries a derived `metrics` object that powers the catalog columns shared with the sibling sites:

- `ytd` / `tr1y` — official YTD and 1-year NAV returns → *YTD Return*, *TR 1Y*
- `cagr3y` / `cagr5y` / `cagr10y` — published annualized 3Y/5Y/10Y figures → *CAGR 3Y/5Y/10Y*
- `tr3y` / `tr5y` / `tr10y` — cumulative 3Y/5Y/10Y figures `(1 + CAGR)^n - 1` → *TR 3Y/5Y/10Y*
- `siAnn` — since-inception annualized → *SI Ann.*; only for funds at least one year old (and, for Yahoo-derived values, only when the history window reaches the first trade, so `HISTORY_RANGE=2y` never labels the window start as inception). Horizons longer than the fund's age (for example 3Y for a fund under three years old) are `null`: a fund younger than one year (calendar anniversary of its inception date, inclusive) publishes no 1-year or since-inception return, and no 3, 5 or 10-year one before those anniversaries, official, Yahoo-derived or retained alike
- `dividendYield` — indicated yield (regular distributions of a year / last close) or trailing 12-month yield; `—` when no distributions are reported
- `dividendYieldBasis` — short code of the definition behind `dividendYield`, `null` exactly when `dividendYield` is `null`. ARK publishes no distribution yield, so every ARK yield is an updater figure, never an official one. A retained yield keeps its code; a pre-existing row without one is derived from its `dividendYieldKind` text in `meta.json`:

  | Code | Meaning for ARK |
  | --- | --- |
  | `indicated` | regular distributions of a year / last close (not a trailing yield); also the fallback for an unrecognized kind text |
  | `computed-trailing-12m` | sum of the last 12 months of Yahoo Finance distributions ÷ market price, used when the payment frequency cannot be inferred |
  | `null` | no yield |

- `secYield` — 30-day SEC yield when published on the fund page; `null` otherwise (an honest null is never replaced by an older number)
- Swing metrics (shared `swing` block, the formulas of the Stocks feed) from the Yahoo Finance daily closes since listing (chart API, split-adjusted, not dividend-adjusted; the published NAV and market price history is not split-adjusted), with the last close as the price. Read for every fund the run updates; a failed chart, or one that starts more than 31 days after the published history, keeps the published values; `null` (never `0`) when the history is too short:
  - `pctFrom52wHigh` - last close against the highest close of the last 52 weeks, in percent
  - `athPrice`, `athDate`, `athBasis` - highest close of the whole history, its date and the history it covers (`daily closes since <first date>`)
  - `pctFromAth` - last close against `athPrice`, in percent
  - `volatility1y` - annualized volatility of the last 252 daily log returns, in percent (needs 253 closes)
  - `sigmaFromMean60d` - distance of the last close from the mean of the last 60 closes, in sample standard deviations
  - `high60d`, `low60d` - highest and lowest of the last 60 closes
- Dividend metrics (shared `dividends` block, the formulas of the Stocks feed) from the Yahoo Finance dividend events of the daily chart since listing (split adjusted; the published distribution table is not), read from the same Yahoo request as the swing metrics (no extra request); a failed or truncated chart keeps the published values; `null` (never `0`) when unknown:
  - `dividendRate` - the last N regular distributions (N 52, 12, 4, 2, 1 by `payFrequency`) counted back from the newest while it is within 1.5 periods of the last bar, else the regular ones of the last 12 calendar months; a special distribution (more than 3 times the usual one) is left out, a cut of a quarterly or slower payer counts at its new level
  - `dividendGrowth`, `dividendGrowth3y`, `dividendGrowth5y` - last complete calendar year against 1, 3, 5 years earlier (3 and 5 as a yearly rate), the listing year is never a base
  - `dividendStreak` - complete calendar years in a row with a higher sum
  - `dividendCut10y` - `true` when a year of the last 10 paid more than 20% less than its base year and the next year did not come back
  - `paymentsPerYear` - the regular distributions summed in `dividendRate`
  - `payFrequency` - `weekly`, `monthly`, `quarterly`, `semiannual`, `annual` or `irregular` from the calendar months of the distributions with ex-dates in the last 12 months; `null` for a fund under a year old that is not visibly monthly
- Benchmark metrics (shared `benchmark` block) against SPY and QQQ from the same Yahoo daily chart (`close` for price metrics, `adjclose` for total-return metrics), read from the same Yahoo request as the swing metrics, plus one SPY and one QQQ chart per run; horizons start on the calendar date 1, 3, 5 or 10 years before the last bar; a failed or incomplete chart keeps the published values; `null` (never `0`) for a fund younger than the horizon:
  - `perf1y`, `perf3y`, `perf5y`, `perf10y`, `perfSi` - price return over the horizon and since listing (split adjusted, dividends not included), in percent
  - `maxDrawdown1y`, `maxDrawdown3y`, `maxDrawdown5y`, `maxDrawdown10y` - deepest fall from a running peak of the adjusted close, in percent
  - `vsSpy1y` ... `vsSpy10y`, `vsQqq1y` ... `vsQqq10y` - total-return CAGR minus the benchmark's over the same dates, in percentage points a year
  - `beta1ySpy`, `corr1ySpy`, `beta1yQqq`, `corr1yQqq` - beta and correlation of the last 252 daily log returns against the benchmark
  - `upCapture3ySpy`, `downCapture3ySpy`, `upCapture3yQqq`, `downCapture3yQqq` - upside and downside capture over the last 36 complete months, in percent
  - `relStrength3mSpy`, `relStrength3mQqq` - 3-month price return minus the benchmark's, in percentage points
  - `stressReturnSpy`, `stressBasisSpy`, `stressReturnQqq`, `stressBasisQqq` - total return during the benchmark's latest fall of 10% or more in the last 5 years, and that episode (`SPY -19% 2025-02-19 to 2025-04-08`)
  - `benchmarkAsOf` - last date the fund and SPY (else QQQ) have in common
- Price ranges (shared `price-ranges` block, the rules of the Stocks feed and of the workspace pattern `price-ranges-feed`) in `api/ark/ranges.json`, not in `index.json`: per fund the lowest and highest daily close (split adjusted, not dividend adjusted) of nine windows `1W`, `1M`, `1Q`, `6M`, `1Y`, `2Y`, `3Y`, `5Y`, `10Y`, with the last close (`close`, `asOf`) and the first one (`since`), one fund per line. Read from the same Yahoo request as the swing metrics (no extra request). A window starts 7 days (1W) or 1 to 120 calendar months before the last close and includes that day; a window the fund is too young for is `null` in `low` and `high` (never a range since listing). A failed or truncated chart keeps the published entry, a fund without data has none, `generatedAt` moves only when a range moved
- Candles (shared `candles` block, the rules of the Stocks feed and of the workspace pattern `candles-feed`) in `api/ark/candles.json`, not in `index.json`: per fund the last three candles (the one before the previous, the previous, the current) of `D`, `W`, `M`, `Q`, `Y` by daily closes (split adjusted, not dividend adjusted; a candle is `[start, low, high, close]`, a week starts on Monday, `null` for a period without bars) and the highest close before the previous and before the current month (`ath`), with the last close (`close`, `asOf`) and the first one (`since`), one fund per line. Read from the same Yahoo request as the swing metrics (no extra request). A failed or truncated chart keeps the published entry, a fund without data has none, `generatedAt` moves only when a candle moved
- `returnsBasis` — always a non-empty label of how the returns were computed: official ARK Invest NAV total returns, Yahoo Finance adjusted close estimates, or the previous publication's label when both sources are down (never empty and never `-`). All return figures of a fund come from one source as a unit (no per-figure mixing): a figure ARK later nulls stays `null`
- `performanceAsOf` — ISO `YYYY-MM-DD` date the returns are as of: the month-end date of the ark-funds.com performance table for official returns, the Yahoo close the derived returns end on (the last close at or before the month end); `null` when unknown. It is not the NAV date
- Every `metrics` object carries the full key set in a fixed order, with `returnsBasis` and `performanceAsOf` last; unavailable values are `null`

- Official NAV returns come from ark-funds.com; market-price history and distribution-based yields come from Yahoo Finance and are estimates, not official figures
- Unavailable values are shown as `—` and are never written as `0` (a missing N-PORT value, balance or weight is an empty cell)
- Dates such as `09/28/2026`, `Sep 28 2026` or `September 28, 2026` are read as plain calendar text, never through the local time zone, so local runs match CI
- ARKVX (an interval fund) is excluded from the catalog; ARKY uses a structured-note holdings layout
- The 14-fund catalog stays built in: the official ETF page lists only fund slugs (no names, CSV file names or trust data), so a new ARK fund cannot be fully described automatically. Each run reads the page and prints `NEW FUNDS (not in the ARK catalog): ...` for a fund listed there but missing from `ARK_FUNDS`, which must then be added by hand. After the index is written, `NEW FUNDS: A, B` names funds published for the first time (also when the first read failed and a later run succeeds) and `NEW FUNDS (not published yet): ...` new catalog funds whose first read failed; all of these lines are also appended to `$GITHUB_STEP_SUMMARY` under `### NEW FUNDS`. A catalog-only row whose ticker `ARK_FUNDS` no longer lists is dropped
- TER: ARK publishes one expense ratio (the fund page `EXPENSE RATIO`, or `TOTAL FEES`); it is published as `terValue` (net, the only figure available) and no gross figure is invented
- Holdings `asOfDate` is the newest row date of the CSV; a CSV older than 7 days counts as a failed source (N-PORT-P is tried, else the fund stays as published) and is always printed as a `[ stale ]` warning with its URL, because ARK leaves the old file online when a renamed fund gets a new file name
- The index row of a fund without `funds/<T>/meta.json` has `dataFile: null` and a full `metrics` object of nulls
- Each fund records its holdings source (official CSV or SEC EDGAR N-PORT-P fallback) and as-of date; a fund whose sources fail keeps its previously published data
- SEC EDGAR N-PORT-P is read only when the CSV is unavailable or older than 7 days and `EDGAR_FALLBACK` is on: the filing must name the fund's own series (the series id SEC lists for the ticker under the fund's trust CIK, the fund name only when SEC lists none), the newest report period comes first, `primary_doc.xml` is read from the trust's own EDGAR folder, and it replaces the published holdings only when its report period is strictly newer than them (a current daily CSV sheet is always newer, so it is kept; an undated published sheet is kept too). N-PORT identifiers are the position's own (a derivative never takes its reference security's CUSIP or ticker), a ticker is set only for a U.S. equity traded in USD and never on two different securities, a missing weight is the filing's own value / net assets, and a missing value stays empty

### Update controls

| Environment variable | Default | Meaning |
| --- | --: | --- |
| `MAX_FETCHES` | all | Batch size: with a positive value the updater continues after the committed cursor in `api/ark/update-state.json` (one cursor per filter scope, wrapping around the end of the candidate list; funds whose published figures cannot pass the data filters are not counted); empty or `0` is a full pass — every fund is refreshed in one run and the full-feed cursor is reset. A `TICKERS` run never deletes or overwrites the full-feed cursor. The run stops starting new funds after 25 minutes and still writes the index. |
| `REQUEST_SLEEP` | `1.5` | Minimum delay in seconds between request starts **within one worker**, including retries, for every provider (ark-funds.com, Azure holdings, Yahoo Finance, SEC EDGAR). Only the last-resort `r.jina.ai` fallback is additionally limited to one request every 3.2 seconds across all workers. |
| `CONCURRENCY` | `2` | Number of independent fund workers. Each worker owns its request lane, so `CONCURRENCY=15` starts 15 funds at once and total run time shrinks roughly in proportion. |
| `AUM` | `:` | Net Assets range. Each bound may be a USD amount or `K`/`M`/`B`/`T`, or one of `nano`, `micro`, `small`, `mid`, `large`. |
| `TER` | `:` | Expense ratio range in % (strict `min:max`). |
| `DIVIDEND_YIELD` | `:` | Dividend-yield percentage range. |
| `SEC_YIELD` | `:` | 30-day SEC yield percentage range. |
| `CATEGORY` | all | Case-insensitive substring of the fund category, e.g. `Thematic`. |
| `TICKERS` | all | Space-, comma- or semicolon-separated ticker allowlist, e.g. `ARKK ARKW ARKG ARKX`; a ticker that is neither in the ARK catalog nor a published fund is an error before any request (nothing is written). |
| `PERFORMANCE_YTD` / `_1Y` / `_3Y` / `_5Y` / `_10Y` | `:` | Official annualized NAV return ranges in %; a bounded range excludes funds without that figure. |
| `TOTAL_RETURN_YTD` / `_1Y` / `_3Y` / `_5Y` / `_10Y` | `:` | Cumulative NAV total-return ranges in %; a bounded range excludes funds without that figure. |
| `HOLDINGS_PAGE_SIZE` | `250` | Rows in each generated current-holdings JSON page. |
| `HISTORY_PAGE_SIZE` | `1000` | Rows in each generated daily-history JSON page. |
| `MAX_RETRIES` | `2` | Retries after the initial request (integer >= 1). Only network errors (including the 45-second per-request timeout) and HTTP 408/425/429/5xx are retried with exponential backoff and `Retry-After`. |
| `HISTORY_RANGE` | `max` | `max` or `Ny` (for example `5y`): limits the Yahoo request window (explicit period1/period2) and the fresh daily-history rows to the last N years; older published rows are merged back and no history page is pruned because of a shorter window. A Yahoo history window keeps the older published days (rescaled by the overlapping days) and distributions; a window that does not join the published history keeps the fund as published. |
| `SEC_UA` | the line of `~/.config/daggerok/sec-ua` | SEC User-Agent with your contact (`<your name> <your email>`); SEC policy requires automated tools to declare one. Never in a repo file. Order: the environment variable `SEC_UA` (your shell; in the workflow the repository secret `SEC_UA`, masked, passed only to the updater step, never a workflow input), else the one line of `~/.config/daggerok/sec-ua` (outside every repo: the first run of `investments/scripts/update-data.sh` asks for it once and saves it there), else blank: no request reaches SEC EDGAR, the EDGAR fallback is skipped with one `[ notice    ]` line and the published data is kept. Redacted in logs |
| `EDGAR_FALLBACK` | on | Set to `0`/`false` to disable the SEC EDGAR N-PORT-P holdings fallback. |
| `SKIP_ARK` | off | Do not request ark-funds.com; keep the fixed catalog and previously published official data and only run the fallbacks. |
| `SKIP_YAHOO` | off | Skip Yahoo Finance history and distribution updates. |
| `VERBOSE` | off | Print per-request retry and fallback notices. |
| `USE_SYSTEM_CA` | `auto` | TLS trust store: `auto` restarts the updater once with Bun's `--use-system-ca` when a request fails with an untrusted-certificate error; `true` always uses the system CA store; `false` never restarts. Not an individual workflow input: use `advanced`, the config file or the CLI environment. |

`TICKERS` combines with AUM, TER, yield and return filters using AND logic; it does not override them. Funds not selected for a successful update keep their prior published metadata and data files.

The data commit of the workflow (and of `investments/scripts/update-data.sh`) is the shared `scripts/data-commit.ts`: a run whose values did not change commits nothing (our own `generatedAt`-like stamps are ignored, issuer dates such as `asOf` are data), every data commit is `chore(data): update data`, and 10 or more data commits in a row at the tip of `main` become one commit (`--force-with-lease`, the files stay the same and no other commit is rewritten; repository variable `SQUASH_AFTER`, `0` = never).

The data schedule of the workflow: it starts every workday at 8:10 and 22:15, and on Saturday at 8:10 New York time, minutes computed for this repo from measured run times so that the data apps sharing a source start one after another instead of all at once. `scripts/slot-guard.ts` lets one successful run serve a slot (from one planned start to the next, read from the workflow's own cron lines): a late or second automatic start (the schedule, or a dispatch with `advanced` `{"starter":"..."}`) ends green in seconds, a manual run always runs. When every fund failed (the provider refused the runner), the workflow starts itself once more on a fresh runner (`advanced` `{"attempt":2}`), never more than once.

### Examples

```bash
./scripts/update-data.ts -l 3   # for tests: 3 funds, same as MAX_FETCHES=3
MAX_FETCHES=3 bun scripts/update-data.ts
CONCURRENCY=15 bun scripts/update-data.ts
TICKERS="ARKK ARKW ARKG ARKX" bun scripts/update-data.ts
AUM="1B:" TER=":0.75" bun scripts/update-data.ts
PERFORMANCE_1Y="15:" bun scripts/update-data.ts
```

## TypeScript and verification

The browser app is built with Parcel and Tailwind CSS v4: `src/index.html` carries the markup, `src/index.css` the styles and `src/main.tsx` is the TypeScript of the app, with no `tsconfig.json` needed. Bun runs TypeScript out of the box. GitHub Pages is deployed by `.github/workflows/github-pages.yml`.

Verification before every publish:

```bash
bun install --frozen-lockfile
bun test
bun build --target=bun scripts/update-data.ts --outfile=/dev/null
git diff --check
```

Config, README and `--help` parity, workflow shape and parser checks all run as part of `bun test`.

## Brands table

| Brand | Where to get the data |
| --- | --- |
| **AAM** | [aamlive.com](https://www.aamlive.com/ETF) \| [AAM](https://daggerok.github.io/AAM/) |
| **abrdn (Aberdeen)** | [aberdeeninvestments.com](https://www.aberdeeninvestments.com/en-us/investor/funds/etfs) \| [aberdeen](https://daggerok.github.io/aberdeen/) |
| **Amplify** | [amplifyetfs.com](https://amplifyetfs.com/) \| [Amplify](https://daggerok.github.io/Amplify/) |
| **ARK Invest** | [ark-funds.com](https://www.ark-funds.com/our-etfs/) \| [ARK](https://daggerok.github.io/ARK/) |
| **Capital Group** | [capitalgroup.com](https://www.capitalgroup.com/advisor/investments/exchange-traded-funds.html) \| [Capital-Group](https://daggerok.github.io/Capital-Group/) |
| **Fidelity** | [fidelity.com](https://www.fidelity.com/etfs) \| [Fidelity](https://daggerok.github.io/Fidelity/) |
| **First Trust** | [ftportfolios.com](https://www.ftportfolios.com/Retail/etf/etflist.aspx) \| [First-Trust](https://daggerok.github.io/First-Trust/) |
| **Franklin Templeton** | [franklintempleton.com](https://www.franklintempleton.com/investments/options/exchange-traded-funds) \| [Franklin](https://daggerok.github.io/Franklin/) |
| **Global X** | [globalxetfs.com/explore](https://www.globalxetfs.com/explore) \| [Global-X](https://daggerok.github.io/Global-X/) |
| **Goldman Sachs** | [am.gs.com](https://am.gs.com/en-us/individual/funds?locale=en-us&audience=individual&sf=funds&filters=funds%7CETF&limit=100) \| [Goldman-Sachs](https://daggerok.github.io/Goldman-Sachs/) |
| **Invesco** | [invesco.com](https://www.invesco.com/us/en/financial-products/etfs.html) \| [Invesco](https://daggerok.github.io/Invesco/) |
| **iShares** | [ishares.com](https://www.ishares.com/) \| [iShares](https://daggerok.github.io/iShares/) |
| **JPMorgan** | [am.jpmorgan.com](https://am.jpmorgan.com/us/en/asset-management/adv/products/fund-explorer/etf) \| [JPMorgan](https://daggerok.github.io/JPMorgan/) |
| **NEOS** | [neosfunds.com](https://neosfunds.com/#explore-etfs) \| [Neos](https://daggerok.github.io/Neos/) |
| **Northern Trust** | [etfs.ntam.northerntrust.com](https://etfs.ntam.northerntrust.com/us/en/individual/funds) \| [Northern-Trust](https://daggerok.github.io/Northern-Trust/) |
| **Pacer ETFs** | [paceretfs.com](https://www.paceretfs.com/products/) \| [Pacer](https://daggerok.github.io/Pacer/) |
| **Parametric** | [eatonvance.com](https://www.eatonvance.com/products/etfs.html) \| [Parametric](https://daggerok.github.io/Parametric/) |
| **ProShares** | [proshares.com](https://www.proshares.com/our-etfs/find-proshares-etfs) \| [ProShares](https://daggerok.github.io/ProShares/) |
| **Schwab** | [schwabassetmanagement.com](https://www.schwabassetmanagement.com/products) \| [Schwab](https://daggerok.github.io/Schwab/) |
| **SP Funds** | [sp-funds.com](https://www.sp-funds.com/) \| [SP-Funds](https://daggerok.github.io/SP-Funds/) |
| **SPDR** | [ssga.com](https://www.ssga.com/us/en/intermediary/etfs/fund-finder) \| [SPDR](https://daggerok.github.io/SPDR/) |
| **Sprott ETFs** | [sprottetfs.com](https://sprottetfs.com/) \| [Sprott](https://daggerok.github.io/Sprott/) |
| **Tema ETFs** | [temaetfs.com](https://temaetfs.com/funds) \| [Tema](https://daggerok.github.io/Tema/) |
| **Themes ETFs** | [themesetfs.com/etfs](https://themesetfs.com/etfs) \| [Themes](https://daggerok.github.io/Themes/) |
| **VanEck** | [vaneck.com](https://www.vaneck.com/us/en/etf-mutual-fund-finder/) \| [VanEck](https://daggerok.github.io/VanEck/) |
| **Vanguard** | [investor.vanguard.com](https://investor.vanguard.com/etf/list) \| [Vanguard](https://daggerok.github.io/Vanguard/) |
| **VictoryShares** | [vcm.com VictoryShares ETFs](https://www.vcm.com/products/victoryshares-etfs/victoryshares-etfs-list) \| [VictoryShares](https://daggerok.github.io/VictoryShares/) |
| **WisdomTree** | [wisdomtree.com](https://www.wisdomtree.com/investments) \| [WisdomTree](https://daggerok.github.io/WisdomTree/) |
| **Xtrackers** | [etf.dws.com](https://etf.dws.com/en-us/etf-products/) \| [Xtrackers](https://daggerok.github.io/Xtrackers/) |

## Sibling applications

| Application | Data provider | Repository |
| --- | --- | --- |
| AAM | Official AAM catalog/detail HTML + full holdings XLS + SEC N-PORT holdings fallback + Yahoo market history/dividends | [AAM](https://github.com/daggerok/AAM) |
| abrdn (Aberdeen) | Official Aberdeen gateway + SEC N-PORT holdings fallback + Yahoo history/dividends | [aberdeen](https://github.com/daggerok/aberdeen) |
| Amplify | Amplify ETFs Firestore data feed + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance history/dividends | [Amplify](https://github.com/daggerok/Amplify) |
| ARK Invest | ark-funds.com fund pages + overview/NAV-history/performance JSON + official daily holdings CSV + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance distributions/history fallback | [ARK](https://github.com/daggerok/ARK) |
| Capital Group | Official Capital Group fund data + SEC N-PORT holdings fallback + Yahoo history fallback | [Capital-Group](https://github.com/daggerok/Capital-Group) |
| Fidelity | SEC EDGAR N-PORT-P + Yahoo Finance | [Fidelity](https://github.com/daggerok/Fidelity) |
| First Trust | ftportfolios.com official ETF list + fund summary, holdings, distribution and price-history export pages + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance history fallback | [First-Trust](https://github.com/daggerok/First-Trust) |
| Franklin Templeton | franklintempleton.com ETF listings + product pages + SEC EDGAR N-PORT-P | [Franklin](https://github.com/daggerok/Franklin) |
| Global X | globalxetfs.com Next.js catalog and fund pages + dated full-holdings CSV | [Global-X](https://github.com/daggerok/Global-X) |
| Goldman Sachs | am.gs.com fund data API (catalog, fund details, daily full holdings) + SEC EDGAR N-PORT-P holdings fallback | [Goldman-Sachs](https://github.com/daggerok/Goldman-Sachs) |
| Invesco | invesco.com fund pages and sitemap + official Invesco fund API (monthly returns, NAV, AUM, yields, daily holdings, expense ratio) + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance history/dividends | [Invesco](https://github.com/daggerok/Invesco) |
| iShares | iShares (BlackRock) product workbooks | [iShares](https://github.com/daggerok/iShares) |
| JPMorgan | am.jpmorgan.com fund explorer + product-data JSON | [JPMorgan](https://github.com/daggerok/JPMorgan) |
| NEOS | neosfunds.com lineup table + official fund pages + daily holdings CSV | [Neos](https://github.com/daggerok/Neos) |
| Northern Trust | etfs.ntam.northerntrust.com funds list + per-fund CSV/JSON downloads | [Northern-Trust](https://github.com/daggerok/Northern-Trust) |
| Pacer ETFs | paceretfs.com product catalog and fund pages (Cloudflare WAF; r.jina.ai proxy fallback) + SEC EDGAR N-PORT-P (Pacer Funds Trust) + Yahoo Finance history/dividends | [Pacer](https://github.com/daggerok/Pacer) |
| Parametric | eatonvance.com ETF catalog and Parametric product pages + SEC EDGAR N-PORT-P holdings + Yahoo Finance history/dividends | [Parametric](https://github.com/daggerok/Parametric) |
| ProShares | proshares.com ETF finder + fund pages + official data host | [ProShares](https://github.com/daggerok/ProShares) |
| Schwab | schwabassetmanagement.com product pages + CSV exports | [Schwab](https://github.com/daggerok/Schwab) |
| SP Funds | sp-funds.com homepage catalog, fund pages and daily holdings CSV + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance history/dividends | [SP-Funds](https://github.com/daggerok/SP-Funds) |
| SPDR | SSGA / State Street public feeds | [SPDR](https://github.com/daggerok/SPDR) |
| Sprott ETFs | sprottetfs.com fund pages + SEC EDGAR N-PORT-P (Sprott Funds Trust) + Yahoo Finance history/dividends | [Sprott](https://github.com/daggerok/Sprott) |
| Tema ETFs | Tema official fund pages + dated daily holdings CSV; SEC EDGAR N-PORT-P holdings fallback only + Yahoo Finance price/history/dividend fallback | [Tema](https://github.com/daggerok/Tema) |
| Themes ETFs | themesetfs.com catalog + daily holdings CSV + Yahoo Finance history/dividends + SEC N-PORT-P holdings fallback | [Themes](https://github.com/daggerok/Themes) |
| VanEck | vaneck.com ETF finder + product pages | [VanEck](https://github.com/daggerok/VanEck) |
| Vanguard | Vanguard product pages + SEC EDGAR N-PORT-P | [Vanguard](https://github.com/daggerok/Vanguard) |
| VictoryShares | VCM VictoryShares catalog and product JSON + SEC EDGAR N-PORT-P holdings fallback + Yahoo Finance adjusted-market-price history | [VictoryShares](https://github.com/daggerok/VictoryShares) |
| WisdomTree | WisdomTree product table + SEC EDGAR N-PORT-P + Yahoo Finance | [WisdomTree](https://github.com/daggerok/WisdomTree) |
| Xtrackers | Official DWS catalog/US sitemap + PDP/XLSX + SEC N-PORT-P holdings fallback + Yahoo Finance daily prices/history/dividends | [Xtrackers](https://github.com/daggerok/Xtrackers) |

## License

[MIT](./LICENSE) - same as all sibling ETF repositories

ARK®, ARK Invest® and the fund names/tickers referenced here are trademarks of ARK Investment Management LLC. This is an independent, unofficial tool; it is not affiliated with, endorsed by, or sponsored by ARK Investment Management LLC or ARK ETF Trust. All data is reproduced from ARK Invest's own public fund pages and downloads, public SEC EDGAR filings and Yahoo Finance for research purposes. All other trademarks, including index names, are the property of their respective owners.
