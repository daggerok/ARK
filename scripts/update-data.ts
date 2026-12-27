#!/usr/bin/env bun
// Bun provides Node-compatible fs/promises and process globals for this script.
/// <reference types="bun" />
import { readFile as outputReadFile, readdir as outputReadDir } from 'node:fs/promises';
import { createHash as outputCreateHash } from 'node:crypto';
import { join as outputJoin } from 'node:path';
import { fileURLToPath as outputFileURLToPath, pathToFileURL } from 'node:url';
import { appendFile, mkdir, readFile, readdir, writeFile, rm, rename } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

// --- TLS trust store (identical in every ETF repo) ---
const SYSTEM_CA_MARKER = 'ETF_UPDATER_SYSTEM_CA';
const CERT_ERROR = /UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_HAS_EXPIRED|unable to get (?:local )?issuer certificate|self[- ]signed certificate|certificate has expired/i;

export function isCertError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  return CERT_ERROR.test(`${String(e?.code ?? '')} ${String(e?.message ?? '')}`) || (e?.cause ? isCertError(e.cause) : false);
}

export function systemCaActive(env: Record<string, string | undefined> = process.env, execArgv: string[] = process.execArgv): boolean {
  return execArgv.includes('--use-system-ca') || env.NODE_USE_SYSTEM_CA === '1' || env[SYSTEM_CA_MARKER] === '1';
}

export function reexecWithSystemCa(): never {
  const child = Bun.spawnSync([process.execPath, '--use-system-ca', ...process.argv.slice(1)], {
    env: { ...process.env, [SYSTEM_CA_MARKER]: '1' },
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  process.exit(child.exitCode ?? 1);
}

/** mode: auto (restart once on an untrusted-certificate error), true (restart now), false (never). */
export function installSystemCa(mode: string, reexec: () => never = reexecWithSystemCa, active: boolean = systemCaActive()): void {
  if (mode === 'false' || active) return;
  if (mode === 'true') reexec();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    try { return await realFetch(...args); }
    catch (error) {
      if (!isCertError(error)) throw error;
      console.error('[ notice    ] TLS certificate not trusted; restarting once with --use-system-ca');
      return reexec();
    }
  }) as typeof fetch;
}

// Console presentation; no changes to provider requests or persisted data.
/** Presentation only: no requests, writes, filtering, or changes to updater state. */

const outputClean = (value: unknown): string => String(value ?? 'null').replace(/[\r\n\t]+/g, ' ');
/** Presentation only: per-fund retry and fallback notices are printed when VERBOSE is enabled. */
const outputVerbose = (): boolean => /^(1|true|yes|on)$/i.test((globalThis as any).process?.env?.VERBOSE ?? '');
function outputNote(message: string): void { if (outputVerbose()) console.warn(message); }
/** Presentation only: run as the main script (not for --help), every console line starts with the repo column, the name padded
 *  to OUTPUT_REPO_WIDTH and one space, no brackets (owner 2026-12-15, one space between columns 2026-12-16), so a repo run alone prints the same columns as the
 *  workspace runs, where only the aggregator columns come in front (owner 2026-12-14).
 *  OUTPUT_REPO_WIDTH is the longest repo name of the hub updaters (Northern-Trust), etf-std blocks.test.ts keeps it so. */
const OUTPUT_REPO_WIDTH = 14;
/** Every line has the same columns after the repo column (owner 2026-12-14), printed without brackets (owner 2026-12-15): the
 *  progress `n/N` (n right-aligned to 4, N left-aligned to 4, so the slash keeps its column; blank when the line has none) and one
 *  space, TICKER (7), status (10), then the text. The updater itself keeps its 13-wide tags (`[   25/51   ]`, `[ done      ]`,
 *  check-log-tags.ts); only here the brackets go: a word tag is a status and moves into the status column, a line without a tag
 *  gets blank columns. The hub and workspace scripts do the same for the lines a repo did not put in columns (repo_column). */
function outputColumns(line: string): string {
  const tag = /^\[[^\]]*\]/.exec(line);
  if (tag && tag[0].length === 13) {
    const inner = tag[0].slice(1, -1).trim(), rest = line.slice(13).replace(/^ /, '');
    const count = /^(\d+)\/(\d+)$/.exec(inner);
    if (count) return `${count[1].padStart(4)}/${count[2].padEnd(4)} ${rest}`;
    return `${' '.repeat(10)}${inner ? `${' '.repeat(7)}${inner.padEnd(10)}` : ''}${rest}`;
  }
  return `${' '.repeat(27)}${line}`;
}
function outputPrefixConsole(repo: string): void {
  const column = `${repo.padEnd(OUTPUT_REPO_WIDTH)} `;
  const format: (...args: any[]) => string = require('node:util').format;
  (['log', 'info', 'warn', 'error'] as const).forEach((level) => {
    const write = console[level].bind(console);
    console[level] = (...args: any[]) => write(format(...args).split('\n').map((line) => (line ? column + outputColumns(line) : column.trimEnd())).join('\n'));
  });
}
if (typeof require !== 'undefined' && require.main === module && !process.argv.slice(2).some((arg) => ['-h', '--help', 'help'].includes(arg))) outputPrefixConsole(String(__dirname).split(/[\\/]/).slice(-2, -1)[0] ?? '');
// <cli-flags> shared block of .claude/tools/etfs/etf-std/cli-flags.block.ts, applied by apply-block.ts: never edit it in one repo
/** Flags of every updater (owner 2026-12-15): each flag is a short way to its env var and beats it */
export const CLI_FLAGS_HELP = [
  'Flags (each one sets its env var, a flag beats the env var):',
  '  -h, --help            this help',
  '  -l N, --limit N       for tests: at most N funds or stocks per run (MAX_FETCHES=N)',
  '  -p N, --parallel N    N funds or stocks at the same time (CONCURRENCY=N)',
].join('\n');
/** Pure: -l N, --limit N, --limit=N, -lN -> MAX_FETCHES; -p N, --parallel N, --parallel=N, -pN -> CONCURRENCY; -h, --help,
 *  help -> help. Every other argument is left to the updater. A missing or non-positive value is an error */
export function cliFlags(argv: readonly string[]): { env: Record<string, string>; help: boolean; error: string | null } {
  const env: Record<string, string> = {};
  const names: Record<string, [string, string]> = { l: ['-l', 'MAX_FETCHES'], limit: ['-l', 'MAX_FETCHES'], p: ['-p', 'CONCURRENCY'], parallel: ['-p', 'CONCURRENCY'] };
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help' || arg === 'help') { help = true; continue; }
    const m = /^(?:-(l|p)(.*)|--(limit|parallel)(?:=(.*))?)$/.exec(arg);
    if (!m) continue;
    const name = names[m[1] ?? m[3] ?? ''];
    const inline = m[1] ? m[2] : m[4];
    const value = inline !== undefined && inline !== '' ? inline : m[3] !== undefined && m[4] !== undefined ? '' : argv[++i] ?? '';
    if (!/^[1-9][0-9]*$/.test(value)) return { env, help, error: `${name[0]} needs a positive number, got '${value}'` };
    env[name[1]] = value;
  }
  return { env, help, error: null };
}
if (typeof require !== 'undefined' && require.main === module) {
  const cliFlagsRun = cliFlags(process.argv.slice(2));
  if (cliFlagsRun.error) { console.error(`update-data: ${cliFlagsRun.error}`); process.exit(2); }
  Object.assign(process.env, cliFlagsRun.env);
  if (cliFlagsRun.help) console.log(CLI_FLAGS_HELP);
}
// </cli-flags>
/** Names are the canonical environment knobs, not internal parser properties. */
function outputConfigEntries(config: Record<string, any>): [string, string][] {
  const values = new Map<string, string>();
  const aliases: Record<string, string> = {
    requestSleepSeconds: 'REQUEST_SLEEP', categories: 'CATEGORY',
    aumRange: 'AUM', terRange: 'TER', dividendYieldRange: 'DIVIDEND_YIELD', secYieldRange: 'SEC_YIELD',
    performanceRanges: 'PERFORMANCE', totalReturnRanges: 'TOTAL_RETURN',
    skipVanEck: 'SKIP_VANECK', skipProShares: 'SKIP_PROSHARES',
    skipWisdomTree: 'SKIP_WISDOMTREE', skipGoldmanSachs: 'SKIP_GOLDMANSACHS',
    skipGlobalX: 'SKIP_GLOBALX', skipNorthernTrust: 'SKIP_NORTHERNTRUST',
  };
  const range = (v: any): string => typeof v === 'string' ? v : v?.source ?? `${Number.isFinite(v?.min) ? v.min : ''}:${Number.isFinite(v?.max) ? v.max : ''}`;
  for (const [key, value] of Object.entries(config)) {
    if (['proxyGapMs', 'fetchTimeoutMs', 'retryDelayMs'].includes(key)) continue;
    const name = aliases[key] ?? (/^[A-Z0-9_]+$/.test(key) ? key : key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase());
    if (name === 'PERFORMANCE' || name === 'TOTAL_RETURN') {
      for (const period of ['YTD', '1Y', '3Y', '5Y', '10Y']) values.set(`${name}_${period}`, range(value?.[period]));
    } else if (['AUM', 'TER', 'DIVIDEND_YIELD', 'SEC_YIELD'].includes(name)) {
      values.set(name, range(value));
    } else {
      values.set(name, value instanceof Set ? Array.from(value).join(',') || 'all' : Array.isArray(value) ? value.join(',') || 'all' : outputClean(value));
    }
  }
  const first = ['MAX_FETCHES', 'REQUEST_SLEEP', 'CONCURRENCY'];
  return Array.from(values).sort(([a], [b]) => {
    const ai = first.indexOf(a), bi = first.indexOf(b);
    return (ai < 0 ? first.length : ai) - (bi < 0 ? first.length : bi) || a.localeCompare(b);
  });
}
function outputConfigValue(key: string, value: string): string {
  if (/TOKEN|PASSWORD|SECRET|COOKIE|SEC_UA/i.test(key)) return '<redacted>';
  if (key === 'TICKERS' && ['', 'null', 'undefined'].includes(value)) return 'all';
  return outputClean(value);
}
function outputPrintConfig(brand: string, config: Record<string, any>): void {
  const entries: [string, string][] = [...outputConfigEntries(config), ['VERBOSE', String(outputVerbose())]];
  console.log(`[ config    ] ${brand} updater:\n${entries.map(([key, value]) => `               ${key}=${outputConfigValue(key, value)}`).join('\n')}`);
}
function outputHasOutputFilters(config: Record<string, any>): boolean {
  return outputConfigEntries(config).some(([name, value]) =>
    /^(CATEGORY|AUM|TER|DIVIDEND_YIELD|SEC_YIELD|PERFORMANCE_|TOTAL_RETURN_)/.test(name) &&
    !['', ':', 'null', 'all'].includes(value));
}
function outputPrintFilter(selected: number, total: number, deferred = false): void {
  console.log(`[ filter    ] ${selected} of ${total} funds ${deferred ? 'selected for evaluation (data-dependent filters applied per fund)' : 'pass filters'}`);
}
function outputStable(value: any): any {
  if (Array.isArray(value)) return value.map(outputStable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter(key => !['generatedAt', 'catalogReadAt'].includes(key)).map(key => [key, outputStable(value[key])]));
  return value;
}
function outputContentKey(value: unknown): string { return JSON.stringify(outputStable(value)) ?? 'null'; }
/** One fund as published: the digest, the parsed meta.json and the content of every other json file by its path */
type OutputFund = { digest: string; meta?: any; files?: Record<string, string> };
async function outputInspectFund(root: URL | string, ticker: string): Promise<OutputFund> {
  const dir = outputJoin(root instanceof URL ? outputFileURLToPath(root) : root, 'funds', ticker);
  const hash = outputCreateHash('sha256');
  const files: Record<string, string> = {};
  async function visit(path: string): Promise<void> {
    const entries = await outputReadDir(path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) await visit(outputJoin(path, entry.name));
      else if (entry.name.endsWith('.json')) {
        const text = await outputReadFile(outputJoin(path, entry.name), 'utf8').catch(() => '');
        const name = outputJoin(path.slice(dir.length), entry.name);
        let content = text;
        try { content = outputContentKey(JSON.parse(text)); } catch { /* not json: compared as text */ }
        hash.update(name);
        hash.update(content);
        if (name !== 'meta.json') files[name] = content;
      }
    }
  }
  await visit(dir);
  const meta = await outputReadFile(outputJoin(dir, 'meta.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  return { digest: hash.digest('hex'), meta, files };
}
/** The groups of `changed=` in print order, and the group of every meta.json key, worksheet and data folder (not listed: other) */
const OUTPUT_GROUPS = ['price', 'nav', 'dividends', 'holdings', 'history', 'returns', 'other'];
const OUTPUT_GROUP_KEYS: Record<string, string> = Object.fromEntries(Object.entries({
  price: 'marketPrice closePrice closePriceValue closePriceAsOfDate pricing bidAskSpread bidAskSpreadValue midpoint',
  nav: 'nav navValue aum aumValue netAssets totalNetAssets netAssetsAsOf premiumDiscount premiumDiscountValue premiumDiscountAsOfDate premiumDiscountDerivedValue premiumDiscountHistory premium-discount sharesOutstanding shares',
  dividends: 'distributions Distributions distributionEvents distributionCount distributionFrequency yields dividendYield secYield secYieldText secYieldValue secYieldAsOf',
  holdings: 'holdings Holdings holdingsCount topHoldings',
  history: 'history Historical historyCount',
  returns: 'returns officialReturns officialMarketPriceReturns performance Performance metrics',
}).flatMap(([group, keys]) => keys.split(' ').map((key) => [key, group])));
/** The yield figures the dividend pass writes into meta.json after the fund line is printed (dividends block,
 *  dividendSetIndicated): until then the file holds the fund loop's own interim figure, so they are not compared. The plain
 *  dividendYield family only when the published one is the updater's indicated yield, an official yield counts */
const OUTPUT_DIVIDEND_FIGURE = /^indicated(Dividend)?Yield(Text)?$/;
const OUTPUT_DIVIDEND_FIGURE_ALL = /^(indicatedYield|indicatedDividendYield|dividendYield|effectiveYield)(Text|Basis|BasisText|Kind)?$|^(distributionRate|dividendYieldSource|effectiveYieldBasisCode|dividendYieldComputed|effectiveYieldComputed)$/;
/** Which field groups of one fund differ, as `price,holdings(3)`: the number counts the holdings or history rows that are new
 *  or changed (or gone, when more). Empty for a fund that was not published before. Clock stamps never count */
function outputChanged(before: OutputFund, after: OutputFund): string {
  if (!before.meta || !Object.keys(before.meta).length || !before.files) return '';
  const rows: Record<string, number> = {};
  const mark = (key: string): string => {
    const group = OUTPUT_GROUP_KEYS[key] ?? 'other';
    rows[group] = rows[group] ?? 0;
    return group;
  };
  const compare = (a: any, b: any, found: (key: string) => void): void => {
    Object.keys({ ...a, ...b }).forEach((key) => { if (outputContentKey(a?.[key]) !== outputContentKey(b?.[key])) found(key); });
  };
  const computed = [before.meta, before.meta.yields, before.meta.metrics].some((part) => part?.dividendYieldBasis === 'indicated');
  const skip = computed ? OUTPUT_DIVIDEND_FIGURE_ALL : OUTPUT_DIVIDEND_FIGURE;
  const clean = (meta: any): any => JSON.parse(JSON.stringify(meta ?? {}, (key, value) => (skip.test(key) ? undefined : value)));
  const published = clean(before.meta), fresh = clean(after.meta);
  compare(published, fresh, (key) => {
    if (key === 'worksheets') compare(published.worksheets, fresh.worksheets, mark);
    else if (key !== 'generatedAt' && key !== 'catalogReadAt') mark(key);
  });
  const old: Record<string, string[]> = {};
  const now: Record<string, string[]> = {};
  const collect = (into: Record<string, string[]>, group: string, content: string | undefined): void => {
    let page: any;
    try { page = JSON.parse(content ?? 'null'); } catch { return; }
    if (Array.isArray(page?.rows)) into[group] = (into[group] ?? []).concat(page.rows.map(outputContentKey));
  };
  const files = { ...before.files, ...after.files };
  Object.keys(files).forEach((name) => {
    const folder = name.split(/[\\/]/).filter(Boolean);
    const group = OUTPUT_GROUP_KEYS[folder.length > 1 ? folder[0] : ''] ?? 'other';
    collect(old, group, before.files?.[name]);
    collect(now, group, after.files?.[name]);
    if (before.files?.[name] !== after.files?.[name]) rows[group] = rows[group] ?? 0;
  });
  const missing = (from: string[], other: string[]): number => {
    const left: Record<string, number> = {};
    other.forEach((row) => { left[row] = (left[row] ?? 0) + 1; });
    return from.filter((row) => (left[row] ? (left[row]--, false) : true)).length;
  };
  ['holdings', 'history'].forEach((group) => {
    if (rows[group] === undefined) return;
    const a = old[group] ?? [], b = now[group] ?? [];
    rows[group] = Math.max(missing(b, a), missing(a, b));
  });
  return OUTPUT_GROUPS.filter((group) => rows[group] !== undefined).map((group) => (rows[group] ? `${group}(${rows[group]})` : group)).join(',');
}
const outputCount = (value: any): unknown => typeof value === 'number' ? value : Array.isArray(value) ? value.length : value?.totalRows ?? value?.rows?.length ?? null;
const outputScalar = (value: any): any => value && typeof value === 'object' ? value.display ?? value.value ?? null : value;
const outputUnits: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12, THOUSAND: 1e3, MILLION: 1e6, BILLION: 1e9, TRILLION: 1e12 };
function outputMoney(value: any): string {
  const raw = value && typeof value === 'object' && typeof value.value === 'number' && Number.isFinite(value.value) ? value.value : outputScalar(value);
  if (raw === null || raw === undefined || raw === '—' || raw === '--') return 'null';
  const text = String(raw).replace(/[$,\s]/g, '');
  const match = text.match(/^([+-]?[\d.]+)(K|M|B|T|Thousand|Million|Billion|Trillion)?$/i);
  if (!match) return outputClean(raw);
  const number = Number(match[1]) * (outputUnits[match[2]?.toUpperCase() ?? ''] ?? 1);
  if (!Number.isFinite(number)) return 'null';
  for (const [unit, scale] of [['T', 1e12], ['B', 1e9], ['M', 1e6], ['K', 1e3]] as const) {
    if (Math.abs(number) >= scale) return `$${(number / scale).toFixed(1)}${unit}`;
  }
  return `$${number.toFixed(2)}`;
}
/** Yields: rounded to 2 decimals without trailing zeros; placeholders are omitted like null. */
function outputPercent(value: any): unknown {
  const raw = outputScalar(value);
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Number(raw.toFixed(2)) : null;
  const text = String(raw).trim().replace(/%$/, '').trim();
  if (['', '-', '—', '--', 'n/a'].includes(text.toLowerCase())) return null;
  const number = Number(text.replace(/,/g, ''));
  return Number.isFinite(number) ? Number(number.toFixed(2)) : outputClean(raw);
}
function outputFundLine(index: number, total: number, ticker: string, status: string, data: any = {}, reason?: unknown): string {
  const metrics = data.metrics ?? {};
  // Presentation only. Keep valid zero/false values; omit unavailable fields.
  // outputMoney returns the string 'null' for an unavailable monetary value.
  const field = (key: string, value: unknown): string =>
    value === null || value === undefined || value === 'null' ? '' : `${key}=${outputClean(value)}`;
  const sources = [
    field('official', data.officialHistoryCount),
    field('yahoo', data.yahooHistoryCount),
  ].filter(part => part !== '').join(' ');
  const detail = [
    field('port', data.portId ?? data.portfolioId),
    field('history', outputCount(data.history ?? data.historyCount)),
    sources ? `(${sources})` : '',
    field('holdings', outputCount(data.holdings ?? data.holdingsCount)),
    field('divs', outputCount(data.worksheets?.Distributions ?? data.distributions)),
    field('netAssets', outputMoney(data.netAssets ?? data.aum)),
    field('total', outputMoney(data.totalFundNetAssets ?? data.totalNetAssets)),
    field('div', outputPercent(data.trailingYield ?? data.yields?.effectiveYield ?? data.yields?.dividendYield ?? data.dividendYield ?? metrics.dividendYield)),
    field('sec', outputPercent(data.secYield ?? data.yields?.secYield ?? metrics.secYield)),
    field('wp', data.workplaceRaw),
    field('changed', data.changed || null),
  ].filter(part => part !== '').join(' ');
  // The slash always sits in the same column: n right-aligned to 4, N left-aligned to 4 (Stocks counts up to 7670/7670).
  return `[ ${String(index).padStart(4)}/${String(total).padEnd(4)} ] ${outputClean(ticker).padEnd(6)} ${status.padEnd(9)}${detail ? ` ${detail}` : ''}${reason ? ` reason=${outputClean(reason)}` : ''}`;
}
function outputCreateReporter(root: URL | string, total: number) {
  let completed = 0;
  const tally = new Map<string, number>();
  return {
    before: (ticker: string) => outputInspectFund(root, ticker),
    async result(ticker: string, before: OutputFund, status?: string, reason?: unknown, extra: any = {}) {
      const after = await outputInspectFund(root, ticker);
      const final = status ?? (before.digest === after.digest ? 'unchanged' : 'updated');
      tally.set(final, (tally.get(final) ?? 0) + 1);
      const changed = final === 'updated' ? outputChanged(before, after) : '';
      console.log(outputFundLine(++completed, total, ticker, final, { ...after.meta, ...extra, changed }, reason));
    },
    /** First [ done ] line: the statuses of every fund line this reporter printed. */
    summary(startedAt: number): string {
      const order = ['updated', 'unchanged', 'kept', 'skipped', 'failed'];
      const statuses = [...order, ...Array.from(tally.keys()).filter(status => !order.includes(status))];
      return `[ done      ] ${completed} fund${completed === 1 ? '' : 's'}: ${statuses.map(status => `${tally.get(status) ?? 0} ${status}`).join(', ')} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    },
  };
}
/** Second [ done ] line: published totals. */
function outputCounts(funds: number, holdings: number, history: number): string {
  return `[ done      ] counts: ${funds.toLocaleString('en-US')} funds / ${holdings.toLocaleString('en-US')} holdings rows / ${history.toLocaleString('en-US')} history rows`;
}


// ---------------------------------------------------------------------------
// ARK catalog and stable public endpoints
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;
type Range = { min: number; max: number; source?: string };
type ReturnPeriod = 'YTD' | '1Y' | '3Y' | '5Y' | '10Y';
type RangeMap = Partial<Record<ReturnPeriod, Range>>;

export type ArkFund = {
  ticker: string;
  name: string;
  category: string;
  fundPage: string;
  holdingsCsv: string;
  trustCik: string;
  /** The issuer page is on 21shares.com: facts from it, prices and history from Yahoo; it links no holdings file. Default: ARK. */
  issuer?: '21shares';
};

const ASSETS = 'https://assets.ark-funds.com/fund-documents/funds-etf-csv';
const ARK_SITE = 'https://www.ark-funds.com';
export const ARK_CATALOG_URL = `${ARK_SITE}/our-etfs/`;
const SEC_FUND_TICKERS_URL = 'https://www.sec.gov/files/company_tickers_mf.json';
const SEC_COMPANY_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const YAHOO_CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';
const API_ROOT = path.join(__dirname, '..', 'api', 'ark');
const INDEX_FILE = path.join(API_ROOT, 'index.json');
const STATE_FILE = path.join(API_ROOT, 'update-state.json');
const DEFAULT_HOLDINGS_PAGE_SIZE = 250;
/** An older holdings CSV counts as a failed source: ARK leaves the old file online when a renamed fund gets a new file name (ARKF, ARKW in 2026). */
export const MAX_HOLDINGS_CSV_AGE_DAYS = 7;
const DEFAULT_HISTORY_PAGE_SIZE = 1000;
const DEFAULT_REQUEST_SLEEP = 1.5;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_SEC_UA = '';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const RETURN_PERIODS: readonly ReturnPeriod[] = ['YTD', '1Y', '3Y', '5Y', '10Y'];
const AUM_PRESETS = {
  nano: { min: 0, max: 10_000_000 },
  micro: { min: 10_000_000, max: 300_000_000 },
  small: { min: 300_000_000, max: 2_000_000_000 },
  mid: { min: 2_000_000_000, max: 10_000_000_000 },
  large: { min: 10_000_000_000, max: Number.POSITIVE_INFINITY },
} as const;
type AumPreset = keyof typeof AUM_PRESETS;
const AMOUNT_SUFFIXES: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

export const ARK_FUNDS: readonly ArkFund[] = [
  { ticker: 'ARKD', name: 'ARK DIET Q1 Buffer ETF', category: 'Defined Outcome', fundPage: `${ARK_SITE}/funds/arkd`, holdingsCsv: `${ASSETS}/ARK_DIET_Q1_BUFFER_ETF_ARKD_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKE', name: 'ARK DIET Q3 Buffer ETF', category: 'Defined Outcome', fundPage: `${ARK_SITE}/funds/arke`, holdingsCsv: `${ASSETS}/ARK_DIET_Q3_BUFFER_ETF_ARKE_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKF', name: 'ARK Blockchain & Fintech Innovation ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkf`, holdingsCsv: `${ASSETS}/ARK_BLOCKCHAIN_%26_FINTECH_INNOVATION_ETF_ARKF_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKG', name: 'ARK Genomic Revolution ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkg`, holdingsCsv: `${ASSETS}/ARK_GENOMIC_REVOLUTION_ETF_ARKG_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKI', name: 'ARK DIET Q2 Buffer ETF', category: 'Defined Outcome', fundPage: `${ARK_SITE}/funds/arki`, holdingsCsv: `${ASSETS}/ARK_DIET_Q2_BUFFER_ETF_ARKI_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKK', name: 'ARK Innovation ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkk`, holdingsCsv: `${ASSETS}/ARK_INNOVATION_ETF_ARKK_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKQ', name: 'ARK Autonomous Technology & Robotics ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkq`, holdingsCsv: `${ASSETS}/ARK_AUTONOMOUS_TECH._%26_ROBOTICS_ETF_ARKQ_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKT', name: 'ARK DIET Q4 Buffer ETF', category: 'Defined Outcome', fundPage: `${ARK_SITE}/funds/arkt`, holdingsCsv: `${ASSETS}/ARK_DIET_Q4_BUFFER_ETF_ARKT_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKW', name: 'ARK Next Generation Technology ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkw`, holdingsCsv: `${ASSETS}/ARK_NEXT_GENERATION_TECHNOLOGY_ETF_ARKW_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKX', name: 'ARK Space & Defense Innovation ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/arkx`, holdingsCsv: `${ASSETS}/ARK_SPACE_%26_DEFENSE_INNOVATION_ETF_ARKX_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'ARKY', name: 'ARK Active Autocallable Income ETF', category: 'Structured Income', fundPage: `${ARK_SITE}/funds/arky`, holdingsCsv: `${ASSETS}/ARK_ACTIVE_AUTOCALLABLE_INCOME_ETF_ARKY_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'IZRL', name: 'ARK Israel Innovative Technology ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/izrl`, holdingsCsv: `${ASSETS}/ARK_ISRAEL_INNOVATIVE_TECHNOLOGY_ETF_IZRL_HOLDINGS.csv`, trustCik: '0001579982' },
  { ticker: 'PRNT', name: 'The 3D Printing ETF', category: 'Thematic Equity', fundPage: `${ARK_SITE}/funds/prnt`, holdingsCsv: `${ASSETS}/THE_3D_PRINTING_ETF_PRNT_HOLDINGS.csv`, trustCik: '0001579982' },
  // the former ARKB: the same trust, sponsored by 21Shares, ARK is its sub-advisor (8-K in CLOSED_FUNDS)
  { ticker: 'TBIT', name: '21shares Bitcoin ETF', category: 'Digital Assets', fundPage: 'https://www.21shares.com/en-us/products-us/tbit', holdingsCsv: '', trustCik: '0001869699', issuer: '21shares' },
];

const ARK_FUND_BY_TICKER = new Map(ARK_FUNDS.map((fund) => [fund.ticker, fund]));

export const HOLDINGS_HEADERS = ['Name', 'Ticker', 'Identifier', 'Weight', 'Market Value', 'Shares Held', 'Asset Category'] as const;
export const ARKY_HOLDINGS_HEADERS = ['Name', 'Ticker', 'Identifier', 'Weight', 'Market Value', 'Shares Held', 'Asset Category', 'Notional per Note'] as const;
/** Funds whose holdings legitimately fail a holdingsGuard check (geared, futures, look-through, top-N lists): ticker, or '*' for every fund -> relaxed checks. */
export const HOLDINGS_GUARD_RELAX: Record<string, string[]> = {};
/** Funds the issuer closed or gave away, each confirmed from an SEC filing or the issuer notice (`source`): never fetched or guarded, last published data kept, index row marked closed. */
export const CLOSED_FUNDS: ClosedFund[] = [
  // not liquidated: the trust became 21Shares Bitcoin ETF, its shares trade as TBIT since this day (8-K, item 8.01)
  { ticker: 'ARKB', closed: '2026-12-14', source: 'https://www.sec.gov/Archives/edgar/data/1869699/000121390026129288/ea0315308-8k_21shares.htm' },
];
/** Funds of CLOSED_FUNDS that leave the feed for good: no index row, no files (owner 2026-12-27). A closed fund that is not here keeps its row. */
export const REMOVED_FUNDS: string[] = ['ARKB'];
export const HISTORY_HEADERS = ['Date', 'NAV', 'Market Price', 'Premium/Discount'] as const;
export const YAHOO_HISTORY_HEADERS = ['Date', 'Close', 'Adj Close', 'Volume'] as const;

export type HoldingRow = Record<string, string>;
export type ParsedHoldings = {
  ticker: string;
  headers: string[];
  rows: HoldingRow[];
  asOfDate: string;
  totalRows: number;
  sourceKind: 'official ARK daily holdings CSV' | 'official ARKY structured-note holdings CSV';
};
export type ArkDailyPoint = { date: string; nav: number | null; marketPrice: number | null; premiumDiscount: number | null };
// adjCloseRaw: Yahoo's unrounded value, only used to tell float noise from a real change (never persisted).
export type YahooPricePoint = { date: string; close: number | null; adjClose: number | null; volume: number | null; adjCloseRaw?: number | null };
export type YahooDividend = { date: string; amount: number };
export type YahooChart = {
  points: YahooPricePoint[];
  dividends: YahooDividend[];
  exchangeName: string | null;
  currency: string | null;
  regularMarketPrice: number | null;
  firstTradeDate: string | null;
};
export type ArkPerformance = {
  ticker: string | null;
  asOfDate: string;
  navAnnualized: Record<string, number | null>;
  navCumulative: Record<string, number | null>;
  navCalendar: Record<string, number | null>;
  marketAnnualized: Record<string, number | null>;
  marketCumulative: Record<string, number | null>;
};
export type ArkOverview = {
  ticker: string | null;
  netAssets: number | null;
  netAssetsText: string;
  fundType: string;
  cusip: string | null;
  isin: string | null;
  exchange: string | null;
  inceptionDate: string | null;
  expenseRatio: number | null;
  expenseRatioText: string | null;
  asOfDate: string | null;
  secYield: number | null;
};

// ---------------------------------------------------------------------------
// Pure text, number, date, and category helpers
// ---------------------------------------------------------------------------

export function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, digits: string) => String.fromCodePoint(Number.parseInt(digits, 16)));
}

export function htmlText(fragment: string): string {
  return cleanText(decodeHtmlEntities(String(fragment ?? '').replace(/<br\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, ' ')));
}

export function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  let text = cleanText(value);
  if (!text || /^[-—–]+$/.test(text) || /^(n\/a|na|none|null)$/i.test(text)) return null;
  let negative = false;
  if (/^\(.*\)$/.test(text)) { negative = true; text = text.slice(1, -1); }
  text = text.replace(/[$,%\s,]/g, '');
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -parsed : parsed;
}

export function parseAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = cleanText(value).replace(/,/g, '');
  const match = /\(?\s*(-?\d+(?:\.\d+)?)\s*(trillion|billion|million|thousand|[KMBT])?\s*\)?/i.exec(text);
  if (!match) return numberOrNull(text);
  const suffix = (match[2] || '').toUpperCase();
  const multiplier = suffix.startsWith('TR') || suffix === 'T' ? 1e12
    : suffix.startsWith('B') ? 1e9
      : suffix.startsWith('M') ? 1e6
        : suffix.startsWith('K') || suffix.startsWith('TH') ? 1e3 : 1;
  const amount = Number(match[1]) * multiplier;
  return Number.isFinite(amount) ? amount : null;
}

export function round(value: number, digits = 2): number {
  const scale = 10 ** digits;
  return Math.round((value + Number.EPSILON) * scale) / scale;
}

export function toIsoDate(value: unknown): string {
  const text = cleanText(value);
  if (!text) return '';
  // Calendar dates (ISO, U.S., month names): pure text, the same day in every time zone (shared calendar-dates block)
  const calendar = calendarIso(text);
  if (calendar) return calendar;
  // An HTTP timestamp (the ARKY CSV's Last-Modified header) names its zone: its UTC day; anything else is no date
  if (!/(?:GMT|UTC|Z|[+-]\d{2}:?\d{2})$/i.test(text)) return '';
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '';
}

/** ISO timestamp without milliseconds, e.g. 2026-10-03T04:05:06Z. */
export function isoStamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function displayDate(value: unknown): string {
  const iso = toIsoDate(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return cleanText(value);
  const month = Number(match[2]);
  return `${MONTHS[month - 1] || match[2]} ${String(Number(match[3])).padStart(2, '0')} ${match[1]}`;
}

export function formatUsDate(value: unknown): string {
  const iso = toIsoDate(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return match ? `${match[2]}/${match[3]}/${match[1]}` : cleanText(value);
}

export function formatMoney(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e12) return `$${(value / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(value / 1e3).toFixed(2)}K`;
  return `$${value.toFixed(2)}`;
}

export function formatPercent(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? '—' : `${value.toFixed(digits)}%`;
}

export function categoryForType(rawType: string, fallback: string): string {
  const type = cleanText(rawType).toLowerCase();
  if (/digital asset|bitcoin|crypto/.test(type)) return 'Digital Assets';
  if (/autocall|structured income|income etf/.test(type)) return 'Structured Income';
  if (/buffer|defined outcome|\bdie?t\b/.test(type)) return 'Defined Outcome';
  return fallback;
}

function tickerOrBlank(value: unknown): string {
  const ticker = cleanText(value).toUpperCase();
  return ['-', '--', '—', 'N/A', 'NA', 'NONE'].includes(ticker) ? '' : ticker;
}

/**
 * A holdings CSV ticker as an exchange ticker: ARK writes some U.S. listings Bloomberg-style with the U.S. composite or
 * exchange code (`XRAY UW`, `RKLB UQ`, `GRMN UN`, `ABC US`), which no watchlist reads: that suffix is dropped. A foreign
 * exchange code (`DSY FP`, `HEXAB SS`, `STMN SE`) stays, it tells the market apart.
 */
export function arkHoldingTicker(value: unknown): string {
  return tickerOrBlank(value).replace(/^([A-Z0-9.\/-]+)\s+U[ABCDFJLMNOPQRSTUVWX]$/, '$1');
}

export function classifyArkAsset(nameValue: unknown, tickerValue: unknown): string {
  const name = cleanText(nameValue).toUpperCase();
  const ticker = tickerOrBlank(tickerValue);
  if (/GOLDMAN.*TRSY|MONEY MARKET|CASH AND CASH EQUIVALENTS|CASH & CASH EQUIVALENTS|CASH SWEEP/.test(name)) return 'Cash & Equivalents';
  if (/TREASURY|T-BILL|T BILL/.test(name)) return 'Treasury';
  if (/AUTOCALL|ELN|TRS|STRUCTURED NOTE|EQUITY LINKED NOTE/.test(name)) return 'Structured Note';
  if (/BITCOIN|ETHEREUM|DIGITAL ASSET|CRYPTO/.test(name) || ['BTC', 'ETH', 'BITCOIN'].includes(ticker)) return 'Digital Asset';
  if (/ETF|FUND|TRUST|MUTUAL/.test(name)) return 'Fund';
  if (!ticker) return 'Other';
  return 'Equity';
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV parser and official holdings mapping
// ---------------------------------------------------------------------------

export function parseCsv(text: string): string[][] {
  const body = String(text).replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (quoted) {
      if (char === '"') {
        if (body[index + 1] === '"') { field += '"'; index += 1; }
        else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (char !== '\r') field += char;
  }
  if (quoted) throw new Error('CSV: unterminated quoted field');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ''));
}

export function headerKey(value: unknown): string {
  return cleanText(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function parseArkHoldingsCsv(text: string, tickerValue: string, modifiedAt = ''): ParsedHoldings {
  const ticker = tickerOrBlank(tickerValue);
  const fund = ARK_FUND_BY_TICKER.get(ticker);
  if (!fund) throw new Error(`holdings: unsupported ARK ETF ticker ${ticker || '(empty)'}`);
  const table = parseCsv(text);
  const headerIndex = table.findIndex((row) => row.some((cell) => ['company', 'position'].includes(headerKey(cell))));
  if (headerIndex < 0) throw new Error(`${ticker} holdings CSV: header row not found`);
  const header = table[headerIndex].map(headerKey);
  const indexOf = (key: string): number => header.indexOf(key);
  const at = (row: string[], key: string): string => {
    const index = indexOf(key);
    return index < 0 ? '' : cleanText(row[index] ?? '');
  };
  const arky = indexOf('position') >= 0 && indexOf('notionalpernote') >= 0 && indexOf('marketweight') >= 0;
  const asOfFromModified = toIsoDate(modifiedAt);
  const rows: HoldingRow[] = [];
  let asOfDate = '';
  if (arky) {
    if (ticker !== 'ARKY') throw new Error(`${ticker} holdings CSV: unexpected structured-note layout`);
    for (const row of table.slice(headerIndex + 1)) {
      const name = at(row, 'position');
      if (!name) continue;
      const cusip = at(row, 'cusip');
      // the issuer appends its legal disclaimer as one more "position" without a CUSIP or a weight: it is no holding
      if (!cusip && numberOrNull(at(row, 'marketweight')) === null) continue;
      const notional = at(row, 'notionalpernote');
      rows.push({
        Name: name,
        Ticker: '',
        Identifier: cusip,
        Weight: at(row, 'marketweight'),
        'Market Value': at(row, 'marketvalue'),
        'Shares Held': '',
        'Asset Category': classifyArkAsset(name, ''),
        'Notional per Note': notional,
      });
    }
    asOfDate = asOfFromModified;
  } else {
    const required = ['date', 'fund', 'company', 'ticker', 'cusip', 'shares', 'marketvalue', 'weight'];
    const missing = required.filter((key) => indexOf(key) < 0);
    if (missing.length) throw new Error(`${ticker} holdings CSV: missing standard columns ${missing.join(', ')}`);
    for (const row of table.slice(headerIndex + 1)) {
      const name = at(row, 'company');
      if (!name) continue;
      const rowTicker = at(row, 'fund').toUpperCase();
      if (rowTicker && rowTicker !== ticker) throw new Error(`${ticker} holdings CSV contains fund ${rowTicker}`);
      const sourceDate = toIsoDate(at(row, 'date'));
      // The snapshot date is the newest row date, not the first row's (a stale leading row must not date the file).
      if (sourceDate && sourceDate > asOfDate) asOfDate = sourceDate;
      const holdingTicker = arkHoldingTicker(at(row, 'ticker'));
      rows.push({
        Name: name,
        Ticker: holdingTicker,
        Identifier: at(row, 'cusip'),
        Weight: at(row, 'weight'),
        'Market Value': at(row, 'marketvalue'),
        'Shares Held': at(row, 'shares'),
        'Asset Category': classifyArkAsset(name, holdingTicker),
      });
    }
    if (!asOfDate) asOfDate = asOfFromModified;
  }
  if (!rows.length) throw new Error(`${ticker} holdings CSV contains no positions`);
  return {
    ticker,
    headers: [...(arky ? ARKY_HOLDINGS_HEADERS : HOLDINGS_HEADERS)],
    rows,
    asOfDate,
    totalRows: rows.length,
    sourceKind: arky ? 'official ARKY structured-note holdings CSV' : 'official ARK daily holdings CSV',
  };
}

// ---------------------------------------------------------------------------
// Official ARK HTML/JSON response parsers
// ---------------------------------------------------------------------------

export function parseArkCatalogHtml(html: string): ArkFund[] {
  const discovered = new Set<string>();
  for (const match of Array.from(String(html).matchAll(/\/funds\/([a-z0-9]+)/gi))) {
    const ticker = String(match[1]).toUpperCase();
    if (ARK_FUND_BY_TICKER.has(ticker)) discovered.add(ticker);
  }
  return ARK_FUNDS.filter((fund) => discovered.has(fund.ticker));
}

/** Slugs on the official ETF page that are not ETFs of the trust (ARK Venture Fund is an interval fund). */
const NON_ETF_SLUGS: ReadonlySet<string> = new Set(['ARKVX']);

/** Every `/funds/<slug>` on the official ETF page, upper-cased: the only official discovery source for ARK funds. */
export function parseArkCatalogSlugs(html: string): string[] {
  const slugs = new Set<string>();
  for (const match of Array.from(String(html).matchAll(/\/funds\/([a-z]{3,6})(?![a-z0-9-])/gi))) slugs.add(String(match[1]).toUpperCase());
  return Array.from(slugs).sort();
}

/** Tickers the official page lists that are neither in the built-in catalog nor a known non-ETF. */
export function detectUnlistedArkFunds(html: string): string[] {
  return parseArkCatalogSlugs(html).filter((ticker) => !ARK_FUND_BY_TICKER.has(ticker) && !NON_ETF_SLUGS.has(ticker));
}

export function extractFundPageId(html: string): string | null {
  const match = /\/api\/fund\/overview\/(\d+)/i.exec(String(html));
  return match ? match[1] : null;
}

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

function detailsItems(html: string): Map<string, string> {
  const items = new Map<string, string>();
  for (const match of Array.from(String(html).matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi))) {
    const body = match[1];
    const span = /<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(body);
    if (!span || span.index === undefined) continue;
    const label = htmlText(body.slice(0, span.index)).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
    const value = htmlText(span[1]);
    if (label) items.set(label, value);
  }
  return items;
}

function totalFeeText(html: string): string | null {
  const match = /<b\b[^>]*>\s*TOTAL FEES\s*<\/b>[\s\S]*?<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(String(html));
  return match ? htmlText(match[1]) || null : null;
}

export function parseArkOverview(payload: unknown): ArkOverview {
  const root = record(payload);
  const details = detailsItems(String(root.detailsView ?? ''));
  const fees = totalFeeText(String(root.feesView ?? ''));
  const netAssetsText = details.get('NET ASSETS') || '';
  const expenseText = details.get('EXPENSE RATIO') || fees || '';
  const dateMatch = /(?:as\s+of\s+)?(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/i.exec(cleanText(root.formattedDate));
  return {
    ticker: details.get('TICKER')?.toUpperCase() || null,
    netAssets: parseAmount(netAssetsText),
    netAssetsText,
    fundType: details.get('TYPE') || '',
    cusip: details.get('CUSIP') || null,
    isin: details.get('ISIN') || null,
    exchange: details.get('PRIMARY EXCHANGE') || null,
    inceptionDate: toIsoDate(details.get('INCEPTION DATE')) || null,
    expenseRatio: numberOrNull(expenseText),
    expenseRatioText: expenseText || null,
    asOfDate: dateMatch ? toIsoDate(dateMatch[1]) || null : null,
    secYield: numberOrNull(details.get('30 DAY SEC YIELD') || details.get('SEC YIELD') || ''),
  };
}

/** The facts of a 21shares.com US product page: NAV and AUM from its key information, the identifiers from its JSON-LD. */
export function parse21SharesPage(html: string): { overview: ArkOverview; nav: number | null } {
  const property = (name: string): string | null => new RegExp(`"name":\\s*"${name}",\\s*"value":\\s*"([^"]+)"`).exec(html)?.[1] ?? null;
  const element = (name: string): string => {
    const at = html.indexOf(`data-element="${name}"`);
    if (at < 0) return '';
    const next = html.indexOf('data-element="', at + 14);
    return cleanText(html.slice(html.indexOf('>', at) + 1, next < 0 ? at + 2000 : next).replace(/<[^>]*(?:>|$)/g, ' '));
  };
  const dollars = (name: string): number | null => { const text = /\$\s*([\d,]+(?:\.\d+)?)/.exec(element(name))?.[1]; return text ? Number(text.replace(/,/g, '')) : null; };
  const netAssets = dollars('ki3-net-assets');
  const fee = /Expense ratio:\s*(\d+(?:\.\d+)?)%/i.exec(html)?.[1] ?? null;
  const exchange = property('Primary exchange');
  const isin = property('ISIN');
  return {
    nav: dollars('ki3-nav-per-unit'),
    overview: {
      ticker: property('Ticker')?.toUpperCase() ?? null, netAssets, netAssetsText: netAssets === null ? '' : formatMoney(netAssets), fundType: '',
      // the page prints the CUSIP without its leading zero and with the check digit of the ISIN: a US ISIN holds the right one
      cusip: /^US([0-9A-Z]{9})\d$/.exec(isin ?? '')?.[1] ?? null, isin, exchange: exchange && /^Cboe BZX/i.test(exchange) ? 'Cboe BZX' : exchange,
      inceptionDate: toIsoDate(/Inception Date\s+([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(element('ki3-inception-date'))?.[1]) || null,
      expenseRatio: fee === null ? null : Number(fee), expenseRatioText: fee === null ? null : `${fee}%`, asOfDate: null, secYield: null,
    },
  };
}

export function parseArkNavHistory(payload: unknown): ArkDailyPoint[] {
  const chart = record(payload).chartData;
  if (!Array.isArray(chart)) return [];
  const byDate = new Map<string, ArkDailyPoint>();
  for (const raw of chart) {
    const item = record(raw);
    const epoch = numberOrNull(item.epochDateMilliSeconds);
    if (epoch === null) continue;
    const milliseconds = epoch < 100_000_000_000 ? epoch * 1000 : epoch;
    const date = new Date(milliseconds).toISOString().slice(0, 10);
    const nav = numberOrNull(item.nav);
    const marketPrice = numberOrNull(item.marketPrice);
    if (nav === null && marketPrice === null) continue;
    const premiumDiscount = nav !== null && nav !== 0 && marketPrice !== null
      ? round(((marketPrice - nav) / nav) * 100, 4)
      : null;
    byDate.set(date, { date, nav, marketPrice, premiumDiscount });
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function htmlTableRows(fragment: string): string[][] {
  const rows: string[][] = [];
  for (const rowMatch of Array.from(String(fragment).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi))) {
    const cells: string[] = [];
    for (const cellMatch of Array.from(rowMatch[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi))) cells.push(htmlText(cellMatch[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function sectionTableRows(view: string, sectionId: string): string[][] {
  const match = new RegExp(`id=["']${sectionId}["']`, 'i').exec(view);
  if (!match || match.index === undefined) return [];
  const remaining = view.slice(match.index);
  const nextSection = /id=["']tab-(?:annualized|cumulative|calendar-year)["']/gi;
  nextSection.lastIndex = 4;
  const next = nextSection.exec(remaining);
  const section = next ? remaining.slice(0, next.index) : remaining;
  const table = /<table\b[^>]*>[\s\S]*?<\/table>/i.exec(section);
  return table ? htmlTableRows(table[0]) : [];
}

function periodKey(value: string): string {
  const key = cleanText(value).toLowerCase().replace(/\s+/g, ' ');
  if (/^1\s*year$/.test(key)) return '1Y';
  if (/^3\s*years?$/.test(key)) return '3Y';
  if (/^5\s*years?$/.test(key)) return '5Y';
  if (/^10\s*years?$/.test(key)) return '10Y';
  if (key === 'ytd') return 'YTD';
  if (/^1\s*months?$/.test(key)) return '1M';
  if (/^3\s*months?$/.test(key)) return '3M';
  if (key === 'since inception') return 'SI';
  const year = /^(\d{4})\s*year$/.exec(key);
  return year ? year[1] : key.toUpperCase();
}

function performanceRows(rows: string[][], desired: 'NAV' | 'MARKET PRICE'): Record<string, number | null> {
  if (!rows.length) return {};
  const header = rows[0].slice(1).map(periodKey);
  const target = rows.find((row) => cleanText(row[0]).toUpperCase() === desired);
  if (!target) return {};
  const values: Record<string, number | null> = {};
  for (let index = 0; index < header.length; index += 1) values[header[index]] = numberOrNull(target[index + 1] ?? null);
  return values;
}

export function parseArkPerformance(payload: unknown): ArkPerformance {
  const root = record(payload);
  const view = String(root.view ?? '');
  const dateMatch = /As\s+of\s*(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2})/i.exec(view);
  const annual = sectionTableRows(view, 'tab-annualized');
  const cumulative = sectionTableRows(view, 'tab-cumulative');
  const calendar = sectionTableRows(view, 'tab-calendar-year');
  return {
    ticker: cleanText(root.ticker).toUpperCase() || null,
    asOfDate: dateMatch ? toIsoDate(dateMatch[1]) : '',
    navAnnualized: performanceRows(annual, 'NAV'),
    navCumulative: performanceRows(cumulative, 'NAV'),
    navCalendar: performanceRows(calendar, 'NAV'),
    marketAnnualized: performanceRows(annual, 'MARKET PRICE'),
    marketCumulative: performanceRows(cumulative, 'MARKET PRICE'),
  };
}

export const OFFICIAL_RETURNS_BASIS = 'official ARK Invest NAV total returns (fund performance API, month-end series)';
export const YAHOO_RETURNS_BASIS = 'Yahoo Finance adjusted close total-return proxy (official ARK performance unavailable)';
export const UNAVAILABLE_RETURNS_BASIS = 'no returns available (official ARK performance and Yahoo Finance history both unavailable)';
export const RETURN_METRIC_KEYS = ['ytd', 'tr1y', 'tr3y', 'tr5y', 'tr10y', 'cagr3y', 'cagr5y', 'cagr10y', 'siAnn'] as const;

function numberOrNullMetric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function validIsoDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * Pick the return metrics of ONE source layer (official > Yahoo > previous publication) and emit the
 * full contract key set (null when unavailable), ending with `returnsBasis` and `performanceAsOf` of that
 * same layer. Layers are never mixed key by key: a number a source later nulls stays null, and a value
 * never travels under another source's basis or date.
 */
export function resolveReturnMetrics(official: JsonRecord, yahoo: JsonRecord, previous: JsonRecord): JsonRecord {
  const layers: Array<{ name: 'official' | 'yahoo' | 'previous'; data: JsonRecord }> = [
    { name: 'official', data: official },
    { name: 'yahoo', data: yahoo },
    { name: 'previous', data: previous },
  ];
  const hasValues = (data: JsonRecord): boolean => RETURN_METRIC_KEYS.some((key) => numberOrNullMetric(data[key]) !== null);
  const hasBasis = (data: JsonRecord): boolean => typeof data.returnsBasis === 'string' && data.returnsBasis.trim() !== '';
  const chosen = layers.find((layer) => hasValues(layer.data))
    ?? layers.find((layer) => layer.name !== 'previous' && hasBasis(layer.data))
    ?? layers[2];
  const out: JsonRecord = {};
  for (const key of RETURN_METRIC_KEYS) out[key] = numberOrNullMetric(chosen.data[key]);
  const previousBasis = typeof chosen.data.returnsBasis === 'string' && chosen.data.returnsBasis.trim() && chosen.data.returnsBasis.trim() !== '-' ? chosen.data.returnsBasis.trim() : '';
  out.returnsBasis = chosen.name === 'official' ? OFFICIAL_RETURNS_BASIS : chosen.name === 'yahoo' ? YAHOO_RETURNS_BASIS : previousBasis || UNAVAILABLE_RETURNS_BASIS;
  out.performanceAsOf = validIsoDate(chosen.data.performanceAsOf);
  return out;
}

/** The shared young-fund rule (calendar anniversary of the inception, inclusive) with ARK's key names: annualized tables, return rows, metrics. */
const YOUNG_TABLE_HORIZONS: Record<string, number> = { '1Y': 1, '3Y': 3, '5Y': 5, '10Y': 10, SI: 1 };
const YOUNG_ROW_HORIZONS: Record<string, number> = { yr1: 1, yr3: 3, yr5: 5, yr10: 10, sinceInception: 1 };
const YOUNG_METRIC_HORIZONS: Record<string, number> = { tr1y: 1, tr3y: 3, tr5y: 5, tr10y: 10, cagr3y: 3, cagr5y: 5, cagr10y: 10, siAnn: 1 };

/** Drop annualized horizons (and since-inception annualized) longer than the fund's age. */
function ageGuarded(table: Record<string, number | null>, inceptionIso: string | null | undefined, asOfIso: string): Record<string, number | null> {
  return withoutYoungReturns(table, inceptionIso || null, asOfIso || null, YOUNG_TABLE_HORIZONS);
}

export function buildOfficialReturns(monthEnd: ArkPerformance | null, quarterEnd: ArkPerformance | null, inceptionIso: string | null = null): {
  monthEnd: JsonRecord;
  quarterEnd: JsonRecord;
  metrics: JsonRecord;
} {
  const monthAnn = ageGuarded(monthEnd?.navAnnualized ?? {}, inceptionIso, monthEnd?.asOfDate ?? '');
  const monthCum = monthEnd?.navCumulative ?? {};
  const quarterAnn = ageGuarded(quarterEnd?.navAnnualized ?? {}, inceptionIso, quarterEnd?.asOfDate ?? '');
  const quarterCum = quarterEnd?.navCumulative ?? {};
  const month: JsonRecord = {
    asOfDate: monthEnd?.asOfDate ? displayDate(monthEnd.asOfDate) : '',
    ytd: monthCum.YTD ?? null,
    yr1: monthAnn['1Y'] ?? null,
    yr3: monthAnn['3Y'] ?? null,
    yr5: monthAnn['5Y'] ?? null,
    yr10: monthAnn['10Y'] ?? null,
    sinceInception: monthAnn.SI ?? null,
    sinceInceptionCumulative: monthCum.SI ?? null,
    mo1: monthCum['1M'] ?? null,
    mo3: monthCum['3M'] ?? null,
  };
  const quarter: JsonRecord = {
    asOfDate: quarterEnd?.asOfDate ? displayDate(quarterEnd.asOfDate) : '',
    ytd: quarterCum.YTD ?? null,
    yr1: quarterAnn['1Y'] ?? null,
    yr3: quarterAnn['3Y'] ?? null,
    yr5: quarterAnn['5Y'] ?? null,
    yr10: quarterAnn['10Y'] ?? null,
    sinceInception: quarterAnn.SI ?? null,
    sinceInceptionCumulative: quarterCum.SI ?? null,
    mo1: quarterCum['1M'] ?? null,
    mo3: quarterCum['3M'] ?? null,
  };
  const cagr3y = typeof month.yr3 === 'number' ? month.yr3 : null;
  const cagr5y = typeof month.yr5 === 'number' ? month.yr5 : null;
  const cagr10y = typeof month.yr10 === 'number' ? month.yr10 : null;
  const metrics: JsonRecord = {
    ytd: month.ytd,
    tr1y: month.yr1,
    tr3y: cumulativeFromAnnualized(cagr3y, 3),
    tr5y: cumulativeFromAnnualized(cagr5y, 5),
    tr10y: cumulativeFromAnnualized(cagr10y, 10),
    cagr3y,
    cagr5y,
    cagr10y,
    siAnn: month.sinceInception,
    returnsBasis: OFFICIAL_RETURNS_BASIS,
    performanceAsOf: monthEnd?.asOfDate ? toIsoDate(monthEnd.asOfDate) || null : null,
  };
  return { monthEnd: month, quarterEnd: quarter, metrics };
}

// ---------------------------------------------------------------------------
// Yahoo Finance fallback and return calculations
// ---------------------------------------------------------------------------

/** First epoch second of the Yahoo request window: `max` -> 0, `Ny` -> N years before now. */
export function historyWindowStartEpoch(historyRange: string, nowEpochSeconds: number): number {
  const years = /^([1-9]\d*)y$/i.exec(historyRange.trim());
  return years ? Math.max(0, Math.floor(nowEpochSeconds - Number(years[1]) * 365.25 * 86_400)) : 0;
}

export function yahooChartUrl(tickerValue: string, nowEpochSeconds = Math.floor(Date.now() / 1000), historyRange = 'max'): string {
  const ticker = tickerOrBlank(tickerValue);
  const query = new URLSearchParams({
    period1: String(historyWindowStartEpoch(historyRange, nowEpochSeconds)),
    period2: String(Math.floor(nowEpochSeconds)),
    interval: '1d',
    events: 'div|split',
    includeAdjustedClose: 'true',
  });
  return `${YAHOO_CHART_URL}/${encodeURIComponent(ticker)}?${query.toString()}`;
}

export function yahooChartProvenanceUrl(tickerValue: string): string {
  return `${YAHOO_CHART_URL}/${encodeURIComponent(tickerOrBlank(tickerValue))}`;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function parseYahooChart(payload: unknown): YahooChart {
  const chart = record(record(payload).chart);
  const result = record(arrayValue(chart.result)[0]);
  if (!Object.keys(result).length) return { points: [], dividends: [], exchangeName: null, currency: null, regularMarketPrice: null, firstTradeDate: null };
  const timestamps = arrayValue(result.timestamp);
  const indicators = record(result.indicators);
  const quote = record(arrayValue(indicators.quote)[0]);
  const quoteClose = arrayValue(quote.close);
  const quoteVolume = arrayValue(quote.volume);
  const adjusted = record(arrayValue(indicators.adjclose)[0]);
  const adjustedClose = arrayValue(adjusted.adjclose);
  const points: YahooPricePoint[] = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const epoch = numberOrNull(timestamps[index]);
    if (epoch === null) continue;
    const date = new Date(epoch * 1000).toISOString().slice(0, 10);
    const closeRaw = numberOrNull(quoteClose[index]);
    const adjRaw = numberOrNull(adjustedClose[index]);
    if (closeRaw === null && adjRaw === null) continue;
    points.push({
      date,
      close: closeRaw === null ? null : round(closeRaw, 2),
      // Yahoo recomputes adjusted-close values, so persist the stable two-decimal value.
      adjClose: adjRaw === null ? null : round(adjRaw, 2),
      volume: numberOrNull(quoteVolume[index]),
      adjCloseRaw: adjRaw,
    });
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  const dividends: YahooDividend[] = [];
  const events = record(record(result.events).dividends);
  for (const [key, raw] of Object.entries(events)) {
    const event = record(raw);
    const epoch = numberOrNull(event.date) ?? numberOrNull(key);
    const amount = numberOrNull(event.amount);
    if (epoch === null || amount === null) continue;
    const date = new Date(epoch * 1000).toISOString().slice(0, 10);
    dividends.push({ date, amount });
  }
  dividends.sort((a, b) => a.date.localeCompare(b.date));
  const meta = record(result.meta);
  const regularMarketPrice = numberOrNull(meta.regularMarketPrice);
  const firstTradeEpoch = numberOrNull(meta.firstTradeDate);
  return {
    points,
    dividends,
    exchangeName: cleanText(meta.fullExchangeName ?? meta.exchangeName) || null,
    currency: cleanText(meta.currency) || null,
    regularMarketPrice,
    firstTradeDate: firstTradeEpoch === null ? null : new Date(firstTradeEpoch * 1000).toISOString().slice(0, 10),
  };
}

export function cumulativeFromAnnualized(annualized: number | null, years: number): number | null {
  if (annualized === null || !Number.isFinite(annualized) || years <= 0) return null;
  return round(((1 + annualized / 100) ** years - 1) * 100, 2);
}

export function annualizedFromCumulative(cumulative: number | null, years: number): number | null {
  if (cumulative === null || !Number.isFinite(cumulative) || years <= 0) return null;
  const base = 1 + cumulative / 100;
  return base <= 0 ? null : round((base ** (1 / years) - 1) * 100, 2);
}

export function paymentsPerYear(frequency: string | null | undefined): number | null {
  const text = cleanText(frequency).toLowerCase().replace(/[‐‑‒–—]/g, '-');
  if (['monthly', 'mdec', 'month'].includes(text)) return 12;
  if (['quarterly', 'qdec', 'quarter'].includes(text)) return 4;
  if (['semi-annually', 'semiannually', 'semi-annual', 'semiannual', 'sdec'].includes(text)) return 2;
  if (['annually', 'annual', 'ydec', 'yearly'].includes(text)) return 1;
  if (text === 'weekly') return 52;
  return null;
}

export function formatDistributionFrequency(value: unknown): string {
  const raw = cleanText(value);
  const normalized = raw.toLowerCase().replace(/[‐‑‒–—]/g, '-');
  if (!normalized || normalized === '-') return '00 - None';
  if (normalized === 'monthly' || normalized === 'mdec') return '01 - Monthly';
  if (normalized === 'quarterly' || normalized === 'qdec') return '04 - Quarterly';
  if (['semi-annually', 'semiannual', 'semi-annual', 'sdec'].includes(normalized)) return '06 - Semi-annually';
  if (['annually', 'annual', 'ydec', 'yearly'].includes(normalized)) return '12 - Annually';
  if (normalized === 'none') return '00 - None';
  if (normalized === 'unknown') return '00 - Unknown';
  if (normalized === 'irregular' || normalized === 'other') return '99 - Irregular';
  return raw;
}

export function inferDistributionFrequency(exDates: string[], referenceDate = new Date()): string | null {
  const cutoff = new Date(referenceDate.getTime() - 400 * 86_400_000).toISOString().slice(0, 10);
  const through = referenceDate.toISOString().slice(0, 10);
  const recent = Array.from(new Set(exDates.map(toIsoDate).filter((date) => date && date >= cutoff && date <= through))).sort();
  if (!recent.length) return null;
  if (recent.length < 3) return 'Unknown';
  const gaps = recent.slice(1).map((date, index) => (Date.parse(date) - Date.parse(recent[index])) / 86_400_000).filter((gap) => gap > 0);
  if (!gaps.length) return 'Unknown';
  const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
  if (mean >= 20 && mean <= 40) return 'Monthly';
  if (mean >= 70 && mean <= 110) return 'Quarterly';
  if (mean >= 150 && mean <= 215) return 'Semi-annually';
  if (mean >= 330 && mean <= 400) return 'Annually';
  return 'Irregular';
}

export function trailingDividendYield(dividends: YahooDividend[], price: number | null, asOfDate: string): number | null {
  if (price === null || price <= 0) return null;
  const end = toIsoDate(asOfDate);
  if (!end) return null;
  const start = new Date(`${end}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 365);
  const from = start.toISOString().slice(0, 10);
  const paid = dividends.filter((event) => event.date >= from && event.date <= end).reduce((sum, event) => sum + event.amount, 0);
  return paid > 0 ? round((paid / price) * 100, 2) : null;
}

function monthEndBefore(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
}

function quarterEndBefore(now: Date): string {
  const quarterStartMonth = Math.floor(now.getUTCMonth() / 3) * 3;
  return new Date(Date.UTC(now.getUTCFullYear(), quarterStartMonth, 0)).toISOString().slice(0, 10);
}

function addYears(iso: string, amount: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() + amount);
  return date.toISOString().slice(0, 10);
}

function addMonths(iso: string, amount: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 10);
}

function addDays(iso: string, amount: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function priceAtOrBefore(points: YahooPricePoint[], date: string): YahooPricePoint | null {
  let result: YahooPricePoint | null = null;
  for (const point of points) {
    if (point.date > date) break;
    if ((point.adjClose ?? point.close) !== null) result = point;
  }
  return result;
}

function totalReturn(points: YahooPricePoint[], endDate: string, startDate: string): number | null {
  const end = priceAtOrBefore(points, endDate);
  const start = priceAtOrBefore(points, startDate);
  const endValue = end?.adjClose ?? end?.close ?? null;
  const startValue = start?.adjClose ?? start?.close ?? null;
  if (!end || !start || endValue === null || startValue === null || startValue <= 0 || end.date <= start.date) return null;
  return round((endValue / startValue - 1) * 100, 2);
}

function annualizedReturn(points: YahooPricePoint[], endDate: string, years: number): number | null {
  const end = priceAtOrBefore(points, endDate);
  const startDate = addYears(endDate, -years);
  const start = priceAtOrBefore(points, startDate);
  const endValue = end?.adjClose ?? end?.close ?? null;
  const startValue = start?.adjClose ?? start?.close ?? null;
  if (!end || !start || endValue === null || startValue === null || startValue <= 0 || end.date <= start.date) return null;
  const days = (Date.parse(end.date) - Date.parse(start.date)) / 86_400_000;
  if (days < 300 * years) return null;
  return round(((endValue / startValue) ** (365.2425 / days) - 1) * 100, 2);
}

function sinceInceptionReturns(points: YahooPricePoint[], endDate: string): { annualized: number | null; cumulative: number | null } {
  const end = priceAtOrBefore(points, endDate);
  const start = points.find((point) => point.date <= endDate && (point.adjClose ?? point.close) !== null) ?? null;
  const endValue = end?.adjClose ?? end?.close ?? null;
  const startValue = start?.adjClose ?? start?.close ?? null;
  if (!end || !start || endValue === null || startValue === null || startValue <= 0 || end.date <= start.date) return { annualized: null, cumulative: null };
  const years = (Date.parse(end.date) - Date.parse(start.date)) / (365.2425 * 86_400_000);
  const cumulative = round((endValue / startValue - 1) * 100, 2);
  return { annualized: years >= 1 ? annualizedFromCumulative(cumulative, years) : null, cumulative };
}

function derivedPeriod(points: YahooPricePoint[], endDate: string, coversInception: boolean): JsonRecord {
  // The first point of a shrunken window (HISTORY_RANGE=Ny) is not the fund's inception.
  const inception = coversInception ? sinceInceptionReturns(points, endDate) : { annualized: null, cumulative: null };
  const yr1 = totalReturn(points, endDate, addYears(endDate, -1));
  const yr3 = annualizedReturn(points, endDate, 3);
  const yr5 = annualizedReturn(points, endDate, 5);
  const yr10 = annualizedReturn(points, endDate, 10);
  return {
    asOfDate: endDate ? displayDate(endDate) : '',
    mo1: totalReturn(points, endDate, addMonths(endDate, -1)),
    mo3: totalReturn(points, endDate, addMonths(endDate, -3)),
    ytd: totalReturn(points, endDate, `${endDate.slice(0, 4)}-01-01`),
    yr1,
    yr3,
    yr5,
    yr10,
    sinceInception: inception.annualized,
    sinceInceptionCumulative: inception.cumulative,
  };
}

export function buildYahooReturns(points: YahooPricePoint[], referenceDate = new Date(), coversInception = true): { monthEnd: JsonRecord; quarterEnd: JsonRecord; metrics: JsonRecord } {
  const ordered = [...points].sort((a, b) => a.date.localeCompare(b.date));
  const monthEnd = derivedPeriod(ordered, monthEndBefore(referenceDate), coversInception);
  const quarterEnd = derivedPeriod(ordered, quarterEndBefore(referenceDate), coversInception);
  const cagr3y = typeof monthEnd.yr3 === 'number' ? monthEnd.yr3 : null;
  const cagr5y = typeof monthEnd.yr5 === 'number' ? monthEnd.yr5 : null;
  const cagr10y = typeof monthEnd.yr10 === 'number' ? monthEnd.yr10 : null;
  return {
    monthEnd,
    quarterEnd,
    metrics: {
      ytd: monthEnd.ytd,
      tr1y: monthEnd.yr1,
      tr3y: cumulativeFromAnnualized(cagr3y, 3),
      tr5y: cumulativeFromAnnualized(cagr5y, 5),
      tr10y: cumulativeFromAnnualized(cagr10y, 10),
      cagr3y,
      cagr5y,
      cagr10y,
      siAnn: monthEnd.sinceInception,
      returnsBasis: YAHOO_RETURNS_BASIS,
      performanceAsOf: priceAtOrBefore(ordered, monthEndBefore(referenceDate))?.date ?? null,
    },
  };
}

// ---------------------------------------------------------------------------
// Environment configuration and filters
// ---------------------------------------------------------------------------

export type UpdaterConfig = {
  concurrency: number;
  requestSleepSeconds: number;
  maxFetches: number;
  maxRetries: number;
  holdingsPageSize: number;
  historyPageSize: number;
  historyRange: string;
  tickers: string[];
  category: string;
  secUa: string;
  skipArk: boolean;
  skipYahoo: boolean;
  edgarFallback: boolean;
  aumRange?: Range;
  terRange?: Range;
  dividendYieldRange?: Range;
  secYieldRange?: Range;
  performanceRanges: RangeMap;
  totalReturnRanges: RangeMap;
};

export function envValue(env: Record<string, string | undefined>, name: string, aliases: string[] = []): string {
  for (const key of [name, ...aliases]) {
    const value = env[key];
    if (value !== undefined && value.trim() !== '') return value.trim();
  }
  return '';
}

export function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseNonNegativeInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseRetries(raw: string): number {
  if (!raw) return DEFAULT_MAX_RETRIES;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) throw new Error('MAX_RETRIES: expected integer >= 1');
  return Number(raw);
}

export function parseHistoryRange(raw: string): string {
  if (!raw) return 'max';
  if (!/^(max|[1-9]\d*y)$/i.test(raw)) throw new Error('HISTORY_RANGE: use max or Ny (e.g. 5y)');
  return raw.toLowerCase();
}

export function parseNonNegativeDecimal(raw: string, fallback: number): number {
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseBoolean(raw: string, fallback = false): boolean {
  if (!raw) return fallback;
  return /^(1|true|yes|y|on)$/i.test(raw);
}

export function parseRange(raw: string, label = 'range'): Range | undefined {
  const text = cleanText(raw);
  if (!text || text === ':') return undefined;
  const parts = text.split(':');
  if (parts.length !== 2) throw new Error(`${label}: expected min:max with exactly one colon`);
  const parseBound = (value: string, lower: boolean): number => {
    const cleaned = value.replace(/[$,%\s]/g, '');
    if (!cleaned) return lower ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) throw new Error(`${label}: invalid numeric bound ${value}`);
    return parsed;
  };
  const range = { min: parseBound(parts[0], true), max: parseBound(parts[1], false), source: raw };
  if (range.min > range.max) throw new Error(`${label}: minimum exceeds maximum`);
  return range;
}

function parseAumBound(raw: string): number | undefined {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return undefined;
  const preset = AUM_PRESETS[cleaned.toLowerCase() as AumPreset];
  if (preset) return preset.min;
  const match = /^(-?\d+(?:\.\d+)?)([KMBT])?$/i.exec(cleaned);
  if (!match) throw new Error(`AUM: invalid bound ${raw}`);
  return Number(match[1]) * (match[2] ? AMOUNT_SUFFIXES[match[2].toUpperCase()] : 1);
}

export function parseAumRange(raw: string): Range | undefined {
  const text = cleanText(raw);
  if (!text || text === ':') return undefined;
  const wholePreset = AUM_PRESETS[text.toLowerCase() as AumPreset];
  if (wholePreset) return { ...wholePreset, source: raw };
  const parts = text.split(':');
  if (parts.length !== 2) throw new Error('AUM: expected min:max with exactly one colon');
  const leftPreset = AUM_PRESETS[parts[0].replace(/[$,\s]/g, '').toLowerCase() as AumPreset];
  const rightPreset = AUM_PRESETS[parts[1].replace(/[$,\s]/g, '').toLowerCase() as AumPreset];
  const min = leftPreset ? leftPreset.min : (parseAumBound(parts[0]) ?? Number.NEGATIVE_INFINITY);
  const max = rightPreset ? rightPreset.max : (parseAumBound(parts[1]) ?? Number.POSITIVE_INFINITY);
  if (min > max) throw new Error('AUM: minimum exceeds maximum');
  return { min, max, source: raw };
}

function parseReturnRanges(env: Record<string, string | undefined>, prefix: 'PERFORMANCE' | 'TOTAL_RETURN'): RangeMap {
  const result: RangeMap = {};
  for (const period of RETURN_PERIODS) {
    const value = envValue(env, `${prefix}_${period}`);
    const range = value ? parseRange(value, `${prefix}_${period}`) : undefined;
    if (range) result[period] = range;
  }
  return result;
}

export function readConfig(env: Record<string, string | undefined> = process.env): UpdaterConfig {
  const tickers = envValue(env, 'TICKERS').split(/[\s,;]+/).map((value) => tickerOrBlank(value)).filter(Boolean);
  const unknown = tickers.filter((ticker) => !ARK_FUND_BY_TICKER.has(ticker));
  if (unknown.length) throw new Error(`TICKERS contains unsupported ARK ETF(s): ${Array.from(new Set(unknown)).join(', ')}`);
  return {
    concurrency: parsePositiveInt(envValue(env, 'CONCURRENCY'), DEFAULT_CONCURRENCY),
    requestSleepSeconds: parseNonNegativeDecimal(envValue(env, 'REQUEST_SLEEP'), DEFAULT_REQUEST_SLEEP),
    maxFetches: parseNonNegativeInt(envValue(env, 'MAX_FETCHES'), 0),
    maxRetries: parseRetries(envValue(env, 'MAX_RETRIES')),
    holdingsPageSize: parsePositiveInt(envValue(env, 'HOLDINGS_PAGE_SIZE'), DEFAULT_HOLDINGS_PAGE_SIZE),
    historyPageSize: parsePositiveInt(envValue(env, 'HISTORY_PAGE_SIZE', ['HISTORICAL_PAGE_SIZE']), DEFAULT_HISTORY_PAGE_SIZE),
    historyRange: parseHistoryRange(envValue(env, 'HISTORY_RANGE')),
    tickers,
    category: cleanText(envValue(env, 'CATEGORY')),
    secUa: envValue(env, 'SEC_UA') || DEFAULT_SEC_UA,
    skipArk: parseBoolean(envValue(env, 'SKIP_ARK')),
    skipYahoo: parseBoolean(envValue(env, 'SKIP_YAHOO')),
    edgarFallback: parseBoolean(envValue(env, 'EDGAR_FALLBACK'), true),
    aumRange: parseAumRange(envValue(env, 'AUM')),
    terRange: parseRange(envValue(env, 'TER'), 'TER'),
    dividendYieldRange: parseRange(envValue(env, 'DIVIDEND_YIELD'), 'DIVIDEND_YIELD'),
    secYieldRange: parseRange(envValue(env, 'SEC_YIELD'), 'SEC_YIELD'),
    performanceRanges: parseReturnRanges(env, 'PERFORMANCE'),
    totalReturnRanges: parseReturnRanges(env, 'TOTAL_RETURN'),
  };
}

export function hasDeferredFilters(config: UpdaterConfig): boolean {
  return Boolean(config.aumRange || config.terRange || config.dividendYieldRange || config.secYieldRange ||
    Object.keys(config.performanceRanges).length || Object.keys(config.totalReturnRanges).length);
}

export function passesStaticFilters(fund: ArkFund, config: UpdaterConfig): boolean {
  if (config.tickers.length && !config.tickers.includes(fund.ticker)) return false;
  if (config.category && !fund.category.toLowerCase().includes(config.category.toLowerCase())) return false;
  return true;
}

function withinRange(value: number | null, range: Range | undefined, missingPasses = false): boolean {
  if (!range) return true;
  if (value === null || !Number.isFinite(value)) return missingPasses;
  return value >= range.min && value <= range.max;
}

export function passesMetricFilters(entry: JsonRecord, config: UpdaterConfig): boolean {
  const metrics = record(entry.metrics);
  const returns = record(entry.returns);
  const monthEnd = record(returns.monthEnd);
  if (!withinRange(numberOrNull(entry.aumValue), config.aumRange)) return false;
  if (!withinRange(numberOrNull(entry.terValue), config.terRange)) return false;
  if (!withinRange(numberOrNull(metrics.dividendYield), config.dividendYieldRange)) return false;
  if (!withinRange(numberOrNull(metrics.secYield), config.secYieldRange)) return false;
  const published: Record<ReturnPeriod, number | null> = {
    YTD: numberOrNull(monthEnd.ytd),
    '1Y': numberOrNull(metrics.tr1y) ?? numberOrNull(monthEnd.yr1),
    '3Y': numberOrNull(metrics.cagr3y) ?? numberOrNull(monthEnd.yr3),
    '5Y': numberOrNull(metrics.cagr5y) ?? numberOrNull(monthEnd.yr5),
    '10Y': numberOrNull(metrics.cagr10y) ?? numberOrNull(monthEnd.yr10),
  };
  const total: Record<ReturnPeriod, number | null> = {
    YTD: numberOrNull(monthEnd.ytd),
    '1Y': numberOrNull(metrics.tr1y),
    '3Y': numberOrNull(metrics.tr3y),
    '5Y': numberOrNull(metrics.tr5y),
    '10Y': numberOrNull(metrics.tr10y),
  };
  for (const period of RETURN_PERIODS) {
    // A bounded range excludes funds without that figure (no number cannot be inside a range).
    if (!withinRange(published[period], config.performanceRanges[period])) return false;
    if (!withinRange(total[period], config.totalReturnRanges[period])) return false;
  }
  return true;
}

export const USAGE = `ARK Invest ETF static-feed updater (zero runtime dependencies; Bun only).

Usage: bun ./scripts/update-data.ts [--help]

Environment controls:
  TICKERS              Space/comma separated ETF tickers. ANDed with other filters.
  MAX_FETCHES          0 means all selected funds; positive values resume at the saved per-scope cursor and wrap around. A TICKERS run never touches the full-feed cursor.
  REQUEST_SLEEP        Seconds between request starts within each worker, including retries (default 1.5).
  CONCURRENCY          Independent parallel fund workers, each with its own request pacing (default 2).
  MAX_RETRIES          Retry count for network/temporary HTTP errors (integer >= 1, default 2).
  HOLDINGS_PAGE_SIZE   Holdings rows per static JSON page (default 250).
  HISTORY_PAGE_SIZE    History rows per static JSON page (default 1000).
  HISTORY_RANGE        Yahoo request window and fresh history rows: max or Ny (default max). Older published rows are merged back, never pruned.
  CATEGORY             Keep a category name (case-insensitive substring).
  AUM                  Dollar min:max; K/M/B/T suffixes or nano/micro/small/mid/large presets.
  TER                  Expense-ratio percent min:max.
  DIVIDEND_YIELD       Trailing 12-month indicated dividend yield percent min:max.
  SEC_YIELD            Published 30-day SEC yield percent min:max.
  PERFORMANCE_YTD|1Y|3Y|5Y|10Y   Official annualized NAV performance range (funds without the figure are excluded).
  TOTAL_RETURN_YTD|1Y|3Y|5Y|10Y  Cumulative NAV total-return range.
  SEC_UA               Contact-bearing User-Agent for SEC EDGAR (default the line of ~/.config/daggerok/sec-ua).
  EDGAR_FALLBACK       Enable Form N-PORT-P holdings fallback (default true).
  SKIP_ARK             Do not request ark-funds.com (requires prior static data for source fallbacks).
  SKIP_YAHOO           Disable Yahoo history/distribution fallback.
  VERBOSE              Show per-request retries and fallback notices.
  USE_SYSTEM_CA        TLS trust store: auto (restart once with --use-system-ca on an untrusted-certificate error), true or false (default auto).

Defaults: scripts/update-data.config.json; explicit environment overrides the file (ARK_<KEY> wins over <KEY>).
Actions: file < advanced JSON < individual nonblank inputs. Range syntax is strict min:max with one colon;
an empty side is unbounded.

Examples:
  TICKERS="ARKK ARKY TBIT" bun ./scripts/update-data.ts
  MAX_FETCHES=3 bun ./scripts/update-data.ts
  AUM="1B:" TER=":0.75" bun ./scripts/update-data.ts
`;

// ---------------------------------------------------------------------------
// SEC EDGAR N-PORT holdings sheet (fallback only): the shared nport-reader block at the end of this file finds, reads and checks the filing
// ---------------------------------------------------------------------------

/**
 * The ARK holdings sheet of an N-PORT filing (HOLDINGS_HEADERS). Identifiers are the position's own (`nportIdentifier`),
 * tickers come from `nportTickers` (U.S. equities only), a missing number stays empty (never 0). A position without
 * `pctVal` gets its weight from the same filing: valUSD / netAssets x 100 (both reported, nothing invented); without
 * either it stays empty. Weights keep ARK's `%` cell style; a missing asset category falls back to ARK's own classes.
 */
export function nportToHoldings(filing: NportFiling, tickers: ReadonlyArray<string> = []): HoldingRow[] {
  return filing.positions.map((position, index) => {
    const ticker = tickers[index] || '';
    const weight = position.weight !== null
      ? position.weight
      : (filing.netAssets !== null && filing.netAssets > 0 && position.value !== null ? (position.value / filing.netAssets) * 100 : null);
    const weightCell = nportCell(weight);
    return {
      Name: position.name,
      Ticker: ticker,
      Identifier: nportIdentifier(position),
      Weight: weightCell ? `${weightCell}%` : '',
      'Market Value': nportCell(position.value, 2),
      'Shares Held': nportCell(position.balance),
      'Asset Category': position.assetCat || classifyArkAsset(position.name, ticker),
    };
  });
}

// ---------------------------------------------------------------------------
// Pagination and deterministic filesystem writes
// ---------------------------------------------------------------------------

export function splitPages<T>(rows: T[], pageSize: number): T[][] {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error('page size must be a positive integer');
  const pages: T[][] = [];
  for (let index = 0; index < rows.length; index += pageSize) pages.push(rows.slice(index, index + pageSize));
  return pages;
}

export function pageFileName(index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new Error('page index must be a positive integer');
  return `${String(index).padStart(3, '0')}.json`;
}

export function buildPageEnvelope<T>(ticker: string, page: number, pageSize: number, totalRows: number, headers: readonly string[], rows: T[]): JsonRecord {
  return { ticker, page, pageSize, totalRows, headers: [...headers], rows };
}

// Keys are sorted for stable diffs, except `metrics` objects: they keep contract order
// (returns, yields, then returnsBasis and performanceAsOf last).
function sortJsonKeys(value: unknown, parentKey = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => sortJsonKeys(item));
  if (value !== null && typeof value === 'object') {
    const source = value as JsonRecord;
    const keys = parentKey === 'metrics' ? Object.keys(source) : Object.keys(source).sort();
    return Object.fromEntries(keys.map((key) => [key, sortJsonKeys(source[key], key)]));
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sortJsonKeys(value), null, 2)}\n`;
}

export function semanticContentKey(value: unknown): string {
  return outputContentKey(value);
}

let atomicWriteCounter = 0;

/** Write via a sibling tmp file and rename, so a crash or timeout never leaves a half-written file. */
export async function writeFileAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  atomicWriteCounter += 1;
  const tmp = `${file}.${process.pid}.${atomicWriteCounter}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeIfChanged(file: string, content: string): Promise<'written' | 'unchanged'> {
  if (existsSync(file) && await readFile(file, 'utf8') === content) return 'unchanged';
  await writeFileAtomic(file, content);
  return 'written';
}

export async function writeJsonIfChanged(file: string, value: unknown): Promise<'written' | 'unchanged'> {
  const serialized = stableStringify(value);
  if (existsSync(file)) {
    const currentText = await readFile(file, 'utf8');
    try {
      if (semanticContentKey(JSON.parse(currentText)) === semanticContentKey(value)) return 'unchanged';
    } catch { /* Replace a malformed prior JSON file with the valid candidate. */ }
  }
  await writeFileAtomic(file, serialized);
  return 'written';
}

export async function prunePages(directory: string, count: number): Promise<void> {
  if (!existsSync(directory)) return;
  const files = await readdir(directory);
  for (const file of files) {
    const match = /^(\d+)\.json$/.exec(file);
    if (match && Number(match[1]) > count) await rm(path.join(directory, file));
  }
}

// ---------------------------------------------------------------------------
// Paced network clients (kept injectable so all request behavior is testable offline)
// ---------------------------------------------------------------------------

export type PaceClock = {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

export type RequestRuntime = PaceClock & {
  fetchImpl?: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
  onRetry?: (message: string) => void;
  onIssuerProxy?: (message: string) => void;
  /** Per-request wall-clock limit (headers + body); tests override it. */
  requestTimeoutMs?: number;
};

type RequestGate = <T>(task: () => T | Promise<T>) => Promise<T>;
type Sleep = (milliseconds: number) => Promise<void>;

/**
 * Honest User-Agent WITHOUT a URL. Verified live 2026-09-29:
 * ark-funds.com (Cloudflare WAF) answers HTTP 403 to any User-Agent that
 * contains a `https://github.com/...` link (the classic crawler signature
 * `(+https://...)`), and challenges browser UAs sent from a non-browser TLS
 * stack; a plain tool name is accepted, also for 16
 * parallel requests. Never put a URL back into this string.
 */
export const ISSUER_USER_AGENT = 'daggerok ETF feed'; // never the SEC_UA contact: that one goes to sec.gov only
const ISSUER_DIRECT_DENIAL_LIMIT = 2;
/**
 * r.jina.ai throttles keyless read requests to about 20 per minute per IP
 * (observed live as HTTP 429 "Per IP rate limit exceeded" at 1.5-second pacing).
 * Proxied issuer requests therefore never start closer than 3.2 seconds apart,
 * regardless of a shorter REQUEST_SLEEP.
 */
export const ISSUER_PROXY_MIN_INTERVAL_MS = 3200;
/**
 * Every provider request (including the r.jina.ai proxy, which renders pages
 * in a headless browser) is aborted after this long so one stalled connection
 * cannot block a paced lane for the rest of the run; the abort is retried as
 * a network error.
 */
export const REQUEST_TIMEOUT_MS = 45_000;

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Independent paced lanes. Requests are assigned to the least-recently-used
 * lane at enqueue time and continue on that exact lane after the prior task
 * settles, even when the prior task rejects.
 */
export function createPacedGate(concurrency: number, intervalMs: number, clock: PaceClock = {}): RequestGate {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('request gate concurrency must be a positive integer');
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new Error('request gate interval must be a non-negative finite number');
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? defaultSleep;
  const lanes: Array<{ lastUsed: number; nextAllowedAt: number; tail: Promise<void> }> = Array.from(
    { length: concurrency },
    () => ({ lastUsed: 0, nextAllowedAt: Number.NEGATIVE_INFINITY, tail: Promise.resolve() }),
  );
  let order = 0;
  return <T>(task: () => T | Promise<T>): Promise<T> => {
    let selected = lanes[0];
    for (const lane of lanes.slice(1)) if (lane.lastUsed < selected.lastUsed) selected = lane;
    selected.lastUsed = ++order;
    const work = selected.tail.then(async () => {
      const wait = selected.nextAllowedAt - now();
      if (wait > 0) await sleep(wait);
      const startedAt = now();
      selected.nextAllowedAt = startedAt + intervalMs;
      return task();
    });
    selected.tail = work.then(() => undefined, () => undefined);
    return work;
  };
}

/**
 * Sibling-parity pacing (Capital-Group model): CONCURRENCY independent fund
 * workers, each with its OWN request lane. Only a lane's timer reservations are
 * queued, never network operations; a worker keeps its lane across funds,
 * retries, proxy fallbacks and providers. Requests issued outside any worker
 * (catalog discovery, SEC ticker tables) use the shared discovery gate.
 */
export function createRequestGate(delayMs: number, clock: PaceClock = {}): RequestGate {
  return createPacedGate(1, Math.max(0, delayMs), clock);
}
const requestLane = new AsyncLocalStorage<RequestGate>();
export function withRequestLane<T>(delayMs: number, work: () => Promise<T>, clock: PaceClock = {}): Promise<T> {
  return requestLane.run(createRequestGate(delayMs, clock), work);
}
export function currentRequestLane(): RequestGate | undefined {
  return requestLane.getStore();
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly provider: string;
  readonly responseText: string;

  constructor(provider: string, url: string, status: number, statusText: string, responseText: string) {
    const detail = cleanText(responseText).slice(0, 180);
    super(`${provider} HTTP ${status}${statusText ? ` ${cleanText(statusText)}` : ''} for ${url}${detail ? `: ${detail}` : ''}`);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.url = url;
    this.provider = provider;
    this.responseText = responseText;
  }
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function retryDelay(response: Response | null, retryIndex: number, now: () => number): number {
  const backoff = Math.min(30_000, 500 * (2 ** retryIndex));
  const raw = response?.headers.get('retry-after')?.trim() ?? '';
  if (!raw) return backoff;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(backoff, Math.min(120_000, seconds * 1000));
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? Math.max(backoff, Math.min(120_000, timestamp - now())) : backoff;
}

export type ProviderResponse = { text: string; headers: Headers; url: string };

async function requestTextWithRetry(
  url: string,
  provider: string,
  gate: RequestGate,
  headers: HeadersInit,
  config: UpdaterConfig,
  runtime: RequestRuntime,
): Promise<ProviderResponse> {
  const fetchImpl = runtime.fetchImpl ?? fetch;
  const sleep = runtime.sleep ?? defaultSleep;
  const now = runtime.now ?? Date.now;
  const timeoutMs = runtime.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
    let response: Response;
    let responseText: string;
    try {
      // The timeout clock starts when the request actually starts, i.e. inside
      // the gate: queued requests must not expire while waiting for their slot.
      response = await gate(() => fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) }));
      responseText = await response.text();
    } catch (error) {
      const detail = cleanText(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
      if (attempt >= config.maxRetries) {
        throw new Error(`${provider} request failed for ${url} after ${attempt + 1} attempt(s): ${detail}`);
      }
      const wait = Math.min(30_000, 500 * (2 ** attempt));
      const message = `[ ${'retry'.padEnd(9)} ] ${provider} network error (${detail.slice(0, 120)}) for ${url}; retry ${attempt + 1}/${config.maxRetries} in ${wait}ms`;
      (runtime.onRetry ?? outputNote)(message);
      await sleep(wait);
      continue;
    }
    if (response.ok) return { text: responseText, headers: response.headers, url };
    const failure = new ProviderHttpError(provider, url, response.status, response.statusText, responseText);
    if (!retryableStatus(response.status) || attempt >= config.maxRetries) throw failure;
    const wait = retryDelay(response, attempt, now);
    const message = `[ ${'retry'.padEnd(9)} ] ${provider} HTTP ${response.status} for ${url}; retry ${attempt + 1}/${config.maxRetries} in ${wait}ms`;
    (runtime.onRetry ?? outputNote)(message);
    await sleep(wait);
  }
  throw new Error(`${provider} request loop ended unexpectedly for ${url}`);
}

export function jinaReaderUrl(urlValue: string): string {
  const url = new URL(urlValue);
  return `https://r.jina.ai/${url.protocol}//${url.host}${url.pathname}${url.search}`;
}

export function unwrapJinaReaderText(value: string): string {
  let text = String(value ?? '');
  const marker = /(?:^|\n)Markdown Content:\s*/i.exec(text);
  if (marker && marker.index !== undefined) text = text.slice(marker.index + marker[0].length);
  text = text.trim();
  const fenced = /^```(?:json|html|xml|text)?\s*([\s\S]*?)\s*```$/i.exec(text);
  return (fenced ? fenced[1] : text).trim();
}

export function parseProviderJson(text: string): unknown {
  const body = unwrapJinaReaderText(text);
  try { return JSON.parse(body) as unknown; }
  catch (firstError) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(body);
    if (fenced) {
      try { return JSON.parse(fenced[1]) as unknown; }
      catch { /* Report the original response body below. */ }
    }
    const detail = firstError instanceof Error ? firstError.message : String(firstError);
    throw new Error(`provider response was not valid JSON: ${detail}`);
  }
}

export type RequestClients = {
  ark: (url: string) => Promise<ProviderResponse>;
  azure: (url: string) => Promise<ProviderResponse>;
  yahoo: (url: string) => Promise<ProviderResponse>;
  sec: (url: string) => Promise<ProviderResponse>;
  isArkProxyActive: () => boolean;
};

/**
 * Provider clients. Every request is paced on the calling worker's own lane
 * (see withRequestLane); with no lane it falls back to one discovery gate.
 * Issuer traffic goes direct with a browser User-Agent; after repeated 403s it
 * switches to the read-only r.jina.ai proxy, whose keyless per-IP limit is
 * enforced by one extra process-wide gate on top of the worker lane.
 */
export function createRequestClients(config: UpdaterConfig, runtime: RequestRuntime = {}): RequestClients {
  const intervalMs = config.requestSleepSeconds * 1000;
  const paceClock: PaceClock = { now: runtime.now, sleep: runtime.sleep };
  const discoveryGate = createRequestGate(intervalMs, paceClock);
  // Last-resort proxy only: keyless r.jina.ai is limited per IP (~20/min), so
  // proxied requests share one process-wide gate on top of the worker lanes.
  const proxyLimitGate = createRequestGate(ISSUER_PROXY_MIN_INTERVAL_MS, paceClock);
  const laneGate: RequestGate = (task) => (currentRequestLane() ?? discoveryGate)(task);
  const proxyGate: RequestGate = (task) => laneGate(() => proxyLimitGate(task));
  const arkHeaders = {
    Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    'User-Agent': ISSUER_USER_AGENT,
    Referer: `${ARK_SITE}/our-etfs/`,
  };
  let consecutiveArkDenials = 0;
  let arkProxyActive = false;

  const request = (
    url: string,
    provider: string,
    gate: RequestGate,
    headers: HeadersInit,
    retryCap = Number.POSITIVE_INFINITY,
  ): Promise<ProviderResponse> => requestTextWithRetry(url, provider, gate, headers, retryCap < config.maxRetries ? { ...config, maxRetries: retryCap } : config, runtime);

  const arkProxy = async (url: string): Promise<ProviderResponse> => {
    const responseFormat = new URL(url).pathname.startsWith('/api/') ? 'text' : 'html';
    // The keyless proxy is rate limited for everybody: at most one retry, whatever MAX_RETRIES says.
    const response = await request(jinaReaderUrl(url), 'ARK proxy', proxyGate, {
      ...arkHeaders,
      'X-Respond-With': responseFormat,
    }, 1);
    return { ...response, text: unwrapJinaReaderText(response.text) };
  };

  const ark = async (url: string): Promise<ProviderResponse> => {
    // A 403 is not retried by the generic client (retryableStatus), but dropping the request on the
    // first denial loses it on a datacenter IP. Retry the request once directly (a transient WAF
    // challenge may pass), then send this very request through the proxy.
    for (let attempt = 0; ; attempt += 1) {
      if (arkProxyActive) return arkProxy(url);
      try {
        const response = await request(url, 'ARK issuer', laneGate, arkHeaders);
        consecutiveArkDenials = 0;
        return response;
      } catch (error) {
        if (!(error instanceof ProviderHttpError) || error.status !== 403) throw error;
        consecutiveArkDenials += 1;
        if (attempt < 1 && consecutiveArkDenials < ISSUER_DIRECT_DENIAL_LIMIT) continue;
        const firstSwitch = !arkProxyActive;
        arkProxyActive = true;
        if (firstSwitch) {
          const notice = `[ ${'issuer'.padEnd(9)} ] ARK direct requests returned ${consecutiveArkDenials} consecutive HTTP 403 responses; using the read-only r.jina.ai proxy for remaining issuer requests (shared limit of about 20 requests per minute).`;
          // Printed through outputNote so it never lands between fund lines; runUpdater reports the switch before the fund loop.
          (runtime.onIssuerProxy ?? outputNote)(notice);
        }
        return arkProxy(url);
      }
    }
  };

  const azure = (url: string): Promise<ProviderResponse> => request(url, 'ARK holdings', laneGate, {
    Accept: 'text/csv,application/octet-stream;q=0.9,*/*;q=0.8',
    'User-Agent': ISSUER_USER_AGENT,
  });
  const yahoo = (url: string): Promise<ProviderResponse> => request(url, 'Yahoo Finance', laneGate, {
    Accept: 'application/json,*/*;q=0.8',
    'User-Agent': 'Mozilla/5.0 (compatible; DaggerOk-ARK-ETF-Updater/1.0)',
  });
  const sec = (url: string): Promise<ProviderResponse> => request(url, 'SEC EDGAR', laneGate, {
    Accept: 'application/json,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8',
    'User-Agent': config.secUa,
  });

  return { ark, azure, yahoo, sec, isArkProxyActive: () => arkProxyActive };
}

export function arkApiUrls(pageId: string): { overview: string; history: string; monthEnd: string; quarterEnd: string } {
  const id = encodeURIComponent(cleanText(pageId));
  const history = new URL(`/api/fund/nav-historical-change/${id}`, ARK_SITE);
  history.searchParams.set('headingText', 'NAV Historical Change');
  history.searchParams.set('overviewText', 'NAV and Market Price');
  const performanceUrl = (range: 'month-end' | 'quarter-end'): string => {
    const url = new URL(`/api/fund/performance/${id}`, ARK_SITE);
    url.searchParams.set('Range', range);
    url.searchParams.set('Tab', 'tab-annualized');
    url.searchParams.set('ExcludeMarketPrice', 'False');
    url.searchParams.set('DisplayReturnCharge', 'False');
    return url.toString();
  };
  return {
    overview: new URL(`/api/fund/overview/${id}`, ARK_SITE).toString(),
    history: history.toString(),
    monthEnd: performanceUrl('month-end'),
    quarterEnd: performanceUrl('quarter-end'),
  };
}

// ---------------------------------------------------------------------------
// Previous-data retention and SEC N-PORT fallback
// ---------------------------------------------------------------------------

export type SecHoldingResult = { filing: NportFiling; candidate: NportCandidate; url: string; holdings: HoldingRow[] } | { problem: string };
/** The fund's newest own N-PORT-P filing as an ARK sheet, only when strictly newer than the published holdings (`asOf` ISO, `rows`). */
export type SecFallbackResolver = (fund: ArkFund, published: { asOf: string; rows: number }) => Promise<SecHoldingResult>;

/**
 * One run's SEC state (the resolver is created once per run): the two SEC ticker tables (each loaded once, a failed load is
 * asked again by the next fund) and the N-PORT reader cache (submissions and documents shared by the funds of one trust).
 * Identity is the series id SEC lists for the ticker under the fund's own trust CIK; with no such series the fund name.
 */
export function createSecFallbackResolver(clients: RequestClients): SecFallbackResolver {
  const state: { funds: Promise<Map<string, NportSeriesRef>> | null; names: Promise<Map<string, string>> | null; reader: Map<string, unknown> } = { funds: null, names: null, reader: new Map() };
  const fundTickers = (): Promise<Map<string, NportSeriesRef>> => {
    if (!state.funds) {
      const loading = clients.sec(SEC_FUND_TICKERS_URL).then((response) => parseSecFundTickers(parseProviderJson(response.text)));
      state.funds = loading;
      loading.catch(() => { if (state.funds === loading) state.funds = null; });
    }
    return state.funds;
  };
  const companyNames = (): Promise<Map<string, string>> => {
    if (!state.names) {
      const loading = clients.sec(SEC_COMPANY_TICKERS_URL).then((response) => parseSecCompanyNames(parseProviderJson(response.text)));
      state.names = loading;
      loading.catch(() => { if (state.names === loading) state.names = null; });
    }
    return state.names;
  };
  // Nasdaq Trader symbol directories (shared nport-reader readUsListings), once per run: a row with a foreign ISIN keeps a ticker
  // only for the company's own U.S. listing in U.S. dollars (Q33); null when either directory failed
  let usListings: Promise<Map<string, string> | null> | null = null;
  const loadUsListings = (): Promise<Map<string, string> | null> => {
    if (!usListings) usListings = readUsListings((url) => clients.sec(url).then((response) => response.text));
    return usListings;
  };

  return async (fund: ArkFund, published: { asOf: string; rows: number }): Promise<SecHoldingResult> => {
    const series = (await fundTickers()).get(fund.ticker);
    if (series && series.cik !== fund.trustCik) {
      outputNote(`[ ${'edgar'.padEnd(9)} ] ${fund.ticker} SEC ticker map CIK ${series.cik} did not match expected trust ${fund.trustCik}; matching the filing by fund name`);
    }
    const seriesId = series && series.cik === fund.trustCik ? series.seriesId : null;
    const read = await readNportHoldings(
      { ticker: fund.ticker, cik: fund.trustCik, seriesId, name: fund.name },
      published,
      (url, label) => clients.sec(url).then((response) => response.text),
      { cache: state.reader },
    );
    if ('problem' in read) return read;
    const names = await companyNames().catch((error: unknown) => {
      outputNote(`[ ${'edgar'.padEnd(9)} ] SEC company ticker map unavailable: ${error instanceof Error ? error.message : cleanText(error)}`);
      return null;
    });
    return { ...read, holdings: nportToHoldings(read.filing, nportTickers(read.filing.positions, names, await loadUsListings())) };
  };
}

type StoredSheet = { headers: string[]; rows: JsonRecord[]; asOfDate: string; source: string };
type SheetKind = 'holdings' | 'history';

function stringArray(value: unknown): string[] {
  return arrayValue(value).map((item) => cleanText(item)).filter(Boolean);
}

async function readJsonRecord(file: string): Promise<JsonRecord | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    return Object.keys(record(parsed)).length ? record(parsed) : null;
  } catch { return null; }
}

async function readStoredSheet(root: string, ticker: string, kind: SheetKind, manifestValue: unknown): Promise<StoredSheet> {
  const manifest = record(manifestValue);
  let headers = stringArray(manifest.headers);
  const rows: JsonRecord[] = [];
  const fundDirectory = path.join(root, 'funds', ticker);
  for (const rawPage of arrayValue(manifest.pages)) {
    const pageName = cleanText(rawPage).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = pageName.split('/').filter(Boolean);
    if (!parts.length || parts.includes('..')) continue;
    const relativeParts = parts[0] === kind ? parts : [kind, ...parts];
    const file = path.join(fundDirectory, ...relativeParts);
    const page = await readJsonRecord(file);
    if (!page) continue;
    const pageHeaders = stringArray(page.headers);
    if (!headers.length && pageHeaders.length) headers = pageHeaders;
    const pageRows = arrayValue(page.rows);
    for (const rawRow of pageRows) {
      if (Array.isArray(rawRow)) {
        const values = rawRow as unknown[];
        rows.push(Object.fromEntries(headers.map((header, index) => [header, cleanText(values[index])] )));
      } else {
        const row = record(rawRow);
        rows.push(Object.fromEntries(headers.map((header) => [header, cleanText(row[header])] )));
      }
    }
  }
  return {
    headers,
    rows,
    asOfDate: cleanText(manifest.asOfDate),
    source: cleanText(manifest.source),
  };
}

function readDistributionWorksheet(meta: JsonRecord): JsonRecord & { rows: string[][] } {
  const distribution = record(meta.distributions);
  return {
    frequency: cleanText(distribution.frequency) || '—',
    exDate: cleanText(distribution.exDate) || '—',
    dividend: cleanText(distribution.dividend) || '—',
    headers: stringArray(distribution.headers).length ? stringArray(distribution.headers) : ['Ex-Date', 'Amount'],
    rows: arrayValue(distribution.rows).filter(Array.isArray).map((row) => (row as unknown[]).map((cell) => cleanText(cell))),
    source: cleanText(distribution.source),
  };
}

function numberField(source: JsonRecord, key: string): number | null {
  return numberOrNull(source[key]);
}

function stringField(source: JsonRecord, key: string, fallback = ''): string {
  const value = cleanText(source[key]);
  return value || fallback;
}

function formatPrice(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? '—' : `$${value.toFixed(digits)}`;
}

function dateAgeDays(value: string, referenceDate: Date): number | null {
  const iso = toIsoDate(value);
  if (!iso) return null;
  const sourceDay = Date.parse(`${iso}T00:00:00Z`);
  const referenceDay = Date.parse(`${referenceDate.toISOString().slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(sourceDay) && Number.isFinite(referenceDay) ? Math.floor((referenceDay - sourceDay) / 86_400_000) : null;
}

function hasNumericReturn(value: unknown): boolean {
  return Object.values(record(value)).some((item) => typeof item === 'number' && Number.isFinite(item));
}

function officialReturnsPresent(month: ArkPerformance | null, quarter: ArkPerformance | null): boolean {
  if (!month && !quarter) return false;
  return Boolean(month && (hasNumericReturn(month.navAnnualized) || hasNumericReturn(month.navCumulative))) ||
    Boolean(quarter && (hasNumericReturn(quarter.navAnnualized) || hasNumericReturn(quarter.navCumulative)));
}

function buildHistoryRows(points: ArkDailyPoint[]): JsonRecord[] {
  return points.map((point) => ({
    Date: displayDate(point.date),
    NAV: point.nav === null ? '' : point.nav.toFixed(2),
    'Market Price': point.marketPrice === null ? '' : point.marketPrice.toFixed(2),
    'Premium/Discount': point.premiumDiscount === null ? '' : `${point.premiumDiscount.toFixed(4)}%`,
  }));
}

// Yahoo's adjusted close is float32 and its last digits move with the request's period2, so a value
// sitting on a cent boundary (31.544998 vs 31.545001) flips between runs. Within that noise the
// published cent is kept: a rerun with the same source data changes nothing. Close and Volume
// update as usual; a real change beyond the noise is written.
export const ADJ_CLOSE_NOISE = 1e-4;
export function keepPublishedAdjClose(points: YahooPricePoint[], published: { headers: string[]; rows: JsonRecord[] }): YahooPricePoint[] {
  if (published.headers.join('|') !== YAHOO_HISTORY_HEADERS.join('|')) return points;
  const cents = new Map<string, number>();
  for (const row of published.rows) {
    const date = toIsoDate(row.Date);
    const value = numberOrNull(row['Adj Close']);
    if (date && value !== null) cents.set(date, value);
  }
  return points.map((point) => {
    const prior = cents.get(point.date);
    const raw = point.adjCloseRaw ?? point.adjClose;
    return prior !== undefined && raw !== null && prior !== point.adjClose && Math.abs(raw - prior) <= 0.005 + ADJ_CLOSE_NOISE ? { ...point, adjClose: prior } : point;
  });
}

function buildYahooHistoryRows(points: YahooPricePoint[]): JsonRecord[] {
  return points.map((point) => ({
    Date: displayDate(point.date),
    Close: point.close === null ? '' : point.close.toFixed(2),
    'Adj Close': point.adjClose === null ? '' : point.adjClose.toFixed(2),
    Volume: point.volume === null ? '' : String(point.volume),
  }));
}

export type YieldBasis = 'official-trailing-12m' | 'official-distribution-rate' | 'official-other' | 'computed-trailing-12m' | 'indicated';
export const YIELD_BASIS_CODES: readonly YieldBasis[] = ['official-trailing-12m', 'official-distribution-rate', 'official-other', 'computed-trailing-12m', 'indicated'];

/**
 * Code for a yield-kind text written by this updater. ARK publishes no distribution yield, so every
 * non-null yield is an updater figure: an unrecognized text can only be an estimate ('indicated'), never official.
 */
export function yieldBasisFromKind(kind: string): YieldBasis | null {
  const text = kind.trim().toLowerCase();
  if (text.startsWith('not available')) return null;
  if (text.startsWith('indicated')) return 'indicated';
  if (text.includes('trailing 12-month')) return 'computed-trailing-12m';
  return 'indicated';
}

/** The code travels with the yield it describes: null exactly when the yield is null, a known code is kept. */
export function resolveYieldBasis(dividendYield: number | null, basis: unknown, kind = ''): YieldBasis | null {
  if (dividendYield === null) return null;
  const known = YIELD_BASIS_CODES.find((code) => code === basis);
  return known ?? yieldBasisFromKind(kind) ?? 'indicated';
}

function distributionData(
  chart: YahooChart | null,
  previous: JsonRecord,
  referenceDate: Date,
  price: number | null,
): { worksheet: JsonRecord; indicatedYield: number | null; yieldKind: string; yieldBasis: YieldBasis | null } {
  const previousWorksheet = readDistributionWorksheet(previous);
  if (!chart) {
    const retainedYield = numberField(record(previous.metrics), 'dividendYield');
    const retainedKind = stringField(record(previous.yields), 'dividendYieldKind', 'previously published distribution data');
    return {
      worksheet: previousWorksheet,
      indicatedYield: retainedYield,
      yieldKind: retainedKind,
      // the previous code stays with the previous yield; a legacy row without one is derived from its kind text
      yieldBasis: resolveYieldBasis(retainedYield, record(previous.metrics).dividendYieldBasis, retainedKind),
    };
  }
  if (!chart.dividends.length) {
    const worksheet = previousWorksheet.rows.length ? previousWorksheet : {
      frequency: '—', exDate: '—', dividend: '—', headers: ['Ex-Date', 'Amount'], rows: [],
      source: 'Yahoo Finance chart response contained no distribution events',
    };
    // The chart answered and shows no distributions: an honest null yield, not the previous number.
    return { worksheet, indicatedYield: null, yieldKind: 'not available from Yahoo Finance', yieldBasis: null };
  }
  const eligible = chart.dividends.filter((event) => event.date <= referenceDate.toISOString().slice(0, 10));
  const sorted = [...eligible].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) return { worksheet: previousWorksheet, indicatedYield: null, yieldKind: 'not available from Yahoo Finance', yieldBasis: null };
  const latest = sorted[sorted.length - 1];
  const frequency = inferDistributionFrequency(sorted.map((event) => event.date), referenceDate) ?? 'Unknown';
  const payments = paymentsPerYear(frequency);
  const annualized = payments !== null && price !== null && price > 0 ? round((latest.amount * payments / price) * 100, 2) : null;
  const trailing = annualized === null ? trailingDividendYield(sorted, price, referenceDate.toISOString().slice(0, 10)) : null;
  const indicatedYield = annualized ?? trailing;
  const yieldKind = annualized !== null
    ? `indicated: Yahoo Finance latest distribution x inferred ${frequency.toLowerCase()} frequency / market price`
    : trailing !== null ? 'Yahoo Finance trailing 12-month distributions / market price' : 'not available from Yahoo Finance';
  const worksheet: JsonRecord = {
    frequency,
    exDate: displayDate(latest.date),
    dividend: formatPrice(latest.amount, 4),
    headers: ['Ex-Date', 'Amount'],
    rows: sorted.slice(-12).reverse().map((event) => [displayDate(event.date), formatPrice(event.amount, 4)]),
    source: 'Yahoo Finance chart dividend events (ARK does not publish a dividend-history API endpoint)',
  };
  return { worksheet, indicatedYield, yieldKind, yieldBasis: resolveYieldBasis(indicatedYield, annualized !== null ? 'indicated' : trailing !== null ? 'computed-trailing-12m' : null, yieldKind) };
}

/** Write the pages of one sheet and return its manifest. Stale pages are pruned later, after meta.json. */
async function persistSheet(
  root: string,
  ticker: string,
  kind: SheetKind,
  headers: readonly string[],
  rows: JsonRecord[],
  pageSize: number,
  asOfDate: string,
  source: string,
): Promise<JsonRecord> {
  const directory = path.join(root, 'funds', ticker, kind);
  const pageGroups = splitPages(rows, pageSize);
  const pages: string[] = [];
  for (let index = 0; index < pageGroups.length; index += 1) {
    const pageNumber = index + 1;
    const name = pageFileName(pageNumber);
    const envelope = buildPageEnvelope(ticker, pageNumber, pageSize, rows.length, headers, pageGroups[index]);
    await writeJsonIfChanged(path.join(directory, name), envelope);
    pages.push(`${kind}/${name}`);
  }
  return { pages, pageSize, totalRows: rows.length, headers: [...headers], asOfDate: asOfDate ? displayDate(asOfDate) : '—', source };
}

/** Merge older published rows back under a (possibly shorter) fresh window; the fresh rows win. */
export function mergeHistoryRows(previous: { headers: string[]; rows: JsonRecord[] }, headers: readonly string[], fresh: JsonRecord[]): JsonRecord[] {
  if (!previous.rows.length || previous.headers.join('|') !== headers.join('|') || !fresh.length) return fresh;
  const firstFresh = fresh.map((row) => toIsoDate(row.Date)).filter(Boolean).sort()[0];
  if (!firstFresh) return fresh;
  const older = previous.rows.filter((row) => {
    const date = toIsoDate(row.Date);
    return Boolean(date) && date < firstFresh;
  });
  return older.length ? [...older, ...fresh] : fresh;
}

/**
 * A windowed Yahoo chart (HISTORY_RANGE=Ny) joined to the published data, so a window never shrinks the history, the
 * distributions worksheet (12 newest events) or the frequency read from the last 400 days. A published Yahoo history
 * (Date, Close, Adj Close, Volume) goes through the shared joinWindowedChart (older days rescaled by the overlap; a window
 * that does not join is asked once more through `refetch` from the last published day minus 10 days, then null: the caller
 * keeps the published history and distributions and still updates the fund from the issuer); a joined day keeps its
 * published Volume cell (an empty cell stays empty). An official NAV history has no prices to join, so only the published
 * distributions older than the window are kept. Days stay sorted.
 */
export async function joinYahooWindow(ticker: string, chart: YahooChart, published: { headers: string[]; rows: JsonRecord[] }, publishedDistributions: ReadonlyArray<ReadonlyArray<string>>, refetch: ((period1: number) => Promise<YahooChart>) | null = null, log: (line: string) => void = (line) => console.warn(line)): Promise<YahooChart | null> {
  if (!chart.points.length) return chart;
  let firstFresh = chart.points[0].date;
  const epochOf = (iso: string): number => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 1000;
  const isoOf = (epoch: number): string => new Date(epoch * 1000).toISOString().slice(0, 10);
  let olderPoints: YahooPricePoint[] = [];
  let olderDividends: YahooDividend[] = [];
  if (published.headers.join('|') === YAHOO_HISTORY_HEADERS.join('|')) {
    // the block's chart shape, carrying the parsed chart it came from (the retry's when that one joined)
    const windowed = (source: YahooChart) => {
      const days: WindowedChartDay[] = [];
      for (const point of source.points) {
        if (point.close !== null && point.adjClose !== null) days.push({ date: point.date, close: point.close, adjClose: point.adjClose, volume: point.volume ?? 0, adjCloseRaw: point.adjCloseRaw ?? point.adjClose });
      }
      return { days, dividends: source.dividends.map((event) => ({ epoch: epochOf(event.date), amount: event.amount })), firstTradeDate: source.firstTradeDate ? epochOf(source.firstTradeDate) : null, source };
    };
    const settled = await joinWindowedChart(ticker, windowed(chart), published.rows, publishedDistributions, refetch ? async (period1: number) => windowed(await refetch(period1)) : null, log);
    if (settled.kept) return null;
    const merged = settled.chart;
    chart = merged.source;
    firstFresh = chart.points[0].date;
    const volumes = new Map<string, string>();
    for (const row of published.rows) volumes.set(toIsoDate(row.Date), cleanText(row.Volume));
    olderPoints = merged.days.filter((day) => day.date < firstFresh).map((day) => ({
      date: day.date, close: day.close, adjClose: day.adjClose, volume: numberOrNull(volumes.get(day.date) ?? ''), adjCloseRaw: day.adjCloseRaw ?? day.adjClose,
    }));
    olderDividends = merged.dividends.filter((event) => isoOf(event.epoch) < firstFresh).map((event) => ({ date: isoOf(event.epoch), amount: event.amount }));
  } else {
    for (const cells of publishedDistributions) {
      const date = toIsoDate(cells[0]);
      const amount = numberOrNull(cells[1] ?? '');
      if (date && date < firstFresh && amount !== null && amount > 0) olderDividends.push({ date, amount });
    }
    olderDividends.sort((a, b) => a.date.localeCompare(b.date));
  }
  return { ...chart, points: olderPoints.concat(chart.points), dividends: olderDividends.concat(chart.dividends) };
}

// ---------------------------------------------------------------------------
// Source fetch and per-fund build
// ---------------------------------------------------------------------------

export type ArkFundUpdateResult = {
  entry: JsonRecord;
  status?: string;
  reason?: string;
  holdingsCount: number;
  historyCount: number;
  distributionCount: number;
  netAssets: number | null;
  dividendYield: number | null;
  secYield: number | null;
};

export type ArkFundUpdateOptions = {
  apiRoot?: string;
  referenceDate?: Date;
  secFallback?: SecFallbackResolver;
  onNote?: (message: string) => void;
  /** Always-visible warnings (stale snapshots); defaults to console.warn. */
  onWarn?: (message: string) => void;
};

type OfficialFundData = {
  pageId: string | null;
  overview: ArkOverview | null;
  history: ArkDailyPoint[];
  monthEnd: ArkPerformance | null;
  quarterEnd: ArkPerformance | null;
  urls: ReturnType<typeof arkApiUrls> | null;
  /** The NAV of the issuer page when it has no NAV history (21Shares). */
  nav?: number | null;
};

function noteSourceFailure(onNote: (message: string) => void, source: string, ticker: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : cleanText(error);
  onNote(`[ ${source.padEnd(9)} ] ${ticker} ${detail}`);
}

async function fetchOfficialFundData(
  fund: ArkFund,
  config: UpdaterConfig,
  clients: RequestClients,
  onNote: (message: string) => void,
  knownPageId: string | null = null,
): Promise<OfficialFundData> {
  const empty: OfficialFundData = { pageId: null, overview: null, history: [], monthEnd: null, quarterEnd: null, urls: null };
  if (config.skipArk) return empty;
  if (fund.issuer === '21shares') {
    try {
      const { overview, nav } = parse21SharesPage((await clients.azure(fund.fundPage)).text);
      if (overview.ticker !== fund.ticker || overview.netAssets === null || nav === null) throw new Error(`the 21Shares page has no facts of ${fund.ticker}`);
      return { ...empty, overview, nav };
    } catch (error) { noteSourceFailure(onNote, 'issuer', fund.ticker, error); return empty; }
  }
  const requestJson = async (url: string, label: string): Promise<unknown | null> => {
    try { return parseProviderJson((await clients.ark(url)).text); }
    catch (error) { noteSourceFailure(onNote, label, fund.ticker, error); return null; }
  };
  const parseOverview = (payload: unknown | null): ArkOverview | null => {
    if (payload === null) return null;
    try {
      const parsed = parseArkOverview(payload);
      if (parsed.ticker && parsed.ticker !== fund.ticker) throw new Error(`overview ticker ${parsed.ticker} did not match request`);
      return parsed;
    } catch (error) { noteSourceFailure(onNote, 'overview', fund.ticker, error); return null; }
  };
  // Page IDs are derived from the fund page at runtime, never from a static
  // map. A previously published ID is reused only when the overview endpoint
  // confirms it still answers for this ticker; otherwise the page is re-read.
  let pageId: string | null = null;
  let overview: ArkOverview | null = null;
  const reusableId = cleanText(knownPageId);
  if (reusableId) {
    const candidate = parseOverview(await requestJson(arkApiUrls(reusableId).overview, 'overview'));
    if (candidate?.ticker === fund.ticker) { pageId = reusableId; overview = candidate; }
  }
  if (!pageId) {
    try {
      const page = await clients.ark(fund.fundPage);
      pageId = extractFundPageId(page.text);
      if (!pageId) throw new Error('official fund page did not expose /api/fund/overview/<id>');
    } catch (error) {
      noteSourceFailure(onNote, 'issuer', fund.ticker, error);
      return empty;
    }
  }
  const urls = arkApiUrls(pageId);
  const [overviewPayload, historyPayload, monthPayload, quarterPayload] = await Promise.all([
    overview ? Promise.resolve(null) : requestJson(urls.overview, 'overview'),
    requestJson(urls.history, 'history'),
    requestJson(urls.monthEnd, 'performance'),
    requestJson(urls.quarterEnd, 'performance'),
  ]);
  if (!overview) overview = parseOverview(overviewPayload);
  let history: ArkDailyPoint[] = [];
  if (historyPayload !== null) {
    try { history = parseArkNavHistory(historyPayload); }
    catch (error) { noteSourceFailure(onNote, 'history', fund.ticker, error); }
  }
  const parsePerformance = (payload: unknown | null, label: string): ArkPerformance | null => {
    if (payload === null) return null;
    try {
      const parsed = parseArkPerformance(payload);
      if (parsed.ticker && parsed.ticker !== fund.ticker) throw new Error(`performance ticker ${parsed.ticker} did not match request`);
      return parsed;
    } catch (error) { noteSourceFailure(onNote, label, fund.ticker, error); return null; }
  };
  return {
    pageId,
    overview,
    history,
    monthEnd: parsePerformance(monthPayload, 'performance'),
    quarterEnd: parsePerformance(quarterPayload, 'performance'),
    urls,
  };
}

async function fetchYahooFundData(
  fund: ArkFund,
  config: UpdaterConfig,
  clients: RequestClients,
  referenceDate: Date,
  onNote: (message: string) => void,
): Promise<YahooChart | null> {
  if (config.skipYahoo) return null;
  try {
    const url = yahooChartUrl(fund.ticker, Math.floor(referenceDate.getTime() / 1000), config.historyRange);
    const response = await clients.yahoo(url);
    const chart = parseYahooChart(parseProviderJson(response.text));
    if (!chart.points.length) throw new Error('chart returned no daily price points');
    return chart;
  } catch (error) {
    noteSourceFailure(onNote, 'chart', fund.ticker, error);
    return null;
  }
}

function holdingRowsFromStored(rows: JsonRecord[], headers: readonly string[]): HoldingRow[] {
  return rows.map((row) => {
    const next: HoldingRow = {};
    for (const header of headers) next[header] = cleanText(row[header]);
    return next;
  });
}

/** Full metrics object in contract order: returns, yields, then returnsBasis and performanceAsOf last. */
export function buildFundMetrics(returnMetrics: JsonRecord, dividendYield: number | null, secYield: number | null, yieldBasis: YieldBasis | null = null): JsonRecord {
  const metrics: JsonRecord = {};
  for (const key of RETURN_METRIC_KEYS) metrics[key] = numberOrNullMetric(returnMetrics[key]);
  metrics.dividendYield = dividendYield;
  metrics.dividendYieldText = dividendYield === null ? null : formatPercent(dividendYield);
  metrics.dividendYieldBasis = resolveYieldBasis(dividendYield, yieldBasis);
  metrics.secYield = secYield;
  metrics.secYieldText = secYield === null ? null : formatPercent(secYield);
  const basis = typeof returnMetrics.returnsBasis === 'string' ? returnMetrics.returnsBasis.trim() : '';
  metrics.returnsBasis = basis && basis !== '-' ? basis : UNAVAILABLE_RETURNS_BASIS;
  metrics.performanceAsOf = validIsoDate(returnMetrics.performanceAsOf);
  return metrics;
}

function mergeNonNull(primary: JsonRecord, secondary: JsonRecord): JsonRecord {
  const result: JsonRecord = { ...secondary };
  for (const [key, value] of Object.entries(primary)) {
    if (value !== null && value !== undefined && value !== '') result[key] = value;
  }
  return result;
}

function hasFundData(
  freshHoldings: boolean,
  official: OfficialFundData,
  yahoo: YahooChart | null,
  previousMeta: JsonRecord | null,
  previousEntry: JsonRecord,
): boolean {
  const priorMetrics = mergeNonNull(record(previousMeta?.metrics), record(previousEntry.metrics));
  const priorReturns = record(previousEntry.returns).monthEnd ? record(previousEntry.returns) : record(previousMeta?.returns);
  const priorHoldings = Math.max(numberField(record(previousMeta?.holdings), 'totalRows') ?? 0, numberField(previousEntry, 'holdings') ?? 0);
  const priorHistory = Math.max(numberField(record(previousMeta?.history), 'totalRows') ?? 0, numberField(previousEntry, 'history') ?? 0);
  const priorFinancialFacts = [
    numberField(previousMeta ?? {}, 'aumValue'), numberField(previousEntry, 'aumValue'),
    numberField(previousMeta ?? {}, 'terValue'), numberField(previousEntry, 'terValue'),
    numberField(previousMeta ?? {}, 'navValue'), numberField(previousEntry, 'navValue'),
    numberField(priorMetrics, 'tr1y'), numberField(priorMetrics, 'cagr3y'), numberField(priorMetrics, 'dividendYield'),
    numberField(record(priorReturns.monthEnd), 'ytd'), numberField(record(priorReturns.monthEnd), 'yr1'),
  ].some((value) => value !== null);
  return freshHoldings || Boolean(official.overview || official.history.length || officialReturnsPresent(official.monthEnd, official.quarterEnd)) ||
    Boolean(yahoo?.points.length) || priorHoldings > 0 || priorHistory > 0 || priorFinancialFacts;
}

/** Days after inception during which a fund with no published official history may lack a NAV history at the issuer (Capital-Group CGBI and CGMI, launched 2026-11-17). */
export const NEW_FUND_HISTORY_DAYS = 60;
/**
 * A just-launched fund has no daily NAV history at the issuer yet: an empty issuer history is then not a failed source, the
 * fund is published from its holdings, overview and the Yahoo chart and picks up the official history once the issuer has it.
 * Only when no official history is published yet: an empty answer for a fund with published history stays an outage.
 */
export function tooNewForHistory(inception: unknown, today: unknown, publishedHistoryRows: number): boolean {
  const start = calendarIso(inception), end = calendarIso(today);
  if (publishedHistoryRows > 0 || !start || !end) return false;
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
  return days >= 0 && days <= NEW_FUND_HISTORY_DAYS;
}
export async function updateArkFund(
  fund: ArkFund,
  config: UpdaterConfig,
  clients: RequestClients,
  options: ArkFundUpdateOptions = {},
): Promise<ArkFundUpdateResult> {
  const apiRoot = options.apiRoot ?? API_ROOT;
  const referenceDate = options.referenceDate ?? new Date();
  const onNote = options.onNote ?? outputNote;
  const onWarn = options.onWarn ?? ((message: string) => console.warn(message));
  const fundDirectory = path.join(apiRoot, 'funds', fund.ticker);
  const previousIndex = await readJsonRecord(path.join(apiRoot, 'index.json'));
  const previousEntry = arrayValue(previousIndex?.funds).map(record).find((entry) => entry.ticker === fund.ticker) ?? {};
  const previousMeta = await readJsonRecord(path.join(fundDirectory, 'meta.json'));
  const previousSource = record(previousMeta?.source);
  const previousHoldings = await readStoredSheet(apiRoot, fund.ticker, 'holdings', previousMeta?.holdings);
  const previousHistory = await readStoredSheet(apiRoot, fund.ticker, 'history', previousMeta?.history);
  const previousCombined: JsonRecord = { ...previousEntry, ...(previousMeta ?? {}) };
  const secFallback = options.secFallback ?? createSecFallbackResolver(clients);

  const [official, fetchedYahoo, csvResult] = await Promise.all([
    fetchOfficialFundData(fund, config, clients, onNote, stringField(previousSource, 'pageId') || null),
    fetchYahooFundData(fund, config, clients, referenceDate, onNote),
    (async (): Promise<ParsedHoldings | null> => {
      if (config.skipArk || !fund.holdingsCsv) return null;
      try {
        const response = await clients.azure(fund.holdingsCsv);
        const parsed = parseArkHoldingsCsv(response.text, fund.ticker, response.headers.get('last-modified') ?? '');
        const ageDays = dateAgeDays(parsed.asOfDate, referenceDate);
        if (ageDays !== null && ageDays > MAX_HOLDINGS_CSV_AGE_DAYS) {
          // Always printed (not only with VERBOSE): HTTP 200 is not evidence of freshness
          onWarn(`[ ${'stale'.padEnd(9)} ] ${fund.ticker} holdings CSV is ${ageDays} days old (as of ${parsed.asOfDate}) and is not used; check whether the fund page links a new file name: ${fund.holdingsCsv}`);
          return null;
        }
        return parsed;
      } catch (error) { noteSourceFailure(onNote, 'holdings', fund.ticker, error); return null; }
    })(),
  ]);
  // A fresh chart never shrinks the published Yahoo history or distributions (shared windowed-chart block). This covers a
  // HISTORY_RANGE window and a truncated `max` answer (2026-10-29: Yahoo returned 2 bars for Franklin DVAL and USFI). A full
  // `max` answer starts at inception: nothing published is older, so it comes back unchanged
  // A chart that still does not join keeps the published history and the fund is updated from the issuer (joinWindowedChart, 2026-12-09)
  let yahoo = fetchedYahoo;
  let chartKept = false;
  if (yahoo) {
    const nowEpoch = Math.floor(referenceDate.getTime() / 1000);
    yahoo = await joinYahooWindow(fund.ticker, yahoo, previousHistory, readDistributionWorksheet(previousCombined).rows, async (from) => {
      const again = parseYahooChart(parseProviderJson((await clients.yahoo(windowedChartUrl(yahooChartUrl(fund.ticker, nowEpoch, config.historyRange), from))).text));
      if (!again.points.length) throw new Error('chart returned no daily price points');
      return again;
    }, onWarn);
    chartKept = !yahoo;
  }

  const failedSources: string[] = [];
  let holdingsRows: HoldingRow[] = [];
  let holdingsHeaders: readonly string[] = [];
  let holdingsAsOfDate = '';
  let holdingsSource = '';
  let edgarFiling: { accession: string; filed: string; reportDate: string; url: string } | null = null;
  let nportDoc: string | null = null;
  // ISO through calendarIso: the published sheet's display date (whichever source published it, the daily CSV or an N-PORT report)
  const previousHoldingsAsOf = toIsoDate(previousHoldings.asOfDate) || toIsoDate(stringField(record(previousMeta?.holdings), 'asOfDate'));
  if (csvResult) {
    holdingsRows = csvResult.rows;
    holdingsHeaders = csvResult.headers;
    holdingsAsOfDate = csvResult.asOfDate;
    holdingsSource = csvResult.sourceKind;
  } else if (config.edgarFallback && fund.holdingsCsv) {
    try {
      // the fund's own newest filing, used only when strictly newer than the published holdings (shared nport-reader block):
      // a current daily CSV is newer than any N-PORT report, so its published sheet is kept; a sheet left from a stale CSV is replaced
      const read = await secFallback(fund, { asOf: previousHoldingsAsOf, rows: previousHoldings.rows.length });
      if ('problem' in read) onNote(`[ ${'edgar'.padEnd(9)} ] ${read.problem}; keeping the published rows`);
      else {
        holdingsRows = read.holdings;
        holdingsHeaders = HOLDINGS_HEADERS;
        holdingsAsOfDate = read.filing.repPdDate;
        holdingsSource = `SEC EDGAR Form N-PORT-P fallback (accession ${read.candidate.accession}, report period ${read.filing.repPdDate || 'n/a'})`;
        edgarFiling = { accession: read.candidate.accession, filed: read.candidate.filed, reportDate: read.filing.repPdDate, url: read.url };
        nportDoc = read.url;
        onNote(`[ ${'edgar'.padEnd(9)} ] ${fund.ticker} using N-PORT-P ${read.candidate.accession} (${read.filing.repPdDate}, ${holdingsRows.length} positions)`);
      }
    } catch (error) { noteSourceFailure(onNote, 'edgar', fund.ticker, error); }
  }
  if (!config.skipArk && fund.holdingsCsv && !csvResult && !edgarFiling) failedSources.push('holdings CSV');
  if (!holdingsRows.length && previousHoldings.rows.length) {
    holdingsHeaders = previousHoldings.headers.length ? previousHoldings.headers : (fund.ticker === 'ARKY' ? ARKY_HOLDINGS_HEADERS : HOLDINGS_HEADERS);
    holdingsRows = holdingRowsFromStored(previousHoldings.rows, holdingsHeaders);
    holdingsAsOfDate = previousHoldingsAsOf;
    holdingsSource = stringField(record(previousMeta?.holdings), 'source', stringField(previousSource, 'holdingsSource', 'previously published holdings (retained)'));
    nportDoc = stringField(previousSource, 'nportDoc') || null;
    onNote(`[ ${'holdings'.padEnd(9)} ] ${fund.ticker} retaining ${holdingsRows.length} previously published holdings rows`);
  }
  if (!holdingsHeaders.length) holdingsHeaders = fund.ticker === 'ARKY' ? ARKY_HOLDINGS_HEADERS : HOLDINGS_HEADERS;
  if (!holdingsAsOfDate) holdingsAsOfDate = toIsoDate(record(previousMeta?.holdings).asOfDate);

  if (!config.skipArk) {
    if (fund.issuer === '21shares') { if (!official.overview) failedSources.push('issuer fund page'); }
    else if (!official.pageId) failedSources.push('issuer fund page');
    else {
      if (!official.overview) failedSources.push('overview');
      if (!official.history.length) {
        // the published sheet counts only when it is the official one: a Yahoo fallback sheet is not the issuer's history
        const publishedOfficial = previousHistory.headers.join('|') !== YAHOO_HISTORY_HEADERS.join('|') ? previousHistory.rows.length : 0;
        const launched = official.overview?.inceptionDate || toIsoDate(previousEntry.inceptionDate) || toIsoDate(record(previousMeta).inceptionDate) || null;
        if (tooNewForHistory(launched, referenceDate.toISOString().slice(0, 10), publishedOfficial)) {
          onNote(`[ ${'history'.padEnd(9)} ] ${fund.ticker}: launched ${launched}, no issuer NAV history yet - published without it`);
        } else failedSources.push('NAV history');
      }
      if (!official.monthEnd || !official.quarterEnd) failedSources.push('performance');
    }
  }
  if (!config.skipYahoo && !yahoo && !chartKept) failedSources.push('Yahoo chart');

  const yahooPoints = keepPublishedAdjClose(yahoo?.points ?? [], previousHistory);
  const yahooHistoryHeaders: readonly string[] = YAHOO_HISTORY_HEADERS;
  const previousIsOfficialHistory = previousHistory.rows.length > 0 && previousHistory.headers.join('|') !== yahooHistoryHeaders.join('|');
  let historyRows: JsonRecord[] = [];
  let historyHeaders: readonly string[] = [];
  let historyAsOfDate = '';
  let historySource = '';
  if (official.history.length) {
    const windowStart = config.historyRange === 'max' ? '' : new Date(historyWindowStartEpoch(config.historyRange, Math.floor(referenceDate.getTime() / 1000)) * 1000).toISOString().slice(0, 10);
    const windowed = windowStart ? official.history.filter((point) => point.date >= windowStart) : official.history;
    historyHeaders = HISTORY_HEADERS;
    // A shorter HISTORY_RANGE never shrinks the published series: older published rows are merged back.
    historyRows = mergeHistoryRows(previousHistory, historyHeaders, buildHistoryRows(windowed.length ? windowed : official.history));
    historyAsOfDate = official.history[official.history.length - 1].date;
    historySource = 'official ARK Invest daily NAV and market-price history API';
  } else if (previousIsOfficialHistory) {
    // Official NAV/market-price rows are never replaced by Yahoo adjusted closes under other headers.
    historyHeaders = previousHistory.headers;
    historyRows = previousHistory.rows;
    historyAsOfDate = toIsoDate(previousHistory.asOfDate) || stringField(record(previousMeta?.history), 'asOfDate');
    historySource = stringField(record(previousMeta?.history), 'source', stringField(previousSource, 'historySource', 'previously published history (retained)'));
    onNote(`[ ${'history'.padEnd(9)} ] ${fund.ticker} retaining ${historyRows.length} previously published history rows`);
  } else if (yahoo && yahooPoints.length) {
    historyHeaders = yahooHistoryHeaders;
    historyRows = mergeHistoryRows(previousHistory, historyHeaders, buildYahooHistoryRows(yahooPoints));
    historyAsOfDate = yahooPoints[yahooPoints.length - 1].date;
    historySource = 'Yahoo Finance daily adjusted-close fallback';
  } else if (previousHistory.rows.length) {
    historyHeaders = previousHistory.headers;
    historyRows = previousHistory.rows;
    historyAsOfDate = toIsoDate(previousHistory.asOfDate) || stringField(record(previousMeta?.history), 'asOfDate');
    historySource = stringField(record(previousMeta?.history), 'source', stringField(previousSource, 'historySource', 'previously published history (retained)'));
    onNote(`[ ${'history'.padEnd(9)} ] ${fund.ticker} retaining ${historyRows.length} previously published history rows`);
  }
  if (!historyHeaders.length) historyHeaders = config.skipYahoo ? HISTORY_HEADERS : YAHOO_HISTORY_HEADERS;

  if (!hasFundData(Boolean(csvResult) || Boolean(edgarFiling) || holdingsRows.length > 0, official, yahoo, previousMeta, previousEntry)) {
    return {
      entry: previousEntry,
      status: 'failed',
      reason: 'no provider returned usable data and no previously published fund data exists',
      holdingsCount: 0,
      historyCount: 0,
      distributionCount: 0,
      netAssets: null,
      dividendYield: null,
      secYield: null,
    };
  }
  // Fresh holdings (CSV or N-PORT, never the retained sheet) that look broken (no weight column, non-numeric weights,
  // a bad weight sum, half the rows gone) never replace the published ones; a fund with nothing published is not written.
  // No relax lets a sheet without one numeric weight replace a published sheet that had numeric weights (Q24).
  const holdingsProblem = csvResult || edgarFiling
    ? holdingsGuard(holdingsHeaders, holdingsRows, numberField(record(previousMeta?.holdings), 'totalRows'), HOLDINGS_GUARD_RELAX[fund.ticker] ?? HOLDINGS_GUARD_RELAX['*'] ?? [], holdingsWeightCount(previousHoldings.headers, previousHoldings.rows))
    : null;
  if (holdingsProblem) {
    return {
      entry: previousEntry,
      status: 'failed',
      reason: `holdings guard: ${holdingsProblem}; ${previousMeta ? 'previous complete publication kept' : 'no data published for this fund yet'}`,
      ...resultCountsFromEntry(previousEntry),
    };
  }
  // Fund-level consistency: a fund is either fully refreshed or kept exactly as published. A failed
  // required source with a complete previous state never yields a half-new, half-stale publication.
  if (failedSources.length && previousMeta) {
    return {
      entry: previousEntry,
      status: 'failed',
      reason: `required source(s) failed (${failedSources.join(', ')}); previous complete publication kept`,
      ...resultCountsFromEntry(previousEntry),
    };
  }

  const previousMetrics = mergeNonNull(record(previousMeta?.metrics), record(previousEntry.metrics));
  const previousReturns = record(previousEntry.returns).monthEnd || previousMeta?.returns
    ? record(previousEntry.returns).monthEnd ? record(previousEntry.returns) : record(previousMeta?.returns)
    : {};
  const overview = official.overview;
  const inceptionIso = overview?.inceptionDate || toIsoDate(previousEntry.inceptionDate) || toIsoDate(record(previousMeta).inceptionDate);
  // Yahoo's window may start after the fund's first trade (HISTORY_RANGE=Ny): then "since inception" is unknown.
  const yahooFirstPoint = yahooPoints[0]?.date ?? '';
  const yahooCoversInception = Boolean(yahooFirstPoint) && (yahoo?.firstTradeDate
    ? yahooFirstPoint <= addDays(yahoo.firstTradeDate, 10)
    : config.historyRange === 'max');
  const yahooReturns = yahooPoints.length ? buildYahooReturns(yahooPoints, referenceDate, yahooCoversInception) : { monthEnd: {}, quarterEnd: {}, metrics: {} };
  const publishedReturns = officialReturnsPresent(official.monthEnd, official.quarterEnd)
    ? buildOfficialReturns(official.monthEnd, official.quarterEnd, inceptionIso || null)
    : { monthEnd: {}, quarterEnd: {}, metrics: {} };
  const previousReturnMetrics: JsonRecord = { ...previousMetrics };
  if (!validIsoDate(previousReturnMetrics.performanceAsOf) && previousReturnMetrics.returnsBasis === OFFICIAL_RETURNS_BASIS) {
    previousReturnMetrics.performanceAsOf = toIsoDate(record(previousReturns.monthEnd).asOfDate) || null;
  }
  // One source per fund for the whole returns unit (metrics, month-end, quarter-end, basis, as-of date):
  // official ARK first, then Yahoo, then the previous publication only when both sources are unavailable.
  const officialUnit = Object.keys(publishedReturns.monthEnd).length > 0;
  const yahooUnit = !officialUnit && yahooPoints.length > 0;
  const chosenReturns: { monthEnd: JsonRecord; quarterEnd: JsonRecord } = officialUnit
    ? { monthEnd: publishedReturns.monthEnd, quarterEnd: publishedReturns.quarterEnd }
    : yahooUnit
      ? { monthEnd: yahooReturns.monthEnd, quarterEnd: yahooReturns.quarterEnd }
      : { monthEnd: record(previousReturns.monthEnd), quarterEnd: record(previousReturns.quarterEnd) };
  // The shared young-fund rule on the final returns, whichever source they come from: no 1y, 3y, 5y, 10y or since-inception
  // figure before that calendar anniversary of the inception date (official, Yahoo-derived or retained alike)
  const youngRow = (row: JsonRecord): JsonRecord => withoutYoungReturns(row, inceptionIso || null, row.asOfDate ?? null, YOUNG_ROW_HORIZONS);
  const returns: JsonRecord = { monthEnd: youngRow(chosenReturns.monthEnd), quarterEnd: youngRow(chosenReturns.quarterEnd) };
  const pricePoint = official.history.length ? official.history[official.history.length - 1] : null;
  const yahooPoint = yahooPoints.length ? yahooPoints[yahooPoints.length - 1] : null;
  const navValue = pricePoint?.nav ?? official.nav ?? numberField(previousEntry, 'navValue') ?? numberField(record(previousMeta), 'navValue');
  const closePriceValue = pricePoint?.marketPrice ?? yahoo?.regularMarketPrice ?? yahooPoint?.close ?? numberField(previousEntry, 'closePriceValue') ?? numberField(record(previousMeta), 'closePriceValue');
  const premiumDiscountValue = pricePoint?.premiumDiscount ?? numberField(previousEntry, 'premiumDiscountValue') ?? numberField(record(previousMeta), 'premiumDiscountValue');
  const distributions = distributionData(yahoo, previousCombined, referenceDate, closePriceValue);
  const aumValue = overview?.netAssets ?? numberField(previousEntry, 'aumValue') ?? numberField(record(previousMeta), 'aumValue');
  const terValue = overview?.expenseRatio ?? numberField(previousEntry, 'terValue') ?? numberField(record(previousMeta), 'terValue');
  // An honest null from a parsed overview stays null; the previous yield survives only an outage.
  const secYield = overview ? overview.secYield : numberField(previousMetrics, 'secYield');
  const resolvedMetrics = resolveReturnMetrics(
    officialUnit ? record(publishedReturns.metrics) : {},
    yahooUnit ? record(yahooReturns.metrics) : {},
    officialUnit || yahooUnit ? {} : previousReturnMetrics,
  );
  const returnMetrics = withoutYoungReturns(resolvedMetrics, inceptionIso || null, resolvedMetrics.performanceAsOf ?? null, YOUNG_METRIC_HORIZONS);
  const metrics: JsonRecord = buildFundMetrics(returnMetrics, distributions.indicatedYield, secYield, distributions.yieldBasis);
  const asOfIso = historyAsOfDate || official.history[official.history.length - 1]?.date || overview?.asOfDate || toIsoDate(previousEntry.asOfDate);
  const asOfDate = asOfIso ? displayDate(asOfIso) : stringField(previousEntry, 'asOfDate', '—');
  const ter = terValue === null ? stringField(previousEntry, 'ter', stringField(record(previousMeta), 'ter', '—')) : formatPercent(terValue);
  const aum = overview?.netAssetsText || stringField(previousEntry, 'aum', stringField(record(previousMeta), 'aum', formatMoney(aumValue)));
  const nav = navValue === null ? stringField(previousEntry, 'nav', '—') : formatPrice(navValue);
  const closePrice = closePriceValue === null ? stringField(previousEntry, 'closePrice', stringField(record(previousMeta), 'closePrice', '—')) : formatPrice(closePriceValue);
  const premiumDiscount = premiumDiscountValue === null ? stringField(previousEntry, 'premiumDiscount', stringField(record(previousMeta), 'premiumDiscount', '—')) : formatPercent(premiumDiscountValue, 4);
  const inceptionDate = inceptionIso ? displayDate(inceptionIso) : stringField(previousEntry, 'inceptionDate', stringField(record(previousMeta), 'inceptionDate', '—'));
  const exchange = overview?.exchange || stringField(previousEntry, 'exchange', stringField(record(previousMeta), 'exchange'));
  const cusip = overview?.cusip || stringField(record(previousMeta?.identifiers), 'cusip') || stringField(previousEntry, 'cusip') || null;
  const isin = overview?.isin || stringField(record(previousMeta?.identifiers), 'isin') || stringField(previousEntry, 'isin') || null;
  const category = categoryForType(overview?.fundType ?? '', fund.category);
  const distributionWorksheet = record(distributions.worksheet);
  const distributionRows = arrayValue(distributionWorksheet.rows).filter(Array.isArray);
  const manifestAsOfHoldings = holdingsAsOfDate || toIsoDate(stringField(record(previousMeta?.holdings), 'asOfDate'));
  const manifestAsOfHistory = historyAsOfDate || toIsoDate(stringField(record(previousMeta?.history), 'asOfDate'));
  const sourceProvider = [
    overview ? (fund.issuer === '21shares' ? '21Shares fund page' : 'ARK Invest official fund API') : '',
    csvResult ? 'ARK Invest Azure holdings CSV' : '',
    official.history.length ? 'ARK Invest official NAV history' : '',
    yahoo ? 'Yahoo Finance chart' : '',
    edgarFiling ? 'SEC EDGAR N-PORT-P fallback' : '',
  ].filter(Boolean).join(' + ') || stringField(previousSource, 'provider', 'previously published ARK data');
  const source: JsonRecord = {
    ...previousSource,
    provider: sourceProvider,
    trustCik: fund.trustCik,
    fundPage: fund.fundPage,
    pageId: official.pageId || stringField(previousSource, 'pageId') || null,
    catalogUrl: ARK_CATALOG_URL,
    holdingsCsv: fund.holdingsCsv || null,
    holdingsAsOfDate: holdingsAsOfDate || null,
    holdingsDateBasis: csvResult
      ? (fund.ticker === 'ARKY' ? 'Azure Last-Modified HTTP header (ARKY CSV omits a date column)' : 'official holdings CSV date column')
      : edgarFiling ? 'SEC N-PORT-P report period' : stringField(previousSource, 'holdingsDateBasis', 'previously published metadata'),
    holdingsSource: csvResult ? csvResult.sourceKind : holdingsSource || stringField(previousSource, 'holdingsSource', 'unavailable'),
    historySource: historySource || stringField(previousSource, 'historySource', 'unavailable'),
    distributionsSource: cleanText(distributionWorksheet.source) || stringField(previousSource, 'distributionsSource', 'not available'),
    overviewApi: official.urls?.overview || stringField(previousSource, 'overviewApi') || null,
    historyApi: official.urls?.history || stringField(previousSource, 'historyApi') || null,
    performanceApi: official.urls?.monthEnd || stringField(previousSource, 'performanceApi') || null,
    yahooChart: yahooChartProvenanceUrl(fund.ticker),
    edgarFiling: edgarFiling ?? record(previousSource.edgarFiling),
    nportDoc: nportDoc || stringField(previousSource, 'nportDoc') || null,
  };
  const distributionOutput: JsonRecord = {
    ...distributionWorksheet,
    source: cleanText(distributionWorksheet.source) || stringField(previousSource, 'distributionsSource', 'not available'),
  };
  const meta: JsonRecord = {
    ...(previousMeta ?? {}),
    ticker: fund.ticker,
    name: fund.name,
    category,
    fundPage: fund.fundPage,
    dataFile: `funds/${fund.ticker}/meta.json`,
    generatedAt: isoStamp(),
    asOfDate,
    inceptionDate,
    exchange,
    nav,
    navValue,
    closePrice,
    closePriceValue,
    premiumDiscount,
    premiumDiscountValue,
    ter,
    terValue,
    aum,
    aumValue,
    identifiers: { ...record(previousMeta?.identifiers), cusip, isin, indexTicker: record(previousMeta?.identifiers).indexTicker ?? null },
    distributions: distributionOutput,
    returns,
    metrics,
    yields: {
      dividendYield: distributions.indicatedYield,
      dividendYieldText: metrics.dividendYieldText,
      dividendYieldKind: distributions.yieldKind,
      dividendYieldBasis: metrics.dividendYieldBasis,
      secYield,
      secYieldText: metrics.secYieldText,
      secYieldKind: overview?.secYield === null || overview?.secYield === undefined
        ? stringField(record(previousMeta?.yields), 'secYieldKind', 'not published by the issuer for this fund')
        : 'ARK Invest official fund-page 30-day SEC yield',
    },
    source,
    holdings: {
      pages: [], pageSize: config.holdingsPageSize, totalRows: holdingsRows.length,
      headers: [...holdingsHeaders], asOfDate: manifestAsOfHoldings ? displayDate(manifestAsOfHoldings) : '—',
      source: source.holdingsSource,
    },
    history: {
      pages: [], pageSize: config.historyPageSize, totalRows: historyRows.length,
      headers: [...historyHeaders], asOfDate: manifestAsOfHistory ? displayDate(manifestAsOfHistory) : '—',
      source: source.historySource,
    },
  };
  const publishedHoldingsCount = holdingsRows.length || previousHoldings.rows.length;
  const publishedHistoryCount = historyRows.length || previousHistory.rows.length;
  const candidateEntry: JsonRecord = {
    ...previousEntry,
    ticker: fund.ticker,
    name: fund.name,
    category,
    fundPage: fund.fundPage,
    dataFile: `funds/${fund.ticker}/meta.json`,
    ter,
    terValue,
    nav,
    navValue,
    aum,
    aumValue,
    asOfDate,
    inceptionDate,
    exchange,
    closePrice,
    closePriceValue,
    premiumDiscount,
    premiumDiscountValue,
    cusip,
    isin,
    distributions: {
      frequency: stringField(distributionWorksheet, 'frequency', '—'),
      exDate: stringField(distributionWorksheet, 'exDate', '—'),
      dividend: stringField(distributionWorksheet, 'dividend', '—'),
    },
    returns,
    metrics,
    holdings: publishedHoldingsCount,
    history: publishedHistoryCount,
  };
  if (!passesMetricFilters(candidateEntry, config)) {
    return {
      entry: previousEntry,
      status: 'filtered',
      reason: 'fresh fund metrics did not satisfy the configured ranges; previous publication retained',
      holdingsCount: publishedHoldingsCount,
      historyCount: publishedHistoryCount,
      distributionCount: distributionRows.length,
      netAssets: aumValue,
      dividendYield: distributions.indicatedYield,
      secYield,
    };
  }

  const holdingsManifest = await persistSheet(apiRoot, fund.ticker, 'holdings', holdingsHeaders, holdingsRows, config.holdingsPageSize, manifestAsOfHoldings, String(source.holdingsSource));
  const historyManifest = await persistSheet(apiRoot, fund.ticker, 'history', historyHeaders, historyRows, config.historyPageSize, manifestAsOfHistory, String(source.historySource));
  meta.holdings = holdingsManifest;
  meta.history = historyManifest;
  await writeJsonIfChanged(path.join(fundDirectory, 'meta.json'), await dividendHeldMeta(path.join(fundDirectory, 'meta.json'), meta));
  // Order: pages, then meta.json, then stale-page removal (a crash never leaves meta pointing at removed pages).
  await prunePages(path.join(fundDirectory, 'holdings'), Math.ceil(holdingsRows.length / config.holdingsPageSize));
  await prunePages(path.join(fundDirectory, 'history'), Math.ceil(historyRows.length / config.historyPageSize));

  return {
    entry: candidateEntry,
    holdingsCount: publishedHoldingsCount,
    historyCount: publishedHistoryCount,
    distributionCount: distributionRows.length,
    netAssets: aumValue,
    dividendYield: distributions.indicatedYield,
    secYield,
  };
}

// ---------------------------------------------------------------------------
// Catalog, cursor, bounded worker pool, and CLI
// ---------------------------------------------------------------------------

export type RunUpdaterOptions = {
  config?: UpdaterConfig;
  env?: Record<string, string | undefined>;
  clients?: RequestClients;
  runtime?: RequestRuntime;
  apiRoot?: string;
  referenceDate?: Date;
  onNote?: (message: string) => void;
  onWarn?: (message: string) => void;
  /** Soft deadline: no new fund is started after this many milliseconds (default 25 minutes; workflow limit is 30). */
  deadlineMs?: number;
};

export const RUN_SOFT_DEADLINE_MS = 25 * 60_000;

export type RunUpdaterReport = {
  selectedTickers: string[];
  processedTickers: string[];
  filteredTickers: string[];
  failedTickers: string[];
  nextCursor: number | null;
  indexPath: string;
  newFunds: string[];
  deadlineReached: boolean;
};

function seedIndexEntry(fund: ArkFund): JsonRecord {
  return {
    ticker: fund.ticker,
    name: fund.name,
    category: fund.category,
    fundPage: fund.fundPage,
    dataFile: null,
    ter: '—', terValue: null,
    nav: '—', navValue: null,
    aum: '—', aumValue: null,
    asOfDate: '—', inceptionDate: '—', exchange: '',
    closePrice: '—', closePriceValue: null,
    premiumDiscount: '—', premiumDiscountValue: null,
    cusip: null, isin: null,
    distributions: { frequency: '—', exDate: '—', dividend: '—' },
    returns: { monthEnd: {}, quarterEnd: {} },
    metrics: {
      ytd: null, tr1y: null, tr3y: null, tr5y: null, tr10y: null,
      cagr3y: null, cagr5y: null, cagr10y: null, siAnn: null,
      dividendYield: null, dividendYieldText: null, dividendYieldBasis: null, secYield: null, secYieldText: null,
      returnsBasis: UNAVAILABLE_RETURNS_BASIS, performanceAsOf: null,
    },
    holdings: 0,
    history: 0,
  };
}

/** Insert `dividendYieldBasis` after `dividendYieldText`; a legacy row's code comes from its meta kind text. */
function withYieldBasisKey(metrics: JsonRecord, apiRoot: string, ticker: string): JsonRecord {
  const yieldValue = numberOrNull(metrics.dividendYield);
  let kind = '';
  if (yieldValue !== null && !YIELD_BASIS_CODES.some((code) => code === metrics.dividendYieldBasis)) {
    try {
      kind = stringField(record(record(JSON.parse(readFileSync(path.join(apiRoot, 'funds', ticker, 'meta.json'), 'utf8'))).yields), 'dividendYieldKind');
    } catch { /* no meta: the yield can only be an updater estimate */ }
  }
  const code = resolveYieldBasis(yieldValue, metrics.dividendYieldBasis, kind);
  const out: JsonRecord = {};
  let placed = false;
  for (const [key, value] of Object.entries(metrics)) {
    if (key === 'dividendYieldBasis') continue;
    out[key] = value;
    if (key === 'dividendYieldText') { out.dividendYieldBasis = code; placed = true; }
  }
  if (!placed) out.dividendYieldBasis = code;
  return out;
}

/** Index rows: the published rows without stale catalog-only rows (Q27), then a placeholder for every catalog fund still missing. */
function mergeCatalogEntries(previousRows: JsonRecord[], live: string[]): Map<string, JsonRecord> {
  const entries = new Map<string, JsonRecord>();
  for (const entry of withoutStalePlaceholders(previousRows, live)) {
    const ticker = tickerOrBlank(entry.ticker);
    if (ticker) entries.set(ticker, entry);
  }
  for (const fund of ARK_FUNDS) if (!entries.has(fund.ticker)) entries.set(fund.ticker, seedIndexEntry(fund));
  return entries;
}

function sumIndexCounts(entries: Iterable<JsonRecord>, key: 'holdings' | 'history'): number {
  let total = 0;
  for (const entry of Array.from(entries)) total += Math.max(0, numberOrNull(entry[key]) ?? 0);
  return total;
}

function resultCountsFromEntry(entry: JsonRecord): { holdingsCount: number; historyCount: number; distributionCount: number; netAssets: number | null; dividendYield: number | null; secYield: number | null } {
  return {
    holdingsCount: Math.max(0, numberOrNull(entry.holdings) ?? 0),
    historyCount: Math.max(0, numberOrNull(entry.history) ?? 0),
    distributionCount: arrayValue(record(entry.distributions).rows).length,
    netAssets: numberField(entry, 'aumValue'),
    dividendYield: numberField(record(entry.metrics), 'dividendYield'),
    secYield: numberField(record(entry.metrics), 'secYield'),
  };
}

type CursorScope = { cursor: number; tickers: string[] };

/** Cursor state holds one scope per candidate set, so a TICKERS/filtered run never overwrites the full-feed cursor. */
function readCursorScopes(state: JsonRecord | null): Record<string, CursorScope> {
  const scopes: Record<string, CursorScope> = {};
  const nested = record(state?.scopes);
  for (const [key, raw] of Object.entries(nested)) {
    const entry = record(raw);
    scopes[key] = { cursor: Math.max(0, Math.floor(numberOrNull(entry.cursor) ?? 0)), tickers: stringArray(entry.tickers) };
  }
  const legacyTickers = stringArray(state?.tickers);
  if (!Object.keys(nested).length && legacyTickers.length) scopes[legacyTickers.join(',')] = { cursor: Math.max(0, Math.floor(numberOrNull(state?.cursor) ?? 0)), tickers: legacyTickers };
  return scopes;
}

export async function runUpdater(options: RunUpdaterOptions = {}): Promise<RunUpdaterReport> {
  const config = options.config ?? readConfig(options.env ?? process.env);
  const apiRoot = options.apiRoot ?? API_ROOT;
  const referenceDate = options.referenceDate ?? new Date();
  const onNote = options.onNote ?? outputNote;
  const onWarn = options.onWarn ?? ((message: string) => console.warn(message));
  const now = options.runtime?.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = options.deadlineMs ?? RUN_SOFT_DEADLINE_MS;
  const clients = options.clients ?? createRequestClients(config, options.runtime);
  const previousIndex = await readJsonRecord(path.join(apiRoot, 'index.json'));
  const previousRows = arrayValue(previousIndex?.funds).map(record);
  // The fixed catalog is the live fund list (the official page only confirms it): a catalog-only row it no longer lists is dropped.
  const live = ARK_FUNDS.map((fund) => fund.ticker);
  // Q27: a TICKERS entry outside the catalog and the published funds stops the run before any request
  assertKnownTickers(config.tickers.length ? config.tickers : null, knownTickers(live, previousRows), 'the ARK catalog or published feed');
  outputPrintConfig('ARK Invest', { ...config });

  // Funds the official ETF page lists that this built-in catalog does not know. The 14-fund catalog stays hard-coded:
  // the official page only lists fund slugs (no names, CSV file names or trust data), so a new fund cannot be
  // fully described automatically - it is detected and reported, and must be added to ARK_FUNDS.
  let unlistedOnPage: string[] = [];
  let catalogSource = 'fixed 14-fund ARK ETF catalog';
  if (config.skipArk) {
    catalogSource = 'fixed 14-fund ARK ETF catalog (SKIP_ARK enabled)';
    console.log(`[ ${'catalog'.padEnd(9)} ] ${ARK_FUNDS.length} ARK Invest ETFs (${catalogSource})`);
  } else {
    try {
      let catalogPage: ProviderResponse;
      try {
        catalogPage = await clients.ark(ARK_CATALOG_URL);
      } catch (error) {
        if (!(error instanceof ProviderHttpError) || error.status !== 403 || clients.isArkProxyActive()) throw error;
        // A single repeated catalog request reaches the configured denial threshold,
        // letting the request client retry this page through Jina's raw-HTML mode.
        catalogPage = await clients.ark(ARK_CATALOG_URL);
      }
      const discovered = parseArkCatalogHtml(catalogPage.text);
      if (!discovered.length) throw new Error('official ETF page contained no supported ETF fund links');
      unlistedOnPage = detectUnlistedArkFunds(catalogPage.text);
      catalogSource = `official ETF page; ${discovered.length} supported fund paths observed; fixed 14-fund catalog retained`;
      if (discovered.length !== ARK_FUNDS.length) {
        console.warn(`[ ${'catalog'.padEnd(9)} ] official page exposed ${discovered.length}/${ARK_FUNDS.length} supported ETFs; retaining the full fixed catalog`);
      }
      console.log(`[ ${'catalog'.padEnd(9)} ] ${ARK_FUNDS.length} ARK Invest ETFs (${catalogSource})`);
    } catch (error) {
      catalogSource = 'fixed 14-fund ARK ETF catalog (official discovery unavailable)';
      console.warn(`[ ${'catalog'.padEnd(9)} ] official catalog unavailable; retaining all ${ARK_FUNDS.length} supported ETFs: ${error instanceof Error ? error.message : cleanText(error)}`);
    }
  }

  const indexEntries = mergeCatalogEntries(previousRows, live);
  const staticSelection = ARK_FUNDS.filter((fund) => passesStaticFilters(fund, config));
  outputPrintFilter(staticSelection.length, ARK_FUNDS.length, hasDeferredFilters(config));
  // The cursor counts only funds that can pass the data filters: published rows are pre-checked, never-published funds stay in.
  // A closed fund leaves the queue here, before the cursor and MAX_FETCHES budget: it is never fetched, guarded or reported.
  const candidates = withoutClosedFunds(hasDeferredFilters(config)
    ? staticSelection.filter((fund) => {
      const entry = indexEntries.get(fund.ticker);
      return !entry || !entry.dataFile || passesMetricFilters(entry, config);
    })
    : staticSelection, (fund) => fund.ticker, CLOSED_FUNDS);

  let selectedFunds = candidates;
  let nextCursor: number | null = null;
  let startCursor = 0;
  const stateFile = path.join(apiRoot, 'update-state.json');
  const scopeKey = candidates.map((fund) => fund.ticker).join(',');
  let scopes: Record<string, CursorScope> = {};
  if (config.maxFetches > 0) {
    scopes = readCursorScopes(await readJsonRecord(stateFile));
    const saved = scopes[scopeKey];
    const total = candidates.length;
    startCursor = saved && total ? saved.cursor % total : 0;
    const count = Math.min(config.maxFetches, total);
    // Wrap around the end of the candidate list so every batch is full-sized.
    selectedFunds = Array.from({ length: count }, (_, offset) => candidates[(startCursor + offset) % total]);
    nextCursor = total ? (startCursor + count) % total : 0;
    console.log(`[ ${'cursor'.padEnd(9)} ] starting at ${total ? startCursor + 1 : 0} of ${total}; processing ${selectedFunds.length}; next ${total ? nextCursor + 1 : 0}`);
  } else if (!config.tickers.length && existsSync(stateFile)) {
    // A full refresh resets the cursor; a TICKERS run never touches the cursor state.
    await rm(stateFile, { force: true });
  }

  if (clients.isArkProxyActive() && !outputVerbose()) {
    console.warn(`[ ${'issuer'.padEnd(9)} ] ARK direct requests are denied from this network; using the read-only r.jina.ai proxy for remaining issuer requests`);
  }
  const reporter = outputCreateReporter(apiRoot, selectedFunds.length);
  const secFallback = config.edgarFallback ? createSecFallbackResolver(clients) : undefined;
  const processedTickers: string[] = [];
  const filteredTickers: string[] = [];
  const failedTickers: string[] = [];
  // funds that got a fresh row this run: the swing block reads their Yahoo daily chart, the others keep their published swing keys
  const updatedTickers: string[] = [];
  let nextFundIndex = 0;
  let deadlineReached = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (now() - startedAt >= deadlineMs) {
        if (nextFundIndex < selectedFunds.length && !deadlineReached) {
          deadlineReached = true;
          console.warn(`[ ${'deadline'.padEnd(9)} ] soft deadline of ${Math.round(deadlineMs / 1000)}s reached; ${selectedFunds.length - nextFundIndex} fund(s) not started, the index is still written`);
        }
        return;
      }
      const index = nextFundIndex;
      nextFundIndex += 1;
      const fund = selectedFunds[index];
      if (!fund) return;
      const before = await reporter.before(fund.ticker);
      let result: ArkFundUpdateResult;
      try {
        result = await updateArkFund(fund, config, clients, {
          apiRoot,
          referenceDate,
          secFallback,
          onNote,
          onWarn,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : cleanText(error);
        onNote(`[ ${'product'.padEnd(9)} ] ${fund.ticker} failed: ${message}`);
        result = {
          entry: indexEntries.get(fund.ticker) ?? seedIndexEntry(fund),
          status: 'failed',
          reason: message,
          ...resultCountsFromEntry(indexEntries.get(fund.ticker) ?? seedIndexEntry(fund)),
        };
      }
      processedTickers.push(fund.ticker);
      if (result.status === 'filtered') filteredTickers.push(fund.ticker);
      else if (result.status === 'failed') failedTickers.push(fund.ticker);
      else {
        indexEntries.set(fund.ticker, result.entry);
        updatedTickers.push(fund.ticker);
      }
      await reporter.result(fund.ticker, before, result.status, result.reason, {
        ...result.entry,
        holdings: { totalRows: result.holdingsCount },
        history: { totalRows: result.historyCount },
        distributions: { rows: { length: result.distributionCount } },
        netAssets: result.netAssets,
        metrics: { dividendYield: result.dividendYield, secYield: result.secYield },
      });
    }
  };
  const laneClock: PaceClock = { now: options.runtime?.now, sleep: options.runtime?.sleep };
  const workerCount = Math.min(config.concurrency, selectedFunds.length);
  await Promise.all(Array.from({ length: workerCount }, () => withRequestLane(config.requestSleepSeconds * 1000, worker, laneClock)));
  if (config.maxFetches > 0 && deadlineReached) {
    // Only funds that were actually started count towards the cursor, in queue order.
    const total = candidates.length;
    nextCursor = total ? (startCursor + Math.min(nextFundIndex, selectedFunds.length)) % total : 0;
  }

  // dataFile mirrors the files on disk: a row without funds/<T>/meta.json points nowhere.
  for (const entry of Array.from(indexEntries.values())) {
    const ticker = cleanText(entry.ticker);
    entry.dataFile = existsSync(path.join(apiRoot, 'funds', ticker, 'meta.json')) ? `funds/${ticker}/meta.json` : null;
  }
  // Every row (fresh, kept, unselected, legacy) carries the same key set, the code next to the yield it describes.
  for (const entry of Array.from(indexEntries.values())) entry.metrics = withYieldBasisKey(record(entry.metrics), apiRoot, cleanText(entry.ticker));
  // the 52-week range of every row from its published history pages (shared range-52w block); the swing metrics from
  // the Yahoo daily closes of the funds this run updated, the others keep their published ones (shared swing block);
  // the dividend and the benchmark metrics and the price ranges of ranges.json and the candles of candles.json read the Yahoo daily chart of the swing request
  // (shared dividends, benchmark, price-ranges and candles blocks, no extra request per fund); the SPY and QQQ charts are read once per run before any fund chart
  const chartFetch = async (url: string, _ticker: string) => (await clients.yahoo(url)).text;
  const benchErrorText = (error: unknown) => error instanceof Error ? error.message : cleanText(error);
  const benchmarks = config.skipYahoo ? {} : await benchmarkLoad(chartFetch, (ticker, error) => onNote(`[ ${'bench'.padEnd(9)} ] ${ticker}: ${benchErrorText(error)}; published ${ticker} benchmark metrics kept`));
  const candleRows = candlesTap(chartFetch);
  const rangeRows = priceRangesTap(candleRows.fetchChart);
  const dividendCharts = dividendsTap(rangeRows.fetchChart);
  const benchRows = benchmarkTap(dividendCharts.fetchChart, benchmarks);
  const sortedEntries = await withBenchmark(apiRoot, await withDividends(apiRoot, await withSwing(apiRoot, await withRange52w(apiRoot, markClosedFunds(withoutRemovedFunds(Array.from(indexEntries.values()).sort((a, b) => cleanText(a.ticker).localeCompare(cleanText(b.ticker))), previousRows, { full: !config.tickers.length, removed: REMOVED_FUNDS }), CLOSED_FUNDS)), {
    fetchChart: benchRows.fetchChart,
    tickers: config.skipYahoo ? [] : updatedTickers, previous: previousRows, concurrency: config.concurrency,
    onError: (ticker, error) => onNote(`[ ${'swing'.padEnd(9)} ] ${ticker}: ${error instanceof Error ? error.message : cleanText(error)}; published swing metrics kept`),
  }), {
    charts: dividendCharts.seen, previous: previousRows,
    onError: (ticker, error) => onNote(`[ ${'dividend'.padEnd(9)} ] ${ticker}: ${error instanceof Error ? error.message : cleanText(error)}; published dividend metrics kept`),
  }), {
    rows: config.skipYahoo ? {} : benchRows.seen, previous: previousRows,
    onError: (ticker, error) => onNote(`[ ${'bench'.padEnd(9)} ] ${ticker}: ${benchErrorText(error)}; published benchmark metrics kept`),
  });
  const indexDocument: JsonRecord = {
    ...(previousIndex ?? {}),
    brand: 'ARK Invest',
    generatedAt: isoStamp(),
    catalog: { url: ARK_CATALOG_URL, source: catalogSource, tickers: ARK_FUNDS.map((fund) => fund.ticker) },
    counts: {
      funds: sortedEntries.length,
      holdings: sumIndexCounts(sortedEntries, 'holdings'),
      history: sumIndexCounts(sortedEntries, 'history'),
    },
    funds: sortedEntries,
  };
  const indexPath = path.join(apiRoot, 'index.json');
  await writeJsonIfChanged(indexPath, indexDocument);
  await writePriceRanges(apiRoot, sortedEntries, { rows: config.skipYahoo ? {} : rangeRows.seen, onError: (ticker, error) => onNote(`[ ${'ranges'.padEnd(9)} ] ${ticker}: ${benchErrorText(error)}; published price ranges kept`) });
  await writeCandles(apiRoot, sortedEntries, { rows: config.skipYahoo ? {} : candleRows.seen, onError: (ticker, error) => onNote(`[ ${'candles'.padEnd(9)} ] ${ticker}: ${benchErrorText(error)}; published candles kept`) });
  await deleteRemovedFunds(apiRoot, sortedEntries, REMOVED_FUNDS); // removed-funds block
  // Q28: a fund is announced on its first successful publish (a catalog-only row is not published), new catalog-only rows as
  await reportStaleNav(sortedEntries); // stale-nav block: a brand whose newest NAV date stands still is a warning in the run
  // pending; a fund the official page lists that ARK_FUNDS lacks is named too, it has to be added to the catalog by hand
  const report = newFundsReport(previousRows, sortedEntries);
  const newFundLines = newFundsLines(report);
  if (unlistedOnPage.length) newFundLines.push(`NEW FUNDS (not in the ARK catalog): ${unlistedOnPage.join(', ')} listed on ${ARK_CATALOG_URL} but missing from ARK_FUNDS: add them to the catalog`);
  for (const line of newFundLines) console.log(line);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (newFundLines.length && summaryFile) await appendFile(summaryFile, `### NEW FUNDS\n\n${newFundLines.join('\n')}\n`, 'utf8').catch(() => undefined);
  const newFunds = Array.from(new Set(report.published.concat(report.pending, unlistedOnPage))).sort();
  if (config.maxFetches > 0) {
    scopes[scopeKey] = { cursor: nextCursor ?? 0, tickers: candidates.map((fund) => fund.ticker) };
    await writeJsonIfChanged(stateFile, { scopes, generatedAt: isoStamp() });
  }
  console.log(reporter.summary(startedAt));
  const counts = indexDocument.counts as { funds: number; holdings: number; history: number };
  console.log(outputCounts(counts.funds, counts.holdings, counts.history));

  return {
    selectedTickers: selectedFunds.map((fund) => fund.ticker),
    processedTickers,
    filteredTickers,
    failedTickers,
    nextCursor,
    indexPath,
    newFunds,
    deadlineReached,
  };
}

// File defaults and explicit overrides, same mechanism as the sibling
// daggerok/aberdeen and daggerok/Capital-Group updaters: allowlisted scalar
// controls only, so GitHub Actions can resolve them without interpolating user
// input into bash. Precedence: config file < advanced JSON < nonblank inputs <
// environment (`ARK_<KEY>` alias wins over `<KEY>`).
export const CONTROL_NAMES = [
  'MAX_FETCHES', 'REQUEST_SLEEP', 'CONCURRENCY', 'AUM', 'TER', 'DIVIDEND_YIELD', 'SEC_YIELD', 'TICKERS',
  'CATEGORY', 'HOLDINGS_PAGE_SIZE', 'HISTORY_PAGE_SIZE', 'MAX_RETRIES', 'HISTORY_RANGE', 'SEC_UA',
  'SKIP_YAHOO', 'SKIP_ARK', 'EDGAR_FALLBACK', 'VERBOSE', 'USE_SYSTEM_CA',
  ...['PERFORMANCE', 'TOTAL_RETURN'].flatMap((prefix) => ['YTD', '1Y', '3Y', '5Y', '10Y'].map((period) => `${prefix}_${period}`)),
] as const;
export type ControlName = (typeof CONTROL_NAMES)[number];
export const CONFIG_FILE_URL = new URL('./update-data.config.json', pathToFileURL(__filename).href);

export function resolveControls(
  file: unknown = {},
  advanced: unknown = {},
  inputs: unknown = {},
  env: Record<string, string | undefined> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  const known = new Set<string>(CONTROL_NAMES);
  const apply = (value: unknown, skipEmpty = false): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Configuration must be a JSON object');
    for (const [key, raw] of Object.entries(value)) {
      if (!known.has(key)) throw new Error(`Unknown updater control: ${key}`);
      if (skipEmpty && (raw === '' || raw === undefined || raw === null)) continue;
      if (!['string', 'number', 'boolean'].includes(typeof raw)) throw new Error(`${key}: expected string, number or boolean`);
      const text = String(raw);
      if (/[\r\n\0]/.test(text)) throw new Error(`${key}: multiline/control characters are not allowed`);
      result[key] = text;
    }
  };
  apply(file);
  apply(advanced);
  apply(inputs, true);
  for (const key of CONTROL_NAMES) {
    const aliases = key === 'HISTORY_PAGE_SIZE' ? ['HISTORICAL_PAGE_SIZE'] : [];
    // ARK_<KEY> wins over <KEY>; the legacy HISTORICAL_PAGE_SIZE spelling stays a working alias.
    const value = env[`ARK_${key}`] ?? aliases.map((alias) => env[`ARK_${alias}`]).find((v) => v !== undefined) ?? env[key] ?? aliases.map((alias) => env[alias]).find((v) => v !== undefined);
    if (value !== undefined) apply({ [key]: value });
  }
  for (const key of ['MAX_FETCHES', 'CONCURRENCY', 'HOLDINGS_PAGE_SIZE', 'HISTORY_PAGE_SIZE', 'MAX_RETRIES']) {
    const v = result[key];
    if (v === undefined || v === '') continue;
    const min = key === 'MAX_FETCHES' ? 0 : 1;
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < min) throw new Error(`${key}: expected integer >= ${min}`);
  }
  if (result.REQUEST_SLEEP && (!Number.isFinite(Number(result.REQUEST_SLEEP)) || Number(result.REQUEST_SLEEP) < 0)) throw new Error('REQUEST_SLEEP: expected nonnegative seconds');
  for (const key of ['SKIP_YAHOO', 'SKIP_ARK', 'EDGAR_FALLBACK', 'VERBOSE']) {
    if (result[key] && !/^(0|1|true|false|yes|no|y|n|on|off)$/i.test(result[key])) throw new Error(`${key}: expected boolean`);
  }
  if (result.USE_SYSTEM_CA) {
    const mode = result.USE_SYSTEM_CA.toLowerCase();
    if (!['auto', 'true', 'false'].includes(mode)) throw new Error('USE_SYSTEM_CA: expected auto, true or false');
    result.USE_SYSTEM_CA = mode;
  }
  readConfig(result); // validate every min:max filter before any request or write
  return result;
}

export async function runtimeControls(env: Record<string, string | undefined> = process.env): Promise<Record<string, string>> {
  let file: unknown = {};
  try { file = JSON.parse(await readFile(CONFIG_FILE_URL, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return resolveControls(file, {}, {}, env);
}

export async function main(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env, options: RunUpdaterOptions = {}): Promise<RunUpdaterReport | void> {
  if (argv.some((arg) => arg === '--help' || arg === '-h')) {
    console.log(USAGE);
    return;
  }
  if (argv.length) throw new Error(`unsupported argument(s): ${argv.join(' ')}. Use --help for usage.`);
  const controls = await runtimeControls(env);
  if (controls.VERBOSE !== undefined && env === process.env) process.env.VERBOSE = controls.VERBOSE;
  installSystemCa(controls.USE_SYSTEM_CA ?? 'auto');
  globalThis.fetch = guardSecContact(globalThis.fetch); // etf-std sec-contact block: no SEC request without the SEC_UA contact
  const report = await runUpdater({ ...options, config: readConfig(controls) });
  // Every selected fund failed: the run produced nothing, so the CI step must not look green.
  if (report.processedTickers.length > 0 && report.failedTickers.length === report.processedTickers.length) process.exitCode = 1;
  return report;
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : cleanText(error);
    console.error(`[ ${'error'.padEnd(9)} ] ${cleanText(detail)}`);
    process.exitCode = 1;
  });
}

// <holdings-guard> shared block of .claude/tools/etfs/etf-std/holdings-guard.block.ts, applied by apply-holdings-guard.ts: never edit it in one repo
/**
 * Sanity check of a fund's new holdings before they replace the published ones. Returns why they must be rejected
 * (the caller then keeps the fund's previous state and reports it as failed), or null when they may be written.
 * An empty sheet passes only when nothing was published before. Otherwise a Name and a weight column (Weight,
 * Weight (%) or Market Weight) are required, >= 80% of the rows carry a numeric weight, the weights add up to
 * 50..150 and the sheet keeps >= 50% of the previously published rows. `relax` switches off the checks a fund
 * legitimately fails: 'numeric' and 'sum' (geared, inverse, futures, look-through, top-N lists) and 'count'. No relax lets
 * a sheet without a single numeric weight replace a published sheet that had numeric weights (`previousWeights`: how many
 * rows of the published sheet carry a numeric weight, see holdingsWeightCount, which counts them only when they are at least
 * half of its rows; open-items etfs Q24, review B6).
 * Rows are arrays in header order or objects keyed by the header text. A fund in the brand's CLOSED_FUNDS never reaches the guard.
 */
export function holdingsGuard(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>, previousRows: number | null | undefined, relax: ReadonlyArray<string> = [], previousWeights: number | null = null): string | null {
  const previous = Number(previousRows) > 0 ? Number(previousRows) : 0;
  if (!rows.length) return previous ? `no holdings rows (${previous} published)` : null;
  const names = headers.map((header) => String(header).trim().toLowerCase());
  const nameAt = names.indexOf('name');
  let weightAt = names.indexOf('weight');
  if (weightAt < 0) weightAt = names.indexOf('weight (%)');
  if (weightAt < 0) weightAt = names.indexOf('market weight');
  if (nameAt < 0 || weightAt < 0) return `no ${nameAt < 0 ? 'Name' : 'weight'} column (headers: ${headers.join(', ') || 'none'})`;
  const weights = holdingsGuardWeights(headers, rows, weightAt);
  const numeric = weights.count;
  const sum = weights.sum;
  if (numeric === 0 && Number(previousWeights) > 0) return `no row has a numeric weight, the published sheet had ${Number(previousWeights)}`;
  if (relax.indexOf('numeric') < 0 && numeric < rows.length * 0.8) return `only ${numeric} of ${rows.length} rows have a numeric weight`;
  if (relax.indexOf('sum') < 0 && (sum < 50 || sum > 150)) return `weights add up to ${sum.toFixed(2)}, outside 50..150`;
  if (relax.indexOf('count') < 0 && previous && rows.length < previous * 0.5) return `${rows.length} rows, less than half of the ${previous} published`;
  return null;
}

/**
 * How many rows carry a numeric weight (Weight, Weight (%) or Market Weight column): pass it for the published sheet as
 * holdingsGuard's previousWeights. 0 without such a column and when fewer than half of the rows carry one: a stray weight in a
 * sheet that has none by design (ProShares IQMM, a money market fund: 1 of 13 rows, failed every run from 2026-10-28; review
 * B6) is no weighted sheet the next one must match.
 */
export function holdingsWeightCount(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>): number {
  const names = headers.map((header) => String(header).trim().toLowerCase());
  let weightAt = names.indexOf('weight');
  if (weightAt < 0) weightAt = names.indexOf('weight (%)');
  if (weightAt < 0) weightAt = names.indexOf('market weight');
  const count = weightAt < 0 ? 0 : holdingsGuardWeights(headers, rows, weightAt).count;
  return count * 2 >= rows.length ? count : 0;
}

/** Count and sum of the numeric weights in column weightAt; rows are arrays in header order or objects keyed by the header text. */
function holdingsGuardWeights(headers: ReadonlyArray<string>, rows: ReadonlyArray<unknown>, weightAt: number): { count: number; sum: number } {
  let count = 0;
  let sum = 0;
  for (let i = 0; i < rows.length; i++) {
    const row: any = rows[i];
    const weight = holdingsGuardNumber(Array.isArray(row) ? row[weightAt] : row && typeof row === 'object' ? row[headers[weightAt]] : undefined);
    if (weight !== null) {
      count++;
      sum += weight;
    }
  }
  return { count, sum };
}

/** A weight cell as a number: %, $, commas and spaces are ignored, (x) is negative; null when it is no plain number (a zero-width character inside counts as broken). */
function holdingsGuardNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = String(value === null || value === undefined ? '' : value).replace(/[ \t ,%$]/g, '').replace(/−/g, '-');
  const negative = /^\(.*\)$/.test(text);
  if (negative) text = text.slice(1, -1);
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) return null;
  return negative ? -Number(text) : Number(text);
}

/** A fund its issuer closed (liquidated, delisted or merged away), confirmed from an official source: an SEC filing or the issuer's notice. */
export type ClosedFund = { ticker: string; closed: string; source: string };

/**
 * The brand's CLOSED_FUNDS entry for a ticker, or null. A closed fund is never fetched, never guarded and never reported failed: it keeps
 * its last published data and its index row carries `status: 'closed'`, `closedDate` and `closedSource`. A malformed entry throws, so a
 * typo (no ISO date, no https source) never ships.
 */
export function closedFund(list: ReadonlyArray<ClosedFund>, ticker: unknown): ClosedFund | null {
  const wanted = String(ticker === null || ticker === undefined ? '' : ticker).trim().toUpperCase();
  let found: ClosedFund | null = null;
  for (let i = 0; i < list.length; i++) {
    const fund = list[i];
    if (!/^[A-Z0-9][A-Z0-9.-]{0,9}$/.test(fund.ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(fund.closed) || !/^https:\/\/\S+$/.test(fund.source)) throw new Error(`CLOSED_FUNDS: ${fund.ticker} needs an upper-case ticker, an ISO closing date and an https source`);
    if (fund.ticker === wanted) found = fund;
  }
  return found;
}

/** The index rows with every closed fund marked (`status: 'closed'`, `closedDate`, `closedSource`); other rows are returned as they are. */
export function markClosedFunds<T extends object>(rows: ReadonlyArray<T>, list: ReadonlyArray<ClosedFund>): T[] {
  return rows.map((row) => {
    const fund = closedFund(list, (row as { ticker?: unknown }).ticker);
    return fund ? ({ ...row, status: 'closed', closedDate: fund.closed, closedSource: fund.source } as T) : row;
  });
}

/** A run's queue without the closed funds, which are named once in the log: they are neither fetched nor counted as failed. */
export function withoutClosedFunds<T>(queue: ReadonlyArray<T>, tickerOf: (item: T) => string, list: ReadonlyArray<ClosedFund>): T[] {
  const closed: string[] = [];
  const open: T[] = [];
  for (let i = 0; i < queue.length; i++) {
    if (closedFund(list, tickerOf(queue[i]))) closed.push(tickerOf(queue[i]));
    else open.push(queue[i]);
  }
  if (closed.length) console.log(`[ closed    ] ${closed.join(', ')}: closed by the issuer, published data kept`);
  return open;
}
// </holdings-guard>

// <nport-reader> shared block of .claude/tools/etfs/etf-std/nport-reader.block.ts, applied by apply-block.ts: never edit it in one repo
/**
 * SEC EDGAR Form N-PORT-P holdings reader (open-items etfs ETF-H2), one copy for every brand. Pure functions plus one reader
 * that takes the brand's own `getText(url, label)` (its SEC User-Agent, timeout, retries and pacing). Rules it enforces:
 * - identifiers come from the position itself: `<cusip>` text (or a `value` attribute), `<isin value>`, `<ticker value>`,
 *   `<other value>`; a derivative's reference instrument (inside `<derivativeInfo>`) never lends its identifiers to the position
 * - CUSIP `000000000` and `N/A` are missing; a missing weight or value is null (an empty cell), never 0
 * - a ticker only for a common-stock row (assetCat EC, not a CVR, right, warrant or escrow line) traded in USD with a U.S.
 *   ISIN or none, or with a foreign ISIN when the Nasdaq Trader directories list that ticker for the same company (a U.S.
 *   listing such as Linde, NXP, IMAX); renamed issuers through `nportRenamedIssuers`; an abbreviated or reordered name the
 *   exact key misses through a looser key that must name one company (`nportLooseKey`, Q35: `Lowe's Cos` = `LOWES COMPANIES`,
 *   `SCHWAB CHARLES CORP`); never one ticker on two different securities (`nportTickers`)
 * - identity: the filing must name the fund's own series id, or, with no series id known, the fund's name (`nportIdentity`)
 * - freshness: the report period must be strictly newer than the published holdings (`nportIsFresh`)
 * - filings come newest report period first from the registrant's own archive folder, never from the filer agent's CIK
 *   (the accession number prefix)
 */
export type NportPosition = {
  name: string;
  title: string;
  lei: string;
  cusip: string;
  isin: string;
  ticker: string;
  other: string;
  otherDesc: string;
  balance: number | null;
  units: string;
  currency: string;
  /** valUSD, null when the filing has none */
  value: number | null;
  /** pctVal: percent of net assets (0.5 = 0.5%), null when the filing has none */
  weight: number | null;
  payoff: string;
  assetCat: string;
  issuerCat: string;
  country: string;
  /** derivCat of the position's derivativeInfo (FUT, FWD, SWP, OPT, ...), empty for a security */
  derivative: string;
  /** debtSec annualizedRt and maturityDt (ISO), null and '' for a non-debt row */
  coupon: number | null;
  maturity: string;
};

export type NportFiling = {
  seriesId: string;
  seriesName: string;
  regName: string;
  regCik: string;
  /** report period end (genInfo repPdDate) as ISO, '' when missing */
  repPdDate: string;
  netAssets: number | null;
  totalAssets: number | null;
  positions: NportPosition[];
};

export type NportCandidate = { accession: string; filed: string; period: string; cik: string };
export type NportSeriesRef = { cik: string; seriesId: string; classId: string };

/** XML text: entities decoded, tags dropped, whitespace collapsed. */
function nportText(raw: string): string {
  return String(raw)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m: string, dec: string) => String.fromCharCode(Number(dec)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/[\s ]+/g, ' ')
    .trim();
}

/** Text of the first `<tag>` (any namespace prefix) in `xml`, '' when absent. */
function nportTag(xml: string, tag: string): string {
  const match = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${tag}>`, 'i').exec(xml);
  return match ? nportText(match[1]) : '';
}

/** The `attribute` of the first `<tag ...>` (any namespace prefix) in `xml`, '' when absent. */
function nportAttr(xml: string, tag: string, attribute: string): string {
  const match = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${tag}\\s[^>]*?\\b${attribute}\\s*=\\s*"([^"]*)"`, 'i').exec(xml);
  return match ? nportText(match[1]) : '';
}

/** A plain decimal or exponent number, null for an empty, N/A or broken cell. */
function nportNumber(raw: string): number | null {
  const text = String(raw).replace(/[\s,]/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** An identifier code, '' for N/A, NONE and all zeros (CUSIP 000000000 means "no CUSIP"). */
function nportCode(raw: string): string {
  const text = String(raw).trim().toUpperCase();
  return !text || /^(N\/?A|NONE|-+|0+)$/.test(text) ? '' : text;
}

/** ISO date of an N-PORT date (YYYY-MM-DD, possibly with a time), '' otherwise. */
function nportIso(raw: unknown): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw === null || raw === undefined ? '' : raw).trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

/** One N-PORT-P primary_doc.xml (or the full submission .txt that embeds it) as series facts and positions. */
export function parseNportFiling(xml: string): NportFiling {
  const text = String(xml === null || xml === undefined ? '' : xml);
  const genInfo = /<(?:[A-Za-z0-9_.-]+:)?genInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?genInfo>/i.exec(text);
  const fundInfo = /<(?:[A-Za-z0-9_.-]+:)?fundInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?fundInfo>/i.exec(text);
  const gen = genInfo ? genInfo[1] : '';
  const fund = fundInfo ? fundInfo[1].replace(/<(?:[A-Za-z0-9_.-]+:)?returnInfo\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?returnInfo>/gi, ' ') : '';
  const positions: NportPosition[] = [];
  const blocks = /<(?:[A-Za-z0-9_.-]+:)?invstOrSec\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?invstOrSec>/gi;
  let block: RegExpExecArray | null;
  while ((block = blocks.exec(text)) !== null) {
    const raw = block[1];
    const derivativeInfo = /<(?:[A-Za-z0-9_.-]+:)?derivativeInfo\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?derivativeInfo>/i.exec(raw);
    // The reference instrument of a derivative (SPY for a SPY option, a bond for a CDS) is another security: drop it first.
    const own = raw.replace(/<(?:[A-Za-z0-9_.-]+:)?derivativeInfo\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?derivativeInfo>/gi, ' ');
    const identifiers = /<(?:[A-Za-z0-9_.-]+:)?identifiers\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?identifiers>/i.exec(own);
    const ids = identifiers ? identifiers[1] : '';
    const debt = /<(?:[A-Za-z0-9_.-]+:)?debtSec\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?debtSec>/i.exec(own);
    const name = nportTag(own, 'name');
    positions.push({
      name: name && !/^N\/?A$/i.test(name) ? name : nportTag(own, 'title'),
      title: nportTag(own, 'title'),
      lei: nportCode(nportTag(own, 'lei')),
      cusip: nportCode(nportTag(own, 'cusip') || nportAttr(ids, 'cusip', 'value')),
      isin: nportCode(nportAttr(ids, 'isin', 'value')),
      ticker: nportCode(nportAttr(ids, 'ticker', 'value')),
      other: nportCode(nportAttr(ids, 'other', 'value')),
      otherDesc: nportAttr(ids, 'other', 'otherDesc'),
      balance: nportNumber(nportTag(own, 'balance')),
      units: nportTag(own, 'units'),
      currency: (nportTag(own, 'curCd') || nportAttr(own, 'currencyConditional', 'curCd')).toUpperCase(),
      value: nportNumber(nportTag(own, 'valUSD')),
      weight: nportNumber(nportTag(own, 'pctVal')),
      payoff: nportTag(own, 'payoffProfile'),
      assetCat: (nportTag(own, 'assetCat') || nportAttr(own, 'assetConditional', 'assetCat')).toUpperCase(),
      issuerCat: (nportTag(own, 'issuerCat') || nportAttr(own, 'issuerConditional', 'issuerCat')).toUpperCase(),
      country: nportTag(own, 'invCountry').toUpperCase(),
      derivative: derivativeInfo ? (/\bderivCat\s*=\s*"([^"]*)"/i.exec(derivativeInfo[1]) || ['', 'OTHER'])[1].toUpperCase() : '',
      coupon: debt ? nportNumber(nportTag(debt[1], 'annualizedRt')) : null,
      maturity: debt ? nportIso(nportTag(debt[1], 'maturityDt')) : '',
    });
  }
  return {
    seriesId: nportTag(gen, 'seriesId').toUpperCase(),
    seriesName: nportTag(gen, 'seriesName'),
    regName: nportTag(gen, 'regName'),
    regCik: nportTag(gen, 'regCik').replace(/\D/g, ''),
    repPdDate: nportIso(nportTag(gen, 'repPdDate')),
    netAssets: nportNumber(nportTag(fund, 'netAssets')),
    totalAssets: nportNumber(nportTag(fund, 'totAssets')),
    positions,
  };
}

/**
 * A number as sheet text: '' for null, no exponent, at most `digits` decimals (trailing zeros dropped), and no binary float
 * artifact: `115797518.01` stays `115797518.01`, not the `115797518.01000001` of `toFixed(8)`.
 */
export function nportCell(value: number | null, digits = 8): string {
  if (value === null || !Number.isFinite(value)) return '';
  const fixed = value.toFixed(digits);
  // the shortest text of the rounded number; toFixed only where that text would be an exponent (very small or large numbers)
  const shortest = String(Number(fixed));
  if (!/e/i.test(shortest)) return shortest;
  return fixed.indexOf('.') < 0 ? fixed : fixed.replace(/0+$/, '').replace(/\.$/, '');
}

/** The position's own identifier for a sheet: CUSIP, else ISIN, else the "other" code (a Bloomberg or internal id), else ''. */
export function nportIdentifier(position: NportPosition): string {
  return position.cusip || position.isin || position.other;
}

/**
 * A company name as a lookup key: upper case, punctuation and legal suffixes dropped, `CLASS A` -> `CL A`. Initials are one
 * word whether written with dots, spaces or a slash (`N.V.` = `N V` = `NV`, `C.H. ROBINSON` = `C H ROBINSON`, `A/S` = `A S`,
 * `S.A.B. de C.V.` = `SAB DE CV`), `PUBLIC LIMITED COMPANY` is `plc`, and a leading `US` stays (`U.S. BANCORP` is not
 * `BANCORP, INC.`), so both spellings of one issuer give one key.
 */
export function nportNameKey(value: unknown): string {
  // EDGAR adds a state or qualifier suffix to company titles ("COSTCO WHOLESALE CORP /NEW", "BANK OF AMERICA CORP /DE/",
  // "US BANCORP \DE\", "ACUITY INC. (DE)"): drop a trailing one
  const raw = String(value === null || value === undefined ? '' : value).replace(/(?:\s*(?:[\/\\]\s*[A-Za-z]{2,3}\s*[\/\\]?|\(\s*[A-Za-z]{2,3}\s*\)))+\s*$/, '');
  let text = nportText(raw).toUpperCase().replace(/['’]/g, '').replace(/&/g, ' AND ').replace(/[^A-Z0-9]+/g, ' ').trim();
  text = text.replace(/\bCLASS\s+([A-Z])\b/g, 'CL $1').replace(/\bCL\s+([A-Z])\b/g, 'CL $1');
  // a run of single letters is one word, never the class letter after CL
  const words: string[] = [];
  let joining = false;
  text.split(' ').forEach((word) => {
    const letter = /^[A-Z]$/.test(word);
    if (letter && joining) words[words.length - 1] += word;
    else words.push(word);
    joining = letter && (joining || words[words.length - 2] !== 'CL');
  });
  text = words.join(' ').replace(/\bPUBLIC (?:(?:LIMITED|LTD)(?: (?:COMP[A-Z]*|CO))?|(?:COMPANY|CO) (?:LIMITED|LTD))\b/g, 'PLC').replace(/\b(?:S DE RL )?DE CV\b/g, ' ');
  const share = /\bCL [A-Z]\b/.exec(text);
  text = text.replace(/\b(THE|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LIMITED|PLC|SA|SAB|NV|AG|SE|SPA|AS|ASA|ORDINARY|COMMON|STOCK|SHS|SHARES|ADR|DEPOSITARY|RECEIPT|USD|US|REG|REGISTERED)\b/g, (word: string, _name: string, at: number) => (word === 'US' && at === 0 ? word : ' ')).replace(/\s+/g, ' ').trim();
  if (share && !/\bCL [A-Z]\b/.test(text)) text = `${text} ${share[0]}`;
  return text;
}

/**
 * Abbreviated words of issuer names (open-items etfs Q35) -> one spelling, each seen in N-PORT-P filings of the brands against
 * the SEC company_tickers.json title of the same CUSIP issuer (2026-10-26): `LOWES COS` / `LOWES COMPANIES`, `AMERIPRISE FINL`,
 * `VICI PPTYS`, `TAIWAN SEMICONDUCTOR MFG`, `ZIONS BANCORP NA` / `ZIONS BANCORPORATION NATIONAL ASSOCIATION`. '' drops the word.
 */
function nportLooseWords(): Record<string, string> {
  return {
    COS: '', COMPANIES: '', AND: '', OF: '', NA: '', NATIONAL_ASSOCIATION: '', INCORPORATION: '', REIT: '',
    BANCORPORATION: 'BANCORP', FINL: 'FINANCIAL', PPTYS: 'PROPERTIES', PPTY: 'PROPERTY', MFG: 'MANUFACTURING', GRP: 'GROUP',
    HLDGS: 'HOLDINGS', HLDG: 'HOLDING', INTL: 'INTERNATIONAL', SVCS: 'SERVICES', TECH: 'TECHNOLOGIES', TECHNOLOGY: 'TECHNOLOGIES',
    SYS: 'SYSTEMS', NATL: 'NATIONAL', RES: 'RESOURCES', RLTY: 'REALTY', INDS: 'INDUSTRIES', INS: 'INSURANCE', BROS: 'BROTHERS', SVGS: 'SAVINGS',
  };
}

/**
 * The second, looser company key (open-items etfs Q35), used only for a row the exact key (`nportNameKey`) left without a
 * ticker: a Bloomberg location or article after a slash dropped (`Charles Schwab Corp/The`, `Energy Fuels Inc/canada`; never a
 * one-word start like `RE/MAX`), abbreviations read as one word (`nportLooseWords`), the share class dropped (the caller picks
 * the class) and the words sorted, so EDGAR's reordered titles meet the usual order: `SCHWAB CHARLES CORP` = `Charles Schwab
 * Corp`, `HORTON D R INC` = `DR Horton Inc`, `PRICE T ROWE GROUP INC` = `T Rowe Price Group Inc`. Several companies can share a
 * loose key: `parseSecCompanyNames` and `parseUsListings` keep such a key empty, so it never gives a ticker.
 */
export function nportLooseKey(value: unknown): string {
  let raw = String(value === null || value === undefined ? '' : value).trim();
  const slash = /^(.*\s\S*[A-Za-z]{2}[.,]?)\s*\/\s*([A-Za-z][A-Za-z .,']*)$/.exec(raw);
  if (slash) raw = slash[1];
  // a trailing EDGAR or Bloomberg qualifier after the legal form: `CHEVRON CORP NEW`, `US BANCORP DEL`, `PROGRESSIVE CORP OHIO`
  raw = raw.replace(/\b(CORP(?:ORATION)?|INC(?:ORPORATED)?|CO(?:MPANY)?|LTD|BANCORP|GROUP|GRP|TRUST|HOLDINGS?)\.?,?\s+(?:NEW|DEL|REINCORPORATION|OHIO|AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\.?$/i, '$1');
  const words = nportLooseWords();
  const key = nportNameKey(raw).replace(/ CL [A-Z]$/, '').replace(/\bNATIONAL ASSOCIATION\b/g, 'NATIONAL_ASSOCIATION');
  return key.split(' ').map((word) => (Object.prototype.hasOwnProperty.call(words, word) ? words[word] : word)).filter(Boolean).sort().join(' ');
}

/**
 * SEC company_tickers.json -> name key -> ticker (the first, largest company wins a shared key; the class-less key is added too).
 * Each loose key (`nportLooseKey`) is added as `\u0001<loose key>` -> the company's tickers, space-separated in the table's
 * order, or '' when two companies (CIKs) share it; `nportTickers` reads them for rows the exact key misses.
 */
export function parseSecCompanyNames(payload: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const loose = new Map<string, { cik: string; tickers: string[] } | null>();
  const rows = payload && typeof payload === 'object' ? Object.keys(payload as object).map((key) => (payload as Record<string, unknown>)[key]) : [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as { ticker?: unknown; title?: unknown; cik_str?: unknown } | null;
    if (!row || typeof row !== 'object') continue;
    const ticker = String(row.ticker === null || row.ticker === undefined ? '' : row.ticker).trim().toUpperCase();
    const key = nportNameKey(row.title);
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker) || !key) continue;
    if (!names.has(key)) names.set(key, ticker);
    const core = key.replace(/ CL [A-Z]$/, '');
    if (core && !names.has(core)) names.set(core, ticker);
    const looseKey = nportLooseKey(row.title);
    const cik = String(row.cik_str === null || row.cik_str === undefined ? '' : row.cik_str).replace(/\D/g, '');
    if (!looseKey || !Number(cik)) continue;
    const seen = loose.get(looseKey);
    if (seen === undefined) loose.set(looseKey, { cik: String(Number(cik)), tickers: [ticker] });
    else if (seen && seen.cik === String(Number(cik))) { if (seen.tickers.indexOf(ticker) < 0) seen.tickers.push(ticker); }
    else loose.set(looseKey, null);
  }
  loose.forEach((seen, looseKey) => names.set(`\u0001${looseKey}`, seen ? seen.tickers.join(' ') : ''));
  return names;
}

/** SEC company_tickers_mf.json -> fund ticker -> registrant CIK (10 digits), series id, class id. */
export function parseSecFundTickers(payload: unknown): Map<string, NportSeriesRef> {
  const map = new Map<string, NportSeriesRef>();
  const record = (payload && typeof payload === 'object' ? payload : {}) as { fields?: unknown; data?: unknown };
  const fields = Array.isArray(record.fields) ? record.fields.map(String) : [];
  const rows = Array.isArray(record.data) ? record.data : [];
  const at = (row: unknown[], field: string): string => (fields.indexOf(field) < 0 ? '' : String(row[fields.indexOf(field)] === null || row[fields.indexOf(field)] === undefined ? '' : row[fields.indexOf(field)]).trim());
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    const ticker = at(row, 'symbol').toUpperCase();
    const cik = at(row, 'cik').replace(/\D/g, '');
    const seriesId = at(row, 'seriesId').toUpperCase();
    if (!ticker || !Number(cik) || !/^S\d{9}$/.test(seriesId) || map.has(ticker)) continue;
    map.set(ticker, { cik: `0000000000${Number(cik)}`.slice(-10), seriesId, classId: at(row, 'classId').toUpperCase() });
  }
  return map;
}

/**
 * Is the row a contingent value right, a right, a warrant or an escrow line filed as equity? A placeholder CUSIP or ISIN
 * (`436CVR021`, `US009CVR0445`, `549ESC028`, `866CNT017`) says so; so does the name or title (`NOVO NORDISK A/S - CVR`,
 * `XYZ INC RIGHTS`, `... WARRANT FEB 2026`, `Luby's Inc Escrow`), except on a CUSIP with the common-stock issue number 10
 * (Schwab titles Enovix common stock 293594107 "Enovix Corp Warrants"). `CVR` as the first word is a company (CVR Energy).
 */
function nportIsRight(position: NportPosition): boolean {
  if (/^[0-9A-Z]{3}(?:CVR|ESC|CNT)/.test(position.cusip) || /^US[0-9A-Z]{3}(?:CVR|ESC|CNT)/.test(position.isin)) return true;
  if (/^[0-9A-Z]{6}10[0-9]$/.test(position.cusip)) return false;
  return [position.name, position.title].some((text) => /\S\s*\bCVRS?\b|\bCONTINGENT\b|\bRIGHTS?\b|\bRTS\b|\bWARRANTS?\b|\bWTS\b|\bESCROW\b/i.test(text));
}

/**
 * Renamed issuers (open-items etfs Q33): N-PORT filers keep an issuer's old name for months while SEC's company_tickers.json
 * titles only the new one, so the name match misses (JPMorgan JEPI's Exxon). Old name key (`nportNameKey`) -> [ticker, CUSIP
 * issuer number (the first six characters)]. Used only when the SEC table has no such key, the row's CUSIP (or U.S. ISIN) has
 * that issuer number and the SEC table still lists the ticker. Each entry was confirmed on 2026-10-26: an EC row without a
 * ticker in the N-PORT-P filings of large U.S. equity funds (VTI, SCHB, ITOT, JEPI, IWB, VB, SCHA, FNDX, FNDA, ...) whose name
 * is a former EDGAR name of the CIK that has the ticker today (data.sec.gov submissions `formerNames`, the date the old name
 * ended), the ticker the CIK's only common stock in the Nasdaq Trader directories. Add an entry only with the same evidence.
 * A function, not a const: blocks sit at the end of update-data.ts, below the top-level run, so only declarations are hoisted.
 */
export function nportRenamedIssuers(): Array<[string, string, string]> {
  return [
    ['AADI BIOSCIENCE', 'WHWK', '00032Q'], // CIK 1422142 Whitehawk Therapeutics, Inc., former EDGAR name until 2025-03-18
    ['ABACUS LIFE', 'ABX', '00258Y'], // CIK 1814287 Abacus Global Management, Inc., former EDGAR name until 2025-02-04
    ['ACUITY BRANDS', 'AYI', '00508Y'], // CIK 1144215 ACUITY INC. (DE), former EDGAR name until 2025-04-17
    ['AEROVATE THERAPEUTICS', 'JBIO', '008064'], // CIK 1798749 Jade Biosciences, Inc., former EDGAR name until 2025-04-30
    ['AILERON THERAPEUTICS', 'RNTX', '00887A'], // CIK 1420565 Rein Therapeutics, Inc., former EDGAR name until 2024-12-09
    ['ALLOVIR', 'KLRS', '482929'], // CIK 1754068 Kalaris Therapeutics, Inc., former EDGAR name until 2025-03-12
    ['AMC NETWORKS', 'AMCX', '00164V'], // CIK 1514991 AMC Global Media Inc., former EDGAR name until 2026-04-03
    ['AMMO', 'POWW', '00175J'], // CIK 1015383 Outdoor Holding Co, former EDGAR name until 2025-04-24
    ['ARDENT HEALTH PARTNERS', 'ARDT', '03980N'], // CIK 1756655 Ardent Health, Inc., former EDGAR name until 2025-05-23
    ['ARENA GROUP HOLDINGS', 'PAAI', '040044'], // CIK 894871 Paradium.AI, Inc., former EDGAR name until 2026-08-13
    ['ATEGRITY SPECIALTY HOLDINGS LLC', 'ASIC', '04681Y'], // CIK 2040491 Ategrity Specialty Insurance Co Holdings, former EDGAR name until 2025-06-11
    ['BAKKT HOLDINGS', 'BKKT', '05759B'], // CIK 1820302 Bakkt, Inc., former EDGAR name until 2026-01-20
    ['BED BATH AND BEYOND', 'NXH', '690370'], // CIK 1130713 NEIGHBORHOOD INTELLIGENCE, INC., former EDGAR name until 2026-08-14
    ['BLACKROCK FUNDING', 'BLK', '09290D'], // CIK 2012383 BlackRock, Inc., former EDGAR name until 2024-10-01
    ['BRIGHTSPHERE INVESTMENT GROUP', 'AAMI', '10948W'], // CIK 1748824 Acadian Asset Management Inc., former EDGAR name until 2024-11-14
    ['CARA THERAPEUTICS', 'TVRD', '140755'], // CIK 1346830 Tvardi Therapeutics, Inc., former EDGAR name until 2025-04-11
    ['CEA INDUSTRIES', 'BNC', '86887P'], // CIK 1482541 BNB Standard Corp, former EDGAR name until 2026-09-21
    ['CHROMADEX', 'NAGE', '171077'], // CIK 1386570 Niagen Bioscience, Inc., former EDGAR name until 2025-03-10
    ['CLEANCORE SOLUTIONS', 'ZONE', '184492'], // CIK 1956741 Zone Frontier Inc., former EDGAR name until 2026-08-20
    ['CORPORATE OFFICE PROPERTIES TRUST', 'CDP', '22002T'], // CIK 860546 COPT DEFENSE PROPERTIES, former EDGAR name until 2023-09-14
    ['CULLINAN ONCOLOGY', 'CGEM', '230031'], // CIK 1789972 Cullinan Therapeutics, Inc., former EDGAR name until 2024-04-02
    ['DIME COMMUNITY BANCSHARES', 'DCOM', '25432X'], // CIK 846617 Dime Commercial Bancshares, Inc. /NY/, former EDGAR name until 2026-05-27
    ['DOMO', 'HUCK', '257554'], // CIK 1505952 Huckleberry.ai, Inc., former EDGAR name until 2026-09-03
    ['EASTSIDE DISTILLING', 'BLNE', '277802'], // CIK 1534708 Beeline Holdings, Inc., former EDGAR name until 2025-03-11
    ['EQUITY RESIDENTIAL', 'VMRK', '29476L'], // CIK 906107 VIVMARK RESIDENTIAL, former EDGAR name until 2026-08-12
    ['EXP WORLD HOLDINGS', 'AGNT', '30212W'], // CIK 1495932 AGNT, Inc., former EDGAR name until 2026-06-01
    ['EXXON MOBIL', 'XOM', '30231G'], // holding company reorganization: XOM is CIK 2115436 ExxonMobil Holdings Corp since 2026, the old Exxon Mobil Corp is CIK 34088
    ['EYEPOINT PHARMACEUTICALS', 'EYPT', '30233G'], // CIK 1314102 EyePoint, Inc., former EDGAR name until 2025-12-08
    ['EZFILL HOLDINGS', 'NXXT', '652941'], // CIK 1817004 NEXTNRG, INC., former EDGAR name until 2025-02-14
    ['FORTUNE BRANDS HOME AND SECURITY', 'FBIN', '34964C'], // CIK 1519751 Fortune Brands Innovations, Inc., former EDGAR name until 2022-12-14
    ['FRANKLIN RESOURCES', 'BEN', '354613'], // CIK 38777 FRANKLIN TEMPLETON INC, former EDGAR name until 2026-08-14
    ['FREYR BATTERY', 'TE', '35834F'], // CIK 1992243 T1 Energy Inc., former EDGAR name until 2025-02-14
    ['GALLAGHER ARTHUR J AND', 'AJG', '363576'], // CIK 354190 Arthur J. Gallagher & Co., former EDGAR name until 2019-08-14
    ['GRAINGER WW', 'GWW', '384802'], // CIK 277135 W.W. GRAINGER, INC., former EDGAR name until 2019-10-15
    ['GRAY TELEVISION', 'GTN', '389375'], // CIK 43196 GRAY MEDIA, INC, former EDGAR name until 2025-02-24
    ['GREAT AJAX', 'RPT', '38983D'], // CIK 1614806 Rithm Property Trust Inc., former EDGAR name until 2024-11-13
    ['GREENIDGE GENERATION HOLDINGS', 'VIP', '39531G'], // CIK 1844971 Vulcan Infrastructure & Power Inc., former EDGAR name until 2026-07-09
    ['HANNON ARMSTRONG SUSTAINABLE INFRASTRUCTURE CAPITAL', 'HASI', '41068X'], // CIK 1561894 HA Sustainable Infrastructure Capital, Inc., former EDGAR name until 2024-07-02
    ['HARTFORD FINANCIAL SERVICES GROUP', 'HIG', '416515'], // CIK 874766 HARTFORD INSURANCE GROUP, INC., former EDGAR name until 2025-01-30
    ['HELIX ENERGY SOLUTIONS GROUP', 'HOS', '42330P'], // CIK 866829 HORNBECK OFFSHORE SERVICES, INC., former EDGAR name until 2026-08-31
    ['HYSTER YALE MATERIALS HANDLING', 'HY', '449172'], // CIK 1173514 HYSTER-YALE, INC., former EDGAR name until 2024-05-30
    ['IAC', 'PPLI', '44891N'], // CIK 1800227 People Inc, former EDGAR name until 2026-06-02
    ['IDENTIV', 'INVE', '45170X'], // CIK 1036044 INVE Technologies, Inc., former EDGAR name until 2026-08-25
    ['IRHYTHM TECHNOLOGIES', 'IRTC', '450056'], // CIK 1388658 iRhythm Holdings, Inc., former EDGAR name until 2026-01-12
    ['ISSUER DIRECT', 'ACCS', '46520M'], // CIK 843006 ACCESS Newswire Inc., former EDGAR name until 2025-01-16
    ['JANOVER', 'DFDV', '47100L'], // CIK 1805526 DeFi Development Corp., former EDGAR name until 2025-04-15
    ['JOHN BEAN TECHNOLOGIES', 'JBTM', '477839'], // CIK 1433660 JBT MAREL Corp, former EDGAR name until 2024-12-20
    ['LENDINGCLUB', 'HAPN', '52603A'], // CIK 1409970 Happen, Inc., former EDGAR name until 2026-06-18
    ['LIXTE BIOTECHNOLOGY HOLDINGS', 'NMAD', '539319'], // CIK 1335105 NOMAD POWER SOLUTIONS, INC., former EDGAR name until 2026-07-02
    ['MKS INSTRUMENTS', 'MKSI', '55306N'], // CIK 1049502 MKS INC, former EDGAR name until 2025-05-15
    ['MONTANA TECHNOLOGIES', 'AIRJ', '612160'], // CIK 1855474 AirJoule Technologies Corp., former EDGAR name until 2024-10-21
    ['MULTIPLAN', 'CTEV', '62548M'], // CIK 1793229 Claritev Corp, former EDGAR name until 2025-02-07
    ['NEWPARK RESOURCES', 'NPKI', '651718'], // CIK 71829 NPK International Inc., former EDGAR name until 2024-12-03
    ['ONCOLOGY INSTITUTE', 'STLN', '68236X'], // CIK 1799191 Starling Oncology, Inc., former EDGAR name until 2026-08-03
    ['OREILLY AUTOMOTIVE', 'ORLY', '67103H'], // CIK 898173 O REILLY AUTOMOTIVE INC, former EDGAR name until 1998-04-10
    ['ORION OFFICE REIT', 'ONL', '68629Y'], // CIK 1873923 Orion Properties Inc., former EDGAR name until 2025-03-07
    ['PALTALK', 'IPM', '69764K'], // CIK 1355839 INTELLIGENT PROTECTION MANAGEMENT CORP., former EDGAR name until 2025-01-02
    ['PARAMOUNT SKYDANCE', 'SKYD', '69932A'], // CIK 2041610 Skydance Corp, former EDGAR name until 2026-10-06
    ['PIEDMONT OFFICE REALTY TRUST', 'PDM', '720190'], // CIK 1042776 Piedmont Realty Trust, Inc., former EDGAR name until 2025-06-02
    ['PIERIS PHARMACEUTICALS', 'PVLA', '697947'], // CIK 1583648 PALVELLA THERAPEUTICS, INC., former EDGAR name until 2024-12-12
    ['PLUS THERAPEUTICS', 'CNSY', '72941H'], // CIK 1095981 CERENOME, INC., former EDGAR name until 2026-07-01
    ['RUMBLE', 'RUM', '78137L'], // CIK 1830081 RUM Group Inc., former EDGAR name until 2026-06-17
    ['SCHWEITZER MAUDUIT INTERNATIONAL', 'MATV', '808541'], // CIK 1000623 Mativ Holdings, Inc., former EDGAR name until 2022-07-01
    ['SEQLL', 'CIRC', '048592'], // CIK 1605888 CIRCLE8 GROUP INC, former EDGAR name until 2024-06-06
    ['SHOE CARNIVAL', 'SHOE', '824889'], // CIK 895447 SHOE STATION GROUP INC, former EDGAR name until 2026-06-11
    ['TANGER FACTORY OUTLET CENTERS', 'SKT', '875465'], // CIK 899715 TANGER INC., former EDGAR name until 2023-11-15
    ['TECNOGLASS', 'TGLS', '87877F'], // CIK 1534675 Tecnoglass Holdings Inc., former EDGAR name until 2026-07-07
    ['TEMPUR SEALY INTERNATIONAL', 'SGI', '88023U'], // CIK 1206264 SOMNIGROUP INTERNATIONAL INC., former EDGAR name until 2025-02-14
    ['TEVOGEN BIO HOLDINGS', 'TVGN', '88165K'], // CIK 1860871 Tevogen Inc., former EDGAR name until 2026-07-30
    ['TORO COMBINECO', 'TTGT', '87874R'], // CIK 2018064 TechTarget, Inc., former EDGAR name until 2024-11-20
    ['VIAD', 'PRSU', '92552R'], // CIK 884219 Pursuit Attractions & Hospitality, Inc., former EDGAR name until 2024-12-31
    ['WELLGISTICS HEALTH', 'MEDS', '949503'], // CIK 2030763 DataMeds AI, Inc., former EDGAR name until 2026-07-21
    ['ZOOM VIDEO COMMUNICATIONS', 'ZM', '98980L'], // CIK 1585521 Zoom Communications, Inc., former EDGAR name until 2024-11-12
    ['ZYMEWORKS DELAWARE', 'ZYME', '98985Y'], // CIK 1937653 Zymeworks Inc., former EDGAR name until 2022-10-13
  ];
}

/** Nasdaq Trader symbol directories: Nasdaq listings, and NYSE, NYSE American, NYSE Arca, Cboe and IEX listings. */
export function nportUsListingsUrls(): string[] {
  return ['https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt', 'https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'];
}

/**
 * The Nasdaq Trader symbol directories (the texts of `nportUsListingsUrls()`, in any order) as U.S.-listed symbol -> security
 * name; test issues and ETFs left out, CQS class dots as SEC dashes (`BRK.B` -> `BRK-B`). An issuer listed under several
 * symbols (Liberty Global LBTYA, LBTYB, LBTYK) also gets the entry `\u0000<name key>` -> its symbols, which `nportUsListed` reads
 * to require the share class. null unless every text is a whole directory (a header with Security Name and the File Creation
 * Time footer), so a failed or cut download changes nothing.
 */
export function parseUsListings(texts: ReadonlyArray<string>): Map<string, string> | null {
  const listings = new Map<string, string>();
  if (!texts.length) return null;
  for (let t = 0; t < texts.length; t++) {
    const lines = String(texts[t] === null || texts[t] === undefined ? '' : texts[t]).split(/\r?\n/).filter((line) => line.trim());
    const header = (lines[0] || '').split('|').map((cell) => cell.trim().toUpperCase());
    const nameAt = header.indexOf('SECURITY NAME'), testAt = header.indexOf('TEST ISSUE'), etfAt = header.indexOf('ETF');
    if (nameAt < 0 || !/^FILE CREATION TIME/i.test(lines[lines.length - 1] || '')) return null;
    for (let i = 1; i < lines.length - 1; i++) {
      const cells = lines[i].split('|');
      const symbol = String(cells[0] || '').trim().toUpperCase().replace(/[./ ]/g, '-');
      if (!symbol || String(cells[testAt] || '').trim() === 'Y' || String(cells[etfAt] || '').trim() === 'Y' || listings.has(symbol)) continue;
      listings.set(symbol, String(cells[nameAt] || '').trim());
    }
  }
  const issuers = new Map<string, string[]>();
  const loose = new Map<string, string[]>();
  listings.forEach((name, symbol) => {
    const key = nportNameKey(nportIssuerName(name));
    if (key) issuers.set(key, (issuers.get(key) || []).concat(symbol));
    const looseKey = nportLooseKey(nportIssuerName(name));
    if (looseKey && nportListedCommon(name)) loose.set(looseKey, (loose.get(looseKey) || []).concat(symbol));
  });
  issuers.forEach((symbols, key) => { if (symbols.length > 1) listings.set(`\u0000${key}`, symbols.join(' ')); });
  loose.forEach((symbols, looseKey) => listings.set(`\u0001${looseKey}`, symbols.join(' ')));
  return listings;
}

/** Is a symbol directory security name a company's own common or ordinary shares (not preferred, depositary, notes, warrants, units, rights)? */
function nportListedCommon(name: string): boolean {
  return !/\bDEPOSITARY\b|\bADSS?\b|\bADRS?\b|\bREGISTRY\b|\bPREFERRED\b|\bPREF\b|\bPFD\b|\bNOTES?\b|\bDEBENTURES?\b|\bWARRANTS?\b|\bUNITS?\b|\bRIGHTS?\b|%|\bDUE\s+\d{4}\b|\bPERPETUAL\b|\bCUMULATIVE\b|\bSUBORDINATED\b|\bTRUST\s+(?:SECURITIES|CERTIFICATES)\b|\bETNS?\b|\bEXCHANGE[- ]TRADED\b/i.test(name);
}

/** The share class a name or title states (`Class C`, `CL C`, `Series A`, `LIBERTY GLOBAL-C`), '' for none. */
function nportShareClass(...texts: unknown[]): string {
  for (let i = 0; i < texts.length; i++) {
    const text = String(texts[i] === null || texts[i] === undefined ? '' : texts[i]);
    const match = /\b(?:CLASS|CL|SERIES|SER)\.?\s+([A-Z])\b/i.exec(text) || /[A-Z]-\s?([A-Z])(?:\s|$)/i.exec(text);
    if (match) return match[1].toUpperCase();
  }
  return '';
}

/** Both symbol directories through the brand's `getText`, null when one fails (`parseUsListings`); load once per run. */
export async function readUsListings(getText: (url: string, label: string) => Promise<string>): Promise<Map<string, string> | null> {
  try {
    return parseUsListings(await Promise.all(nportUsListingsUrls().map((url) => getText(url, `Nasdaq Trader ${url.replace(/^.*\//, '')}`))));
  } catch {
    return null;
  }
}

/** A security or sheet name without its share description: `Accenture plc Class A Ordinary Shares (Ireland)` -> `Accenture plc`. */
function nportIssuerName(value: unknown): string {
  return String(value === null || value === undefined ? '' : value).split(' - ')[0]
    .replace(/\s+(?:\(|(?:CLASS|SERIES)\s+[A-Z]\b|COMMON\b|ORDINARY\b|SUBORDINATE\b|SUB\.?\s+VOT|(?:LIMITED|RESTRICTED)\s+VOTING\b|VOTING\b|SHARES?\b|STOCK\b|AMERICAN\s+DEPOSITARY\b|TRADING\s+UNDER\b)[\s\S]*$/i, '');
}

/**
 * Is `ticker` the company's own U.S. listing? The Nasdaq Trader directories (`parseUsListings`) list it under the same company
 * (same name key, or one key the start of the other: `BUNGE GLOBAL` and the directory's `BUNGE`, a name cut short after two words
 * or more: `CHECK POINT SOFTWARE TECH`), and not as depositary or New York registry shares, which are another security than
 * the foreign line (Shell's SHEL ADR, ASML's New York shares). When the issuer has several listed classes, the name or title
 * must state the listed class (Liberty Latin America Class C is LILAK, not LILA). False without listings. Callers check that
 * the line trades in U.S. dollars: a Toronto or London line of the same company in its own currency never gets the U.S. ticker.
 */
export function nportUsListed(listings: Map<string, string> | null, ticker: string, name: unknown, title: unknown = ''): boolean {
  if (!listings) return false;
  const listed = listings.get(String(ticker).trim().toUpperCase().replace(/[./ ]/g, '-'));
  if (listed === undefined || /\bDEPOSITARY\b|\bADSS?\b|\bADRS?\b|\bREGISTRY\b/i.test(listed)) return false;
  const a = nportNameKey(nportIssuerName(listed)), b = nportNameKey(nportIssuerName(name));
  if (!a || !b) return false;
  const short = a.length < b.length ? a : b, long = a.length < b.length ? b : a;
  if (a !== b && !(short.length >= 4 && long.indexOf(`${short} `) === 0) && !(short.split(' ').length >= 2 && long.indexOf(short) === 0)) return false;
  const listedClass = nportShareClass(listed);
  return !listedClass || !listings.has(`\u0000${a}`) || nportShareClass(name, title) === listedClass;
}

/**
 * Exchange tickers for the positions, in their order ('' for none). A ticker is given only to a common-stock row (assetCat
 * EC; a preferred EP, a CVR, right, warrant or escrow line gets none, a name match would give it the issuer's common ticker):
 * - U.S. ISIN or none, traded in USD (or with no currency): the filer's own `<ticker value>`, else the SEC issuer-name table
 *   (`names`) when the row has a CUSIP or a U.S. ISIN, else a renamed issuer (`nportRenamedIssuers`)
 * - foreign ISIN (Linde IE, NXP NL, IMAX CA): only traded in USD and only when the symbol directories (`listings`,
 *   `parseUsListings`) confirm the filer's or the name-matched ticker for the same company (`nportUsListed`); a local line in
 *   another currency, and every foreign row without listings, gets none
 * A ticker that lands on two different securities (Alphabet A and C, an ordinary share and its ADR) is dropped from the
 * name-matched rows; when the filer itself gave it to two securities it is dropped from all of them. Rows still without a
 * ticker get the second, looser name match (`nportLooseTickers`), which never changes a ticker given here. Bonds, cash, funds
 * and derivatives stay identifier-keyed.
 */
export function nportTickers(positions: ReadonlyArray<NportPosition>, names: Map<string, string> | null = null, listings: Map<string, string> | null = null): string[] {
  const fromFiler: boolean[] = [];
  const secTickers = new Set<string>();
  if (names) names.forEach((ticker, key) => { if (key.charAt(0) !== '\u0001') secTickers.add(ticker); });
  const renames = nportRenamedIssuers();
  const renamed = (position: NportPosition, key: string): string => {
    const issuer = (position.cusip || (/^US[0-9A-Z]{10}$/.test(position.isin) ? position.isin.slice(2, 11) : '')).slice(0, 6);
    const hit = renames.filter((entry) => entry[0] === key && entry[2] === issuer && secTickers.has(entry[1]))[0];
    return hit ? hit[1] : '';
  };
  const tickers = positions.map((position, index) => {
    fromFiler[index] = false;
    const equity = position.assetCat === 'EC' && !position.derivative && !nportIsRight(position);
    const foreign = Boolean(position.isin) && position.isin.slice(0, 2) !== 'US';
    const usd = foreign ? position.currency === 'USD' && Boolean(listings) : !position.currency || position.currency === 'USD';
    if (!equity || !usd) return '';
    const filer = /^[A-Z][A-Z0-9.-]{0,9}$/.test(position.ticker) ? position.ticker : '';
    const key = nportNameKey(position.name);
    const named = names && (/^[0-9A-Z]{9}$/.test(position.cusip) || /^[A-Z]{2}[0-9A-Z]{10}$/.test(position.isin)) ? names.get(key) || names.get(key.replace(/ CL [A-Z]$/, '')) || '' : '';
    if (!foreign) {
      fromFiler[index] = Boolean(filer);
      return filer || named || (names ? renamed(position, key) : '');
    }
    if (filer && nportUsListed(listings, filer, position.name, position.title)) {
      fromFiler[index] = true;
      return filer;
    }
    return named && nportUsListed(listings, named, position.name, position.title) ? named : '';
  });
  const securities = new Map<string, { keys: string[]; filer: string[] }>();
  tickers.forEach((ticker, index) => {
    if (!ticker) return;
    const position = positions[index];
    const key = position.cusip || position.isin || position.other || nportNameKey(position.name);
    const seen = securities.get(ticker) || { keys: [], filer: [] };
    if (seen.keys.indexOf(key) < 0) seen.keys.push(key);
    if (fromFiler[index] && seen.filer.indexOf(key) < 0) seen.filer.push(key);
    securities.set(ticker, seen);
  });
  const exact = tickers.map((ticker, index) => {
    const seen = ticker ? securities.get(ticker) : undefined;
    if (!seen || seen.keys.length < 2) return ticker;
    return seen.filer.length === 1 && fromFiler[index] ? ticker : '';
  });
  return nportLooseTickers(positions, exact, names, listings);
}

/**
 * The second name match (open-items etfs Q35) for the common-stock rows `nportTickers` left without a ticker; the tickers it
 * already gave never change. The row's loose key (`nportLooseKey`) must name one company: in the SEC table (`\u0001` entries of
 * `parseSecCompanyNames`, one CIK) and/or in the symbol directories (`\u0001` entries of `parseUsListings`, common shares only),
 * and when both know the key they must agree on the company. Of that company's tickers only its listed common shares count
 * (with one SEC ticker and no listing, that ticker); several of them (Fox, Lennar, Zillow) need the class the row states in its
 * name or title, matched to the listed security name, else no ticker. A foreign ISIN needs the directory listing of the same
 * key (its own U.S. shares, never depositary ones). A ticker that a row of `exact` holds for another security, or that this pass
 * finds for two securities, is dropped.
 */
function nportLooseTickers(positions: ReadonlyArray<NportPosition>, exact: string[], names: Map<string, string> | null, listings: Map<string, string> | null): string[] {
  if (!names) return exact;
  const companyOf = new Map<string, string>();
  names.forEach((tickers, key) => { if (key.charAt(0) === '\u0001' && tickers) tickers.split(' ').forEach((ticker) => companyOf.set(ticker, key)); });
  const securityOf = (position: NportPosition): string => position.cusip || position.isin || position.other || nportNameKey(position.name);
  const listedClass = (symbol: string): string => nportShareClass(listings ? listings.get(symbol) : '');
  const found = positions.map((position, index) => {
    if (exact[index] || position.assetCat !== 'EC' || position.derivative || nportIsRight(position)) return '';
    const foreign = Boolean(position.isin) && position.isin.slice(0, 2) !== 'US';
    if (foreign ? position.currency !== 'USD' || !listings : position.currency && position.currency !== 'USD') return '';
    if (!/^[0-9A-Z]{9}$/.test(position.cusip) && !/^[A-Z]{2}[0-9A-Z]{10}$/.test(position.isin)) return '';
    const key = nportLooseKey(position.name);
    if (!key) return '';
    const sec = names.get(`\u0001${key}`);
    const listed = listings ? listings.get(`\u0001${key}`) : undefined;
    if (sec === '' || (sec === undefined && listed === undefined) || (foreign && !listed)) return '';
    const listedSymbols = listed ? listed.split(' ') : [];
    // the company: the SEC entry of the key, else the one SEC entry every listed symbol of the key belongs to
    const company = sec !== undefined ? `\u0001${key}` : companyOf.get(listedSymbols[0]) || '';
    if (!company || listedSymbols.some((symbol) => companyOf.get(symbol) !== company)) return '';
    const tickers = String(names.get(company) || '').split(' ').filter(Boolean);
    const common = tickers.filter((ticker) => listings && listings.has(ticker) && nportListedCommon(String(listings.get(ticker))));
    const candidates = common.length ? common : tickers.length === 1 && !foreign ? tickers : [];
    if (foreign && candidates.some((ticker) => listedSymbols.indexOf(ticker) < 0)) return '';
    const wanted = nportShareClass(position.name, position.title);
    if (candidates.length === 1) return !wanted || !listings || !listings.has(candidates[0]) || !listedClass(candidates[0]) || listedClass(candidates[0]) === wanted ? candidates[0] : '';
    const classed = wanted ? candidates.filter((ticker) => listedClass(ticker) === wanted) : [];
    return classed.length === 1 ? classed[0] : '';
  });
  const taken = new Map<string, string[]>();
  exact.forEach((ticker, index) => { if (ticker) taken.set(ticker, (taken.get(ticker) || []).concat(securityOf(positions[index]))); });
  found.forEach((ticker, index) => {
    if (!ticker) return;
    const seen = taken.get(ticker) || [];
    if (seen.indexOf(securityOf(positions[index])) < 0) taken.set(ticker, seen.concat(securityOf(positions[index])));
  });
  return exact.map((ticker, index) => ticker || (found[index] && (taken.get(found[index]) || []).length === 1 ? found[index] : ''));
}

/** The browse-edgar Atom feed of one series' NPORT-P filings. */
export function nportSeriesFeedUrl(seriesId: string, count = 10): string {
  return `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(String(seriesId).toUpperCase())}&type=NPORT-P&dateb=&owner=include&count=${count}&output=atom`;
}

/** The registrant's submissions JSON (report periods of its recent filings). */
export function nportSubmissionsUrl(cik: string): string {
  return `https://data.sec.gov/submissions/CIK${`0000000000${Number(String(cik).replace(/\D/g, '')) || 0}`.slice(-10)}.json`;
}

/** primary_doc.xml of a filing in the registrant's own folder. Throws without a registrant CIK: the accession prefix is the filer agent. */
export function nportDocumentUrl(registrantCik: string, accession: string): string {
  const cik = Number(String(registrantCik).replace(/\D/g, ''));
  if (!cik) throw new Error(`N-PORT ${accession}: no registrant CIK (the accession prefix is the filer agent, never used as the folder)`);
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${String(accession).replace(/-/g, '')}/primary_doc.xml`;
}

/** NPORT-P entries of a browse-edgar Atom feed (amendments and other forms skipped), with the registrant CIK of the filing link. */
export function parseNportFeed(atom: string): NportCandidate[] {
  const out: NportCandidate[] = [];
  const entries = /<entry>([\s\S]*?)<\/entry>/gi;
  let entry: RegExpExecArray | null;
  while ((entry = entries.exec(String(atom === null || atom === undefined ? '' : atom))) !== null) {
    const body = entry[1];
    const form = (nportTag(body, 'filing-type') || nportAttr(body, 'category', 'term')).toUpperCase();
    const accession = nportTag(body, 'accession-number');
    if (form !== 'NPORT-P' || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    const folder = /\/Archives\/edgar\/data\/(\d+)\//i.exec(nportTag(body, 'filing-href'));
    out.push({ accession, filed: nportIso(nportTag(body, 'filing-date')), period: nportIso(nportTag(body, 'period')), cik: folder ? folder[1] : '' });
  }
  return out;
}

/** NPORT-P filings of a registrant's submissions JSON (`filings.recent`), with report periods; the registrant is the JSON's own CIK. */
export function parseNportSubmissions(payload: unknown): NportCandidate[] {
  const record = (payload && typeof payload === 'object' ? payload : {}) as { cik?: unknown; filings?: { recent?: Record<string, unknown> } };
  const recent = record.filings && record.filings.recent ? record.filings.recent : {};
  const column = (name: string): unknown[] => (Array.isArray(recent[name]) ? (recent[name] as unknown[]) : []);
  const forms = column('form'), accessions = column('accessionNumber'), filed = column('filingDate'), periods = column('reportDate');
  const cik = String(record.cik === null || record.cik === undefined ? '' : record.cik).replace(/\D/g, '');
  const out: NportCandidate[] = [];
  for (let i = 0; i < forms.length; i++) {
    const accession = String(accessions[i] === null || accessions[i] === undefined ? '' : accessions[i]);
    if (String(forms[i]).toUpperCase() !== 'NPORT-P' || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    out.push({ accession, filed: nportIso(filed[i]), period: nportIso(periods[i]), cik });
  }
  return out;
}

/**
 * Candidates newest report period first, then newest filing: a late filing for an older period never wins. A missing
 * period is taken from `known` (the registrant's submissions) by accession; candidates still without one go last.
 */
export function nportNewestFirst(candidates: ReadonlyArray<NportCandidate>, known: ReadonlyArray<NportCandidate> = []): NportCandidate[] {
  const periods = new Map<string, string>();
  for (let i = 0; i < known.length; i++) if (known[i].period) periods.set(known[i].accession, known[i].period);
  return candidates
    .map((candidate) => (candidate.period ? candidate : { ...candidate, period: periods.get(candidate.accession) || '' }))
    .sort((a, b) => (a.period && b.period ? b.period.localeCompare(a.period) : a.period ? -1 : b.period ? 1 : 0) || b.filed.localeCompare(a.filed));
}

/**
 * Does the filing belong to the fund? With a series id: only the same series id. Without one: the normalized series name
 * equals the fund name, or (`loose`, reported to the caller) one contains the other. Returns the problem, or null.
 */
export function nportIdentity(filing: Pick<NportFiling, 'seriesId' | 'seriesName'>, fund: { seriesId?: string | null; name?: string | null }): { problem: string | null; loose: boolean } {
  const wantedSeries = String(fund.seriesId || '').trim().toUpperCase();
  if (wantedSeries) return { problem: filing.seriesId === wantedSeries ? null : `names series ${filing.seriesId || 'none'}, not ${wantedSeries}`, loose: false };
  const filed = nportNameKey(filing.seriesName), wanted = nportNameKey(fund.name);
  if (!filed || !wanted) return { problem: 'no series id and no fund name to match', loose: false };
  if (filed === wanted) return { problem: null, loose: false };
  if (filed.indexOf(wanted) >= 0 || wanted.indexOf(filed) >= 0) return { problem: null, loose: true };
  return { problem: `names series "${filing.seriesName}", not "${String(fund.name)}"`, loose: false };
}

/**
 * May a filing replace the published holdings? Nothing published (no rows): any dated or undated report. Otherwise only a
 * report period strictly newer than the published holdings date; both must be ISO dates (convert the brand's display
 * date first), an unknown date on either side keeps the published sheet.
 */
export function nportIsFresh(repPdDate: unknown, publishedAsOf: unknown, publishedRows: unknown): boolean {
  if (!(Number(publishedRows) > 0)) return true;
  const report = nportIso(repPdDate), published = nportIso(publishedAsOf);
  return Boolean(report && published && String(publishedAsOf).trim().length === 10 && report > published);
}

export type NportRead = { filing: NportFiling; candidate: NportCandidate; url: string; loose: boolean } | { problem: string };

/**
 * The newest N-PORT-P filing of one fund, or why there is none. Candidates: the series' Atom feed (when a series id is known;
 * an empty feed means no filing yet) with periods from the registrant's submissions, else (no series id, or the feed failed)
 * the registrant's NPORT-P filings themselves; newest period first.
 * Documents are read until one passes the identity check (at most `maxDocuments`); that newest own filing is returned only
 * when it is fresh against the published holdings (`published.asOf` ISO, `published.rows`). Errors of the optional
 * submissions request are tolerated; others come back as `problem`. `cache` (one Map per run) keeps the submissions and
 * the parsed documents, so funds of one registrant share requests.
 */
export async function readNportHoldings(
  fund: { ticker: string; cik: string; seriesId?: string | null; name?: string | null },
  published: { asOf?: unknown; rows?: unknown },
  getText: (url: string, label: string) => Promise<string>,
  options: { maxDocuments?: number; cache?: Map<string, unknown> } = {},
): Promise<NportRead> {
  const cache = options.cache || new Map<string, unknown>();
  const once = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!cache.has(key)) cache.set(key, load().catch((error: unknown) => { cache.delete(key); throw error; }));
    return (await cache.get(key)) as T;
  };
  const cik = String(fund.cik || '').replace(/\D/g, '');
  if (!Number(cik)) return { problem: `${fund.ticker}: no registrant CIK` };
  let known: NportCandidate[] = [];
  try {
    known = await once(`submissions:${Number(cik)}`, async () => parseNportSubmissions(JSON.parse(await getText(nportSubmissionsUrl(cik), `${fund.ticker} N-PORT periods`))));
  } catch {
    known = [];
  }
  // null: no series feed (no series id, or the feed failed), so the registrant's own NPORT-P filings are scanned instead
  let candidates: NportCandidate[] | null = null;
  try {
    if (fund.seriesId) candidates = parseNportFeed(await getText(nportSeriesFeedUrl(fund.seriesId), `${fund.ticker} N-PORT filings`));
  } catch (error) {
    if (!known.length) return { problem: `${fund.ticker}: N-PORT filings unavailable (${error instanceof Error ? error.message : String(error)})` };
  }
  const sorted = nportNewestFirst(candidates || known, known);
  if (!sorted.length) return { problem: `${fund.ticker}: no NPORT-P filing yet` };
  const limit = Math.max(1, options.maxDocuments || (candidates ? 3 : 12));
  const misses: string[] = [];
  for (let i = 0; i < sorted.length && i < limit; i++) {
    const candidate = sorted[i];
    const url = nportDocumentUrl(Number(candidate.cik) ? candidate.cik : cik, candidate.accession);
    let filing: NportFiling;
    try {
      filing = await once(`document:${url}`, async () => parseNportFiling(await getText(url, `${fund.ticker} N-PORT ${candidate.accession}`)));
    } catch (error) {
      misses.push(`${candidate.accession} unreadable (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const identity = nportIdentity(filing, fund);
    if (identity.problem) {
      misses.push(`${candidate.accession} ${identity.problem}`);
      continue;
    }
    if (!filing.positions.length) return { problem: `${fund.ticker}: ${candidate.accession} has no positions` };
    if (!nportIsFresh(filing.repPdDate, published.asOf, published.rows)) return { problem: `${fund.ticker}: N-PORT ${filing.repPdDate || 'undated'} is not newer than the published holdings (${String(published.asOf || 'undated')})` };
    return { filing, candidate, url, loose: identity.loose };
  }
  return { problem: `${fund.ticker}: no N-PORT-P filing of its own${misses.length ? `: ${misses.join('; ')}` : ''}` };
}
// </nport-reader>

// <calendar-dates> shared block of .claude/tools/etfs/etf-std/calendar-dates.block.ts, applied by apply-block.ts: never edit it in one repo
/**
 * A calendar date as ISO `YYYY-MM-DD`, or null. Pure text work, never `Date.parse` or local getters, so a run in Tokyo
 * publishes the same day as CI (open-items etfs ETF-H4). Accepts ISO (`2026-10-24`, with a time the date part is kept as
 * written), `2026/10/24`, U.S. `10/24/2026` and `10-24-26` (two-digit years up to 69 are 20xx), month names in either order
 * (`Oct 24, 2026`, `October 24 2026`, `Sept. 30, 2026`, `24 Oct 2026`, `24-Oct-26`), an optional weekday or `as of` in front.
 * A day that does not exist (`02/30/2026`) is null.
 */
export function calendarIso(value: unknown): string | null {
  const text = String(value === null || value === undefined ? '' : value).replace(/[\s ]+/g, ' ').trim()
    .replace(/^as of:? /i, '').replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,? /i, '');
  const year = (raw: string): number => (raw.length === 2 ? (Number(raw) <= 69 ? 2000 : 1900) + Number(raw) : Number(raw));
  const month = (raw: string): number => {
    const word = raw.toLowerCase();
    const names = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
    for (let i = 0; i < names.length; i++) if (word.length >= 3 && names[i].indexOf(word) === 0) return i + 1;
    return 0;
  };
  let y = 0, m = 0, d = 0, match: RegExpExecArray | null;
  if ((match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(text)) || (match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text))) {
    y = Number(match[1]); m = Number(match[2]); d = Number(match[3]);
  } else if ((match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/.exec(text))) {
    y = year(match[3]); m = Number(match[1]); d = Number(match[2]);
  } else if ((match = /^([A-Za-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(text))) {
    y = Number(match[3]); m = month(match[1]); d = Number(match[2]);
  } else if ((match = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([A-Za-z]{3,9})\.?,?[ -](\d{4}|\d{2})$/.exec(text))) {
    y = year(match[3]); m = month(match[2]); d = Number(match[1]);
  } else {
    return null;
  }
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > days[m - 1]) return null;
  return `${y}-${m < 10 ? '0' : ''}${m}-${d < 10 ? '0' : ''}${d}`;
}

/**
 * Is the fund at least `years` old on `asOf`? Calendar anniversary, inclusive: a fund started 2025-10-24 is one year old on
 * 2026-10-24 (a 29 February start on 1 March). Unknown or unreadable dates answer true, so a value is never dropped for want
 * of a date. The shared "younger than one year" rule: since-inception returns are annualized only from one year on.
 */
export function fundAgeAtLeast(inception: unknown, asOf: unknown, years: number): boolean {
  const start = calendarIso(inception), end = calendarIso(asOf);
  if (!start || !end) return true;
  return end >= `${Number(start.slice(0, 4)) + years}${start.slice(4)}`;
}

/**
 * The returns with every horizon the fund is too young for set to null: `horizons` maps a key of `returns` to the years it
 * needs (`{ yr1: 1, cagr3y: 3, siAnn: 1 }`). Keys that are absent or already null stay as they are; the object is copied.
 */
export function withoutYoungReturns<T extends object>(returns: T, inception: unknown, asOf: unknown, horizons: Record<string, number>): T {
  const out: Record<string, unknown> = { ...(returns as Record<string, unknown>) };
  const keys = Object.keys(horizons);
  for (let i = 0; i < keys.length; i++) {
    if (out[keys[i]] !== undefined && out[keys[i]] !== null && !fundAgeAtLeast(inception, asOf, horizons[keys[i]])) out[keys[i]] = null;
  }
  return out as T;
}
// </calendar-dates>

// <windowed-chart> shared block of .claude/tools/etfs/etf-std/windowed-chart.block.ts, applied by apply-block.ts: never edit it in one repo
export type WindowedChartDay = { date: string; close: number; adjClose: number; volume: number; adjCloseRaw?: number };
export type WindowedChartDividend = { epoch: number; amount: number };

/**
 * A HISTORY_RANGE window (`period1` N years back) never shrinks the published history, and with it the 3y, 5y, 10y and
 * since-inception returns (open-items etfs Q25; was a byte-identical copy in Fidelity, Invesco and JPMorgan). The published
 * rows older than the first fresh day are put in front of the fresh days; their Adj Close is rescaled by the ratio measured on
 * the overlapping days (Yahoo re-adjusts the whole series after each distribution). Published distributions older than the
 * window are kept as well. Returns the chart unchanged when nothing published is older, and null when the window cannot be
 * joined safely (no overlap, Close changed, inconsistent or implausible ratio): the caller then keeps the fund as published.
 * `published` rows carry `Date` (any calendarIso form), `Close`, `Adj Close`, `Volume`; distribution rows are
 * [date, amount, ...] arrays. The chart's days must be sorted by ISO date.
 */
export function mergeWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[] }>(chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = []): C | null {
  if (!chart.days.length || !published.length) return chart;
  const firstFresh = chart.days[0].date;
  const parsed = windowedChartPublished(published, publishedDistributions);
  const rows = parsed.rows;
  const older = rows.filter((row) => row.date < firstFresh);
  if (!older.length) return chart;
  const byDate = new Map<string, { close: number; adjClose: number }>();
  for (let i = 0; i < rows.length; i++) byDate.set(rows[i].date, rows[i]);
  const adjRatios: number[] = [];
  const closeRatios: number[] = [];
  for (let i = 0; i < chart.days.length; i++) {
    const day = chart.days[i];
    const prior = byDate.get(day.date);
    if (!prior) continue;
    adjRatios.push((day.adjCloseRaw === undefined ? day.adjClose : day.adjCloseRaw) / prior.adjClose);
    if (prior.close > 0) closeRatios.push(day.close / prior.close);
  }
  if (!adjRatios.length) return null;
  const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
  if (closeRatios.length && Math.abs(mean(closeRatios) - 1) > 1e-3) return null;
  if (Math.max.apply(null, adjRatios) / Math.min.apply(null, adjRatios) - 1 > 5e-3) return null;
  const measured = mean(adjRatios);
  if (measured < 0.5 || measured > 1.001) return null;
  const factor = Math.abs(measured - 1) < 1e-4 ? 1 : measured;
  const days: WindowedChartDay[] = older.map((row) => {
    const raw = row.adjClose * factor;
    return { date: row.date, close: row.close, adjClose: factor === 1 ? row.adjClose : Math.round(raw * 100) / 100, volume: row.volume, adjCloseRaw: raw };
  });
  const firstFreshEpoch = Date.UTC(Number(firstFresh.slice(0, 4)), Number(firstFresh.slice(5, 7)) - 1, Number(firstFresh.slice(8, 10))) / 1000;
  const kept = parsed.dividends.filter((dividend) => dividend.epoch < firstFreshEpoch);
  return { ...chart, days: days.concat(chart.days), dividends: kept.concat(chart.dividends.filter((dividend) => dividend.epoch >= firstFreshEpoch)) };
}

/** The usable published history rows (date order) and distributions (epoch order) of mergeWindowedChart and joinWindowedChart. */
function windowedChartPublished(published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown>): { rows: Array<{ date: string; close: number; adjClose: number; volume: number }>; dividends: WindowedChartDividend[] } {
  const num = (value: unknown): number | null => {
    const text = String(value === null || value === undefined ? '' : value).replace(/[\s,$]/g, '');
    return text && Number.isFinite(Number(text)) ? Number(text) : null;
  };
  const rows: Array<{ date: string; close: number; adjClose: number; volume: number }> = [];
  for (let i = 0; i < published.length; i++) {
    const date = calendarIso(published[i].Date), close = num(published[i].Close), adjClose = num(published[i]['Adj Close']);
    if (date && close !== null && adjClose !== null && adjClose > 0) rows.push({ date, close, adjClose, volume: num(published[i].Volume) || 0 });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const dividends: WindowedChartDividend[] = [];
  for (let i = 0; i < publishedDistributions.length; i++) {
    const cells = publishedDistributions[i];
    const date = Array.isArray(cells) ? calendarIso(cells[0]) : null;
    const amount = Array.isArray(cells) ? num(cells[1]) : null;
    if (!date || amount === null || amount <= 0) continue;
    dividends.push({ epoch: Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 1000, amount });
  }
  dividends.sort((a, b) => a.epoch - b.epoch);
  return { rows, dividends };
}

/**
 * The fresh Yahoo chart of one fund settled against its published history, never null (`kept` is true only in step 3), so a
 * chart that does not join no longer fails the fund every run (2026-12-09: Franklin DVAL, MULT, USFI since 2026-10-23 and
 * Goldman-Sachs GSCZ since 2026-11-20 were locked out with their issuer data, review B2). In order:
 * 1. `mergeWindowedChart` joins it: the merged chart, no line
 * 2. listing restart: the chart starts on or before Yahoo's `firstTradeDate` (the answer is complete since the listing), every
 *    published day is older than its first day and the oldest is at most 31 days older (a pre-listing stub, GSCZ: two bars of
 *    Nov 19 and 20 2026, Yahoo lists the fund from Nov 25): the fresh chart replaces the stub
 * 3. otherwise the published history is kept (`kept: true`): the chart has only the published days (each marked with
 *    `adjCloseRaw`, as the older days of a window) and the published distributions, every other field from the fresh chart.
 *    The brand writes its published history unchanged (this chart, or its own "Yahoo skipped" path) and still publishes its
 *    fresh issuer data: never a failed fund for it
 * Steps 2 and 3 print one `[ chart     ]` line through `log` (console.warn, visible without VERBOSE); `note` is appended to the
 * step 3 line (joinWindowedChart's retry). `published` and `publishedDistributions` as in mergeWindowedChart. Synchronous: for
 * a brand helper that has no request at hand; with one, use joinWindowedChart.
 */
export function settleWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[]; firstTradeDate?: number | null }>(ticker: string, chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = [], log: (line: string) => void = (line) => console.warn(line), note = ''): { chart: C; kept: boolean } {
  const merged = mergeWindowedChart(chart, published, publishedDistributions);
  if (merged) return { chart: merged, kept: false };
  const parsed = windowedChartPublished(published, publishedDistributions);
  const dates = parsed.rows.map((row) => row.date);
  const last = dates[dates.length - 1] ?? '';
  const epochOf = (iso: string): number => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 1000;
  const span = chart.days.length ? `${chart.days.length} days ${chart.days[0].date}..${chart.days[chart.days.length - 1].date}` : '0 days';
  const first = chart.days.length ? chart.days[0].date : '';
  const listed = typeof chart.firstTradeDate === 'number' && Number.isFinite(chart.firstTradeDate) ? new Date(chart.firstTradeDate * 1000).toISOString().slice(0, 10) : '';
  if (first && listed && first <= listed && dates.length && last < first && epochOf(first) - epochOf(dates[0]) <= 31 * 86_400) {
    log(`[ ${'chart'.padEnd(9)} ] ${ticker}: Yahoo lists the fund from ${listed}: the chart (${span}) replaces the ${dates.length} published days ${dates[0]}..${last}`);
    return { chart, kept: false };
  }
  const days: WindowedChartDay[] = parsed.rows.map((row) => ({ date: row.date, close: row.close, adjClose: row.adjClose, volume: row.volume, adjCloseRaw: row.adjClose }));
  log(`[ ${'chart'.padEnd(9)} ] ${ticker}: the chart (${span}) does not join the published history (${dates.length} days until ${last || 'none'})${note}: kept the published history, the issuer data is updated`);
  return { chart: { ...chart, days, dividends: parsed.dividends }, kept: true };
}

/**
 * settleWindowedChart with one more request first: when no fresh day is a published day, `refetch(period1)` asks again from
 * the last published day minus 10 days (epoch seconds), so the answer can overlap; the retry chart is used when it joins (one
 * `[ chart     ]` line), else the first chart is settled (listing restart or kept, the retry's outcome in the line).
 */
export async function joinWindowedChart<C extends { days: WindowedChartDay[]; dividends: WindowedChartDividend[]; firstTradeDate?: number | null }>(ticker: string, chart: C, published: ReadonlyArray<Record<string, unknown>>, publishedDistributions: ReadonlyArray<unknown> = [], refetch: ((period1: number) => Promise<C>) | null = null, log: (line: string) => void = (line) => console.warn(line)): Promise<{ chart: C; kept: boolean }> {
  const merged = mergeWindowedChart(chart, published, publishedDistributions);
  if (merged) return { chart: merged, kept: false };
  const dates = windowedChartPublished(published, []).rows.map((row) => row.date);
  const last = dates[dates.length - 1] ?? '';
  let note = '';
  if (refetch && last && !chart.days.some((day) => dates.indexOf(day.date) >= 0)) {
    const period1 = Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 1, Number(last.slice(8, 10))) / 1000 - 10 * 86_400;
    const from = new Date(period1 * 1000).toISOString().slice(0, 10);
    try {
      const again = await refetch(period1);
      const joined = mergeWindowedChart(again, published, publishedDistributions);
      const span = (days: WindowedChartDay[]): string => (days.length ? `${days.length} days ${days[0].date}..${days[days.length - 1].date}` : '0 days');
      if (joined) {
        log(`[ ${'chart'.padEnd(9)} ] ${ticker}: the chart (${span(chart.days)}) did not join the published history (until ${last}); the request from ${from} joined it`);
        return { chart: joined, kept: false };
      }
      note = `, nor the request from ${from} (${span(again.days)})`;
    } catch (error) {
      note = `, the request from ${from} failed (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  return settleWindowedChart(ticker, chart, published, publishedDistributions, log, note);
}

/** A Yahoo chart URL with `period1` set to the given epoch seconds (added when the URL has none): the request of joinWindowedChart's retry. */
export function windowedChartUrl(url: string, period1: number): string {
  const value = `period1=${Math.max(0, Math.floor(period1))}`;
  return /[?&]period1=\d*/.test(url) ? url.replace(/([?&])period1=\d*/, (_match: string, separator: string) => `${separator}${value}`) : `${url}${url.indexOf('?') >= 0 ? '&' : '?'}${value}`;
}
// </windowed-chart>

// <fund-selection> shared block of .claude/tools/etfs/etf-std/fund-selection.block.ts, applied by apply-block.ts: never edit it in one repo
/** An index row as far as these helpers read it: the ticker and whether it has published data (`dataFile`, null for a catalog-only row). */
export type FundSelectionRow = { ticker?: unknown; dataFile?: unknown };

function fundSelectionTicker(row: FundSelectionRow): string {
  return String(row.ticker === null || row.ticker === undefined ? '' : row.ticker).trim().toUpperCase();
}

/**
 * The tickers a TICKERS entry may name: the live catalog plus every fund with published data (closed funds included). When
 * the live catalog could not be read (`live` null) every previous index row counts, since nothing tells a real catalog-only
 * row from a stale one. A catalog-only row from an earlier mistyped TICKERS run is therefore not "known" (open-items etfs Q27).
 */
export function knownTickers(live: ReadonlyArray<string> | null, previous: ReadonlyArray<FundSelectionRow>): string[] {
  const out: string[] = [];
  const add = (ticker: string): void => { if (ticker && out.indexOf(ticker) < 0) out.push(ticker); };
  if (live) for (let i = 0; i < live.length; i++) add(String(live[i]).trim().toUpperCase());
  for (let i = 0; i < previous.length; i++) if (!live || previous[i].dataFile) add(fundSelectionTicker(previous[i]));
  return out;
}

/** Throws before any fund request when TICKERS names a fund outside `known` (see knownTickers): a clear error, nothing fetched or written. */
export function assertKnownTickers(selected: ReadonlyArray<string> | null, known: ReadonlyArray<string>, where: string): void {
  const unknown = (selected || []).map((ticker) => String(ticker).trim().toUpperCase()).filter((ticker) => ticker && known.indexOf(ticker) < 0);
  if (unknown.length) throw new Error(`TICKERS: ${unknown.join(', ')} not in ${where}; nothing was fetched or written`);
}

/**
 * The index rows without stale catalog-only rows: a row with no published data whose ticker the live catalog no longer lists
 * (an earlier mistyped TICKERS entry, a fund withdrawn before launch). Rows with data always stay; nothing is dropped when the
 * live catalog could not be read (`live` null).
 */
export function withoutStalePlaceholders<T extends FundSelectionRow>(rows: ReadonlyArray<T>, live: ReadonlyArray<string> | null): T[] {
  if (!live) return rows.slice();
  const listed = live.map((ticker) => String(ticker).trim().toUpperCase());
  return rows.filter((row) => Boolean(row.dataFile) || listed.indexOf(fundSelectionTicker(row)) >= 0);
}

/**
 * New funds of a run (open-items etfs Q28): `published` - first published in this run (the previous index had no row for it,
 * or only a catalog-only one), so a fund whose first read failed is announced when it finally succeeds; `pending` - new in the
 * catalog this run but not published yet. Nothing is reported on a first run (empty previous index).
 */
export function newFundsReport(previous: ReadonlyArray<FundSelectionRow>, next: ReadonlyArray<FundSelectionRow>): { published: string[]; pending: string[] } {
  const report = { published: [] as string[], pending: [] as string[] };
  if (!previous.length) return report;
  const before = new Map<string, boolean>();
  for (let i = 0; i < previous.length; i++) before.set(fundSelectionTicker(previous[i]), Boolean(previous[i].dataFile));
  for (let i = 0; i < next.length; i++) {
    const ticker = fundSelectionTicker(next[i]);
    if (!ticker || before.get(ticker)) continue;
    if (next[i].dataFile) report.published.push(ticker);
    else if (!before.has(ticker)) report.pending.push(ticker);
  }
  report.published.sort();
  report.pending.sort();
  return report;
}

/** The log and step-summary lines of a newFundsReport: `NEW FUNDS: A, B` and `NEW FUNDS (not published yet): C`; none when empty. */
export function newFundsLines(report: { published: ReadonlyArray<string>; pending: ReadonlyArray<string> }): string[] {
  const lines: string[] = [];
  if (report.published.length) lines.push(`NEW FUNDS: ${report.published.join(', ')}`);
  if (report.pending.length) lines.push(`NEW FUNDS (not published yet): ${report.pending.join(', ')}`);
  return lines;
}
// </fund-selection>

// <range-52w> shared block of .claude/tools/etfs/etf-std/range-52w.block.ts, applied by apply-block.ts: never edit it in one repo
export type Range52w = {
  week52Low: number | null; week52High: number | null; range52w: number | null; range52wClose: number | null; range52wAsOf: string | null;
  range52wSince: string | null; range52wBasis: string | null;
};

/**
 * The price columns of a history sheet, tried in this order: the market close first, NAV only when no market price is
 * published. A function, not a const: the block sits at the end of update-data.ts, after the top-level `await main()`.
 */
export function range52wColumns(): string[] {
  return ['Close', 'Market Price', 'NAV', 'NAV per Share'];
}

/** The split-adjusted 1Y range of one fund in ranges.json (price-ranges block) */
export type Range52wAdjusted = { asOf: string; close: number; low: number; high: number };

/** The 1Y window of `ticker` in a parsed ranges.json; null without the file, the entry or a full year of bars */
export function range52wAdjusted(doc: unknown, ticker: unknown): Range52wAdjusted | null {
  const file = doc && typeof doc === 'object' ? (doc as { windows?: unknown; ranges?: unknown }) : {};
  const at = Array.isArray(file.windows) ? file.windows.indexOf('1Y') : -1;
  const ranges = file.ranges && typeof file.ranges === 'object' ? (file.ranges as Record<string, unknown>) : {};
  const entry = typeof ticker === 'string' && Object.prototype.hasOwnProperty.call(ranges, ticker) ? (ranges[ticker] as Record<string, unknown> | null) : null;
  if (at < 0 || !entry || !Array.isArray(entry.low) || !Array.isArray(entry.high)) return null;
  const asOf = calendarIso(entry.asOf), close = entry.close, low: unknown = entry.low[at], high: unknown = entry.high[at];
  if (!asOf || typeof close !== 'number' || typeof low !== 'number' || typeof high !== 'number' || !(close > 0 && low > 0 && high >= low)) return null;
  return { asOf, close, low, high };
}

/** The seven `metrics` keys of the 52-week range, all null: a catalog-only row and a fund without history carry this. */
export function range52wEmpty(): Range52w {
  return { week52Low: null, week52High: null, range52w: null, range52wClose: null, range52wAsOf: null, range52wSince: null, range52wBasis: null };
}

/**
 * The 52-week range from the closes of a fund's published history sheet (owner, 2026-10-29: closes, not intraday highs and
 * lows; no extra requests). `headers` are the sheet headers, `rows` objects keyed by header or arrays in header order.
 * - Price column: the first of range52wColumns() with at least two numeric values (`$1,234.50` reads as 1234.5); the date
 *   column is `Date`, else `As Of`, else the first header. Dates go through calendarIso, so every published format works
 * - Window: the last dated close and every close up to 52 weeks (364 days) before it. `week52Low` and `week52High` are the
 *   lowest and highest close of the window, `range52w` the position of the last close between them in percent
 *   (0 = at the low, 100 = at the high, 2 decimals). The last close is part of the window, so it never falls outside;
 *   `range52wClose` and `range52wAsOf` are that close and its date (it can differ from the row's closePrice source)
 * - A fund with less than 52 weeks of history gets the range since its first published close, and `range52wSince` names
 *   that date (owner: "alternative" - the range since launch with a note); a full window has `range52wSince: null`
 * - `range52wBasis` names the column used. Fewer than two closes give range52wEmpty(); a flat window (high = low) keeps
 *   low and high but `range52w: null`, never a made-up 0 or 50
 * - Splits (review B-7, IWF 4 for 1 in October 2025): a provider history keeps the prices before a split as they were, so
 *   the window mixes two scales. `adjusted` is the split-adjusted 1Y range of ranges.json (range52wAdjusted); it is asked
 *   only when two neighbour closes of the window differ 1.4 times or more. The same low and high there (within 1.2 times):
 *   a real price move, the history stays. Else its close is on the scale of the last close and at most 14 days away: the
 *   whole range, close and date come from it (basis `Close`). Else (no entry, a fund under a year old, or on the split day
 *   an entry from before the split): a jump of more than 3 times leaves the days on the scale of the last close
 *   (onOneScale, review B-21) and `range52wSince` names the first of them; a jump of 1.8 times or more that is still there
 *   (a split of 2 for 1 and up) makes low, high and position null, never a mix, and the close and its date stay; a
 *   smaller one is left as a real move (young leveraged funds)
 */
export function range52wMetrics(headers: string[], rows: unknown[], adjusted?: Range52wAdjusted | null): Range52w {
  const list = Array.isArray(headers) ? headers.map((h) => String(h)) : [];
  const dateHeader = list.indexOf('Date') >= 0 ? 'Date' : list.indexOf('As Of') >= 0 ? 'As Of' : list[0];
  const cell = (row: unknown, header: string): unknown => {
    if (Array.isArray(row)) return row[list.indexOf(header)];
    return row && typeof row === 'object' ? (row as Record<string, unknown>)[header] : undefined;
  };
  const price = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
    const text = String(value === null || value === undefined ? '' : value).replace(/[$,\s]/g, '');
    if (!/^\d+(\.\d+)?$/.test(text)) return null;
    const number = Number(text);
    return number > 0 ? number : null;
  };
  const all = Array.isArray(rows) ? rows : [], columns = range52wColumns();
  for (let c = 0; c < columns.length; c++) {
    const column = columns[c];
    if (list.indexOf(column) < 0 || !dateHeader) continue;
    const points: Array<{ date: string; close: number }> = [];
    for (let i = 0; i < all.length; i++) {
      const date = calendarIso(cell(all[i], dateHeader)), close = price(cell(all[i], column));
      if (date && close !== null) points.push({ date, close });
    }
    if (points.length < 2) continue;
    points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const last = points[points.length - 1];
    const end = Date.UTC(Number(last.date.slice(0, 4)), Number(last.date.slice(5, 7)) - 1, Number(last.date.slice(8, 10)));
    const start = new Date(end - 364 * 86400000).toISOString().slice(0, 10);
    let window = points.filter((p) => p.date >= start);
    if (window.length < 2) continue;
    let low = 0, high = 0, jump = 1, since = points[0].date > start ? points[0].date : null;
    const round = (value: number, digits: number): number => Number(value.toFixed(digits));
    const apart = (a: number, b: number): number => Math.max(a, b) / Math.min(a, b);
    const measure = (): void => {
      low = high = window[0].close;
      jump = 1;
      for (let i = 1; i < window.length; i++) {
        low = Math.min(low, window[i].close); high = Math.max(high, window[i].close);
        jump = Math.max(jump, apart(window[i].close, window[i - 1].close));
      }
    };
    measure();
    if (jump >= 1.4 && !(adjusted && apart(low, adjusted.low) < 1.2 && apart(high, adjusted.high) < 1.2)) {
      const usable = adjusted && apart(last.close, adjusted.close) < 1.2 && Math.abs(Date.parse(`${adjusted.asOf}T00:00:00Z`) - end) <= 14 * 86400000 ? adjusted : null;
      const kept = !usable && jump > 3 ? onOneScale(points) : [];
      if (kept.length > 1) {
        window = kept.filter((p) => p.date >= start);
        since = kept[0].date > start ? kept[0].date : null;
        measure();
      }
      if (!usable && jump >= 1.8) return { ...range52wEmpty(), range52wClose: round(last.close, 4), range52wAsOf: last.date, range52wBasis: column };
      if (usable) return {
        week52Low: usable.low, week52High: usable.high,
        range52w: usable.high > usable.low ? round(((usable.close - usable.low) / (usable.high - usable.low)) * 100, 2) : null,
        range52wClose: usable.close, range52wAsOf: usable.asOf, range52wSince: null, range52wBasis: 'Close',
      };
    }
    return {
      week52Low: round(low, 4), week52High: round(high, 4),
      range52w: high > low ? round(((last.close - low) / (high - low)) * 100, 2) : null, range52wClose: round(last.close, 4), range52wAsOf: last.date,
      range52wSince: since,
      range52wBasis: column,
    };
  }
  return range52wEmpty();
}
/**
 * The index rows with the five 52-week keys in every `metrics`, computed from each fund's published history pages
 * (`funds/<T>/history/*.json` under `feedRoot`, the folder of index.json). Call it on the final rows right before
 * index.json is written: updated, unchanged and kept funds all get the range of the history they publish, a row without
 * `dataFile` or without history pages gets range52wEmpty(). A row without a `metrics` object is left as it is. The seven
 * keys go in front of `returnsBasis` and `performanceAsOf`, so those two stay the last keys of `metrics`. The published
 * ranges.json of `feedRoot` (written by the run before, writePriceRanges comes later) settles a split inside the window.
 */
export async function withRange52w<T>(feedRoot: URL | string, funds: T[]): Promise<T[]> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href); // global URL, also with older @types/node (Amplify)
  const adjusted: unknown = await fs.readFile(new URL('ranges.json', root), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
  const out: T[] = [];
  for (const fund of Array.isArray(funds) ? funds : []) {
    const row = fund as unknown as Record<string, unknown>;
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(fund); continue; }
    let range = range52wEmpty();
    const dataFile = typeof row.dataFile === 'string' ? row.dataFile : '';
    if (dataFile) {
      const dir = new URL(`${dataFile.replace(/^\.\//, '').replace(/[^/]*$/, '')}history/`, root);
      const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /\.json$/.test(name)).sort();
      let headers: string[] = [];
      const rows: unknown[] = [];
      for (const name of names) {
        const page = await fs.readFile(new URL(name, dir), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
        if (!page || !Array.isArray(page.rows)) continue;
        if (!headers.length && Array.isArray(page.headers)) headers = page.headers;
        for (const item of page.rows) rows.push(item);
      }
      range = range52wMetrics(headers, rows, range52wAdjusted(adjusted, row.ticker));
    }
    // the range keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    for (const key of Object.keys(old)) if (tail.indexOf(key) < 0 && !(key in range)) metrics[key] = old[key];
    Object.assign(metrics, range);
    for (const key of tail) if (key in old) metrics[key] = old[key];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </range-52w>

// <swing> shared block of .claude/tools/etfs/etf-std/swing.block.ts, applied by apply-block.ts: never edit it in one repo
// The formulas are those of investments/Stocks/scripts/metrics/swing.ts (screener plan 1.5 and 1.6), rewritten without
// top-level consts: the block sits after the top-level `await main()` of update-data.ts, so a const would not exist yet
// while main() runs. etf-std/blocks.test.ts runs both on one price set and expects identical output.
export type SwingDay = { date: string; close: number };

export type SwingMetrics = {
  athPrice: number | null; // highest close of the series
  athDate: string | null; // date of that close (the earliest one on a tie)
  athBasis: string | null; // which history the ATH covers: `daily closes since <first date>`
  pctFromAth: number | null; // (price / athPrice - 1) × 100
  volatility1y: number | null; // sample stdev of the last 252 daily log returns × √252 × 100
  sigmaFromMean60d: number | null; // (price - mean of the last 60 closes) / sample stdev of those closes
  high60d: number | null; // highest of the last 60 closes
  low60d: number | null; // lowest of the last 60 closes
};

/** The nine swing keys of an index row's `metrics`: pctFrom52wHigh plus SwingMetrics */
export type SwingRow = { pctFrom52wHigh: number | null } & SwingMetrics;

/** Sessions in a trading year: volatility1y uses this many daily returns (one more close) */
export function swingYearSessions(): number {
  return 252;
}

/** Closes behind sigmaFromMean60d, high60d and low60d */
export function swingWindow(): number {
  return 60;
}

function swingRoundTo(value: number, digits: number): number | null {
  if (!Number.isFinite(value)) return null;
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function swingIsPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Sample standard deviation (n - 1); null below 2 values or when every value is equal */
export function sampleStdev(values: number[]): number | null {
  if (values.length < 2) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  const mean = sum / values.length;
  let squares = 0;
  for (let i = 0; i < values.length; i += 1) squares += (values[i] - mean) * (values[i] - mean);
  const sd = Math.sqrt(squares / (values.length - 1));
  return sd > 0 && Number.isFinite(sd) ? sd : null;
}

/** (price / reference - 1) × 100, 2 decimals; null when a value is missing or not positive */
export function pctFrom(price: unknown, reference: unknown): number | null {
  return swingIsPositive(price) && swingIsPositive(reference) ? swingRoundTo((price / reference - 1) * 100, 2) : null;
}

/** pctFrom52wHigh = (price / week52High - 1) × 100 */
export function pctFrom52wHigh(price: unknown, week52High: unknown): number | null {
  return pctFrom(price, week52High);
}

/** Highest close and its first date; null for an empty series */
export function allTimeHigh(days: SwingDay[]): { price: number; date: string } | null {
  let best: SwingDay | null = null;
  for (let i = 0; i < days.length; i += 1) if (swingIsPositive(days[i].close) && (!best || days[i].close > best.close)) best = days[i];
  return best ? { price: best.close, date: best.date } : null;
}

/** Annualized volatility in percent from the last 252 daily log returns (253 closes); null with fewer closes */
export function volatility1y(closes: number[]): number | null {
  const sessions = swingYearSessions();
  if (closes.length < sessions + 1) return null;
  const tail = closes.slice(closes.length - sessions - 1);
  const returns: number[] = [];
  for (let i = 1; i < tail.length; i += 1) {
    if (!swingIsPositive(tail[i]) || !swingIsPositive(tail[i - 1])) return null;
    returns.push(Math.log(tail[i] / tail[i - 1]));
  }
  const sd = sampleStdev(returns);
  return sd === null ? null : swingRoundTo(sd * Math.sqrt(sessions) * 100, 2);
}

/** Distance of the price from the mean of the last 60 closes in sample standard deviations; null with fewer closes or no spread */
export function sigmaFromMean(price: unknown, closes: number[], window?: number): number | null {
  const size = window === undefined ? swingWindow() : window;
  if (!swingIsPositive(price) || closes.length < size) return null;
  const tail = closes.slice(closes.length - size);
  const sd = sampleStdev(tail);
  if (sd === null) return null;
  let sum = 0;
  for (let i = 0; i < tail.length; i += 1) sum += tail[i];
  return swingRoundTo((price - sum / tail.length) / sd, 2);
}

/** Every swing metric of one security. `price` is the last price (the last close when the quote has none) */
export function swingMetrics(days: SwingDay[], price: unknown): SwingMetrics {
  const closes = days.map((d) => d.close);
  const ath = allTimeHigh(days);
  const size = swingWindow();
  const tail = closes.length >= size ? closes.slice(closes.length - size) : [];
  return {
    athPrice: ath ? swingRoundTo(ath.price, 4) : null,
    athDate: ath ? ath.date : null,
    athBasis: ath ? `daily closes since ${days[0].date}` : null,
    pctFromAth: ath ? pctFrom(price, ath.price) : null,
    volatility1y: volatility1y(closes),
    sigmaFromMean60d: sigmaFromMean(price, closes),
    high60d: tail.length ? swingRoundTo(Math.max.apply(null, tail), 4) : null,
    low60d: tail.length ? swingRoundTo(Math.min.apply(null, tail), 4) : null,
  };
}

/** The nine swing keys, all null: a catalog-only row, a fund without a close series and a too short series carry this. */
export function swingEmpty(): SwingRow {
  return { pctFrom52wHigh: null, athPrice: null, athDate: null, athBasis: null, pctFromAth: null, volatility1y: null, sigmaFromMean60d: null, high60d: null, low60d: null };
}

/**
 * The days on the price scale of the last one, in date order (review B-21): Yahoo leaves some old prices unadjusted for a
 * split (Amplify TACK: 308.46 on 2026-04-17, 30.77 on 2026-04-20) and serves bad days (Tema CANC: 3.64 and 3.04, then
 * 24.71). Two neighbour closes more than 3 times apart are a change of scale, read from the last day back:
 * - prices that are back within 31 days are bad days: only those days go (VanEck HAP: 31.77, 7.73, 31.71)
 * - prices that do not come back are another scale: every day before the jump goes
 * - February 5 and 6 2018 stay: the inverse volatility funds really lost over 80% (ProShares SVXY)
 * - a gap of more than 31 days without prices is no jump, whatever the two closes are
 * Checked on 2026-12-24 on the Yahoo chart of all 2,733 funds: it changes XDEF, TACK, IBCA and CANC, each on a wrong price
 */
export function onOneScale<T extends { date: string; close: number }>(days: T[]): T[] {
  const list = (Array.isArray(days) ? days : []).filter((d) => d && typeof d.date === 'string' && swingIsPositive(d.close));
  list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const kept: T[] = [];
  let next: T | null = null, away = false;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const day = list[i];
    if (next) {
      const real = next.date === '2018-02-05' || next.date === '2018-02-06';
      const late = Date.parse(`${next.date}T00:00:00Z`) - Date.parse(`${day.date}T00:00:00Z`) > 31 * 86400000;
      if (away && late) break;
      const far = !real && !late && Math.max(day.close, next.close) / Math.min(day.close, next.close) > 3;
      away = far;
      if (far) continue;
    }
    kept.push(day);
    next = day;
  }
  return kept.reverse();
}

/** False when onOneScale cut more than 31 days off the start: a return since the first kept day is not one since inception */
export function scaleReachesStart(days: Array<{ date: string }>, kept: Array<{ date: string }>): boolean {
  return days.length > 0 && kept.length > 0 && Date.parse(`${kept[0].date}T00:00:00Z`) - Date.parse(`${days[0].date}T00:00:00Z`) <= 31 * 86400000;
}

/** Sorted by date, one close per date (the last one read wins), positive closes only. */
function swingSorted(days: SwingDay[]): SwingDay[] {
  const byDate: Record<string, number> = {};
  const dates: string[] = [];
  for (let i = 0; i < days.length; i += 1) {
    const day = days[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || !swingIsPositive(day.close)) continue;
    if (!(day.date in byDate)) dates.push(day.date);
    byDate[day.date] = day.close;
  }
  dates.sort();
  return dates.map((date) => ({ date, close: byDate[date] }));
}

/**
 * The swing keys of one fund from its daily closes (any order). The price is the last close: every brand reads the same
 * kind of series, so a rerun on the same closes publishes the same values. pctFrom52wHigh compares it with the highest
 * close of the last 52 weeks (364 days up to the last close, the window of the range-52w block) of the same series.
 * Only the days on the price scale of the last close count (onOneScale), `athBasis` names the first of them.
 */
export function swingRow(days: SwingDay[]): SwingRow {
  const sorted = onOneScale(swingSorted(days));
  if (!sorted.length) return swingEmpty();
  const last = sorted[sorted.length - 1];
  const end = Date.UTC(Number(last.date.slice(0, 4)), Number(last.date.slice(5, 7)) - 1, Number(last.date.slice(8, 10)));
  const start = new Date(end - 364 * 86400000).toISOString().slice(0, 10);
  let high = 0;
  for (let i = 0; i < sorted.length; i += 1) if (sorted[i].date >= start && sorted[i].close > high) high = sorted[i].close;
  const metrics = swingMetrics(sorted, last.close);
  return {
    pctFrom52wHigh: pctFrom52wHigh(last.close, high), athPrice: metrics.athPrice, athDate: metrics.athDate, athBasis: metrics.athBasis, pctFromAth: metrics.pctFromAth,
    volatility1y: metrics.volatility1y, sigmaFromMean60d: metrics.sigmaFromMean60d, high60d: metrics.high60d, low60d: metrics.low60d,
  };
}

/**
 * The daily closes of a published history sheet: the `Close` column only (the split-adjusted, not dividend-adjusted Yahoo
 * close the history brands publish), the date column `Date`, else `As Of`, else the first header, read with calendarIso.
 * `rows` are objects keyed by header or arrays in header order. No `Close` column gives an empty list: NAV and issuer
 * market prices are not split-adjusted, those brands read the Yahoo chart instead (swingDaysFromChart).
 */
export function swingDaysFromHistory(headers: string[], rows: unknown[]): SwingDay[] {
  const list = Array.isArray(headers) ? headers.map((h) => String(h)) : [];
  if (list.indexOf('Close') < 0) return [];
  const dateHeader = list.indexOf('Date') >= 0 ? 'Date' : list.indexOf('As Of') >= 0 ? 'As Of' : list[0];
  const cell = (row: unknown, header: string): unknown => {
    if (Array.isArray(row)) return row[list.indexOf(header)];
    return row && typeof row === 'object' ? (row as Record<string, unknown>)[header] : undefined;
  };
  const out: SwingDay[] = [];
  const all = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < all.length; i += 1) {
    const raw = cell(all[i], 'Close');
    const text = typeof raw === 'number' ? String(raw) : String(raw === null || raw === undefined ? '' : raw).replace(/[$,\s]/g, '');
    const date = calendarIso(cell(all[i], dateHeader));
    if (!date || !/^\d+(\.\d+)?(e[-+]?\d+)?$/i.test(text)) continue;
    const close = Number(text);
    if (close > 0) out.push({ date, close });
  }
  return out;
}

/**
 * The daily closes of a Yahoo chart answer (swingChartUrl): `indicators.quote[0].close`, which Yahoo adjusts for splits
 * and not for dividends, dated by the UTC day of the timestamp (as in Stocks). Null when the answer has no result (unknown
 * ticker, error payload, not JSON) or bars other than daily (`meta.dataGranularity` not `1d`); missing closes are skipped.
 */
export function swingDaysFromChart(payload: unknown): SwingDay[] | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  const indicators = result.indicators as { quote?: Array<{ close?: unknown[] }> } | undefined;
  const quote = indicators && Array.isArray(indicators.quote) && indicators.quote[0] ? indicators.quote[0] : {};
  const closes = Array.isArray(quote.close) ? quote.close : [];
  const out: SwingDay[] = [];
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i], close = closes[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || !swingIsPositive(close)) continue;
    out.push({ date: new Date(stamp * 1000).toISOString().slice(0, 10), close });
  }
  return out;
}

/**
 * The Yahoo chart request of one fund: the whole daily history since listing. Explicit period1=0 and period2 (tomorrow), never
 * `range=max`: Yahoo answers `range=max&interval=1d` with weekly bars for a long history. The answer also carries the dividend
 * events (`events=div%7Csplit`) for the dividends block, so a tap on the same request serves both blocks.
 */
export function swingChartUrl(ticker: string, nowMs?: number): string {
  const period2 = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000) + 86400;
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?period1=0&period2=${period2}&interval=1d&includePrePost=false&events=div%7Csplit`;
}

export type SwingOptions = {
  /**
   * Yahoo mode (brands whose history has no `Close` column): GETs swingChartUrl(ticker) through the brand's own fetch helper
   * (its timeouts, retries and headers) and returns the body text or parsed JSON. Without it the block reads the `Close`
   * column of the published history pages (history mode, no requests).
   */
  fetchChart?: (url: string, ticker: string) => Promise<unknown>;
  /** Yahoo mode: the tickers this run updated. Other rows keep their published swing keys. Default: every row with `dataFile` */
  tickers?: string[] | null;
  /** Yahoo mode: the previously published index rows; a fund whose chart failed or was not requested keeps their swing keys */
  previous?: unknown[] | null;
  /** Yahoo mode: parallel chart requests (the brand's CONCURRENCY), default 4 */
  concurrency?: number;
  /** Yahoo mode: one call per failed chart, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
};

/**
 * The index rows with the nine swing keys in every `metrics`. Call it on the final rows right after withRange52w, right
 * before index.json is written. The keys go in front of `returnsBasis` and `performanceAsOf`, which stay the last two keys.
 * - History mode (no `fetchChart`): from the `Close` column of each fund's published history pages
 *   (`funds/<T>/history/*.json` under `feedRoot`, the folder of index.json), so kept funds get the same values again
 * - Yahoo mode: from swingChartUrl for the funds of `tickers`; a failed or empty chart, a chart that starts more than 31
 *   days after the published `athBasis` date (a truncated `max` answer) and a fund not requested keep the swing keys
 *   published before (`previous`, else the row's own), so a failed source never changes a published fund
 * - A row without `dataFile` gets swingEmpty(); a row without a `metrics` object is left as it is
 */
export async function withSwing<T>(feedRoot: URL | string, funds: T[], options?: SwingOptions): Promise<T[]> {
  const opts: SwingOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const rows = list.map((fund) => fund as unknown as Record<string, unknown>);
  const keys = Object.keys(swingEmpty());
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const hasData = (row: Record<string, unknown>): boolean => !!row && typeof row === 'object' && !!row.metrics && typeof row.metrics === 'object' && typeof row.dataFile === 'string' && row.dataFile !== '';
  const published = (row: unknown): SwingRow | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    if (!metrics || typeof metrics !== 'object') return null;
    const out = swingEmpty() as unknown as Record<string, unknown>;
    for (let k = 0; k < keys.length; k += 1) {
      if (!(keys[k] in (metrics as Record<string, unknown>))) return null;
      out[keys[k]] = (metrics as Record<string, unknown>)[keys[k]];
    }
    return out as unknown as SwingRow;
  };
  const computed: Array<SwingRow | null> = rows.map(() => null);
  if (opts.fetchChart) {
    const fetchChart = opts.fetchChart;
    const before: Record<string, unknown> = {};
    const previous = Array.isArray(opts.previous) ? opts.previous : [];
    for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
    const wanted = Array.isArray(opts.tickers) ? opts.tickers.map((t) => String(t)) : null;
    const queue: number[] = [];
    for (let i = 0; i < rows.length; i += 1) if (hasData(rows[i]) && (!wanted || wanted.indexOf(tickerOf(rows[i])) >= 0)) queue.push(i);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        const index = queue[next];
        next += 1;
        const ticker = tickerOf(rows[index]);
        try {
          const days = swingDaysFromChart(await fetchChart(swingChartUrl(ticker), ticker));
          if (!days || !days.length) throw new Error('Yahoo chart returned no daily closes');
          if (days.length > 1 && onOneScale(days).length < 2) throw new Error('Yahoo chart has one close on the current price scale');
          const row = swingRow(days);
          // a truncated `max` answer (Yahoo served 2 bars on 2026-10-29) never shrinks the ATH history: a series that starts
          // more than 31 days after the published one is a failed source
          const old = published(before[ticker]) || published(rows[index]);
          const since = old && typeof old.athBasis === 'string' ? /(\d{4}-\d{2}-\d{2})$/.exec(old.athBasis) : null;
          const first = days[0].date;
          if (since && first && Date.parse(`${first}T00:00:00Z`) - Date.parse(`${since[1]}T00:00:00Z`) > 31 * 86400000) throw new Error(`Yahoo chart starts ${first}, after the published history since ${since[1]}`);
          computed[index] = row;
        } catch (error) {
          if (opts.onError) opts.onError(ticker, error);
        }
      }
    };
    const lanes = Math.max(1, Math.min(queue.length || 1, Math.floor(Number(opts.concurrency) || 4)));
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < lanes; i += 1) workers.push(worker());
    await Promise.all(workers);
    for (let i = 0; i < rows.length; i += 1) {
      if (computed[i] || !hasData(rows[i])) continue;
      computed[i] = published(before[tickerOf(rows[i])]) || published(rows[i]);
    }
  } else {
    const fs = await import('node:fs/promises');
    const { pathToFileURL } = await import('node:url');
    const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
    for (let i = 0; i < rows.length; i += 1) {
      if (!hasData(rows[i])) continue;
      const dir = new URL(`${String(rows[i].dataFile).replace(/^\.\//, '').replace(/[^/]*$/, '')}history/`, root);
      const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /\.json$/.test(name)).sort();
      let headers: string[] = [];
      const sheet: unknown[] = [];
      for (const name of names) {
        const page = await fs.readFile(new URL(name, dir), 'utf8').then((text) => JSON.parse(text)).catch(() => null);
        if (!page || !Array.isArray(page.rows)) continue;
        if (!headers.length && Array.isArray(page.headers)) headers = page.headers;
        for (const item of page.rows) sheet.push(item);
      }
      const days = swingDaysFromHistory(headers, sheet);
      // one close on the current price scale (a bad last day): the row keeps its published keys
      computed[i] = days.length > 1 && onOneScale(days).length < 2 ? published(rows[i]) : swingRow(days);
    }
  }
  const out: T[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(list[i]); continue; }
    const swing = (computed[i] || swingEmpty()) as unknown as Record<string, unknown>;
    // the swing keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    for (const key of Object.keys(old)) if (tail.indexOf(key) < 0 && keys.indexOf(key) < 0) metrics[key] = old[key];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = swing[keys[k]];
    for (const key of tail) if (key in old) metrics[key] = old[key];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </swing>

// <dividends> shared block of .claude/tools/etfs/etf-std/dividends.block.ts, applied by apply-block.ts: never edit it in one repo
// The formulas are those of investments/Stocks/scripts/update-data.ts `dividendMetrics` and scripts/metrics/dividends.ts
// `dividendHistory` and `forwardDividend` (since 2026-12-09: dividendRate = the last N regular payments, specials out, a cut at
// its new level; since 2026-12-24 a large payment of every year is in, review B-26), rewritten without top-level consts (the block sits after `await main()`). Two ETF differences: the listing
// year (year of `meta.firstTradeDate`) is dropped from the yearly sums, and the cut tolerance is 20% instead of 10% (also in the
// cut test of dividendForward).
// Source: the dividend events of the Yahoo daily chart (swingChartUrl, split adjusted), never the brand distributions.
// etf-std/blocks.test.ts runs this block and the Stocks functions on the same data and expects identical output.
export type DividendEvent = { date: string; amount: number };

/** A payment far above the `usual` one; yearly: as large about a year earlier too */
export type DividendSpecial = { date: string; amount: number; usual: number; yearly: boolean };

/** asOf: last daily bar; firstDay: first daily bar; listed: meta.firstTradeDate (null only in tests, then no year is dropped) */
export type DividendsChart = { asOf: string; firstDay: string; listed: string | null; events: DividendEvent[] };

/** The eight dividend keys of an index row's `metrics`, in key order */
export type DividendRow = {
  dividendRate: number | null; // the last N regular payments, specials out, a cut at its new level (dividendForward), 4 decimals
  dividendGrowth: number | null; // last complete calendar year against the year before, percent
  dividendGrowth3y: number | null; // yearly rate over 3 years, percent
  dividendGrowth5y: number | null; // yearly rate over 5 years, percent
  dividendStreak: number | null; // complete calendar years in a row with a higher sum than the base year
  dividendCut10y: boolean | null; // a confirmed cut in the last 10 complete calendar years
  paymentsPerYear: number | null; // the regular payments summed in dividendRate
  payFrequency: string | null; // weekly, monthly, quarterly, semiannual, annual or irregular (dividendPayFrequency)
};

/** A drop smaller than this share of the base year is ordinary fluctuation, not a cut (Stocks: 0.1) */
export function dividendCutTolerance(): number {
  return 0.2;
}

/** A year more than this factor above both neighbours is a special dividend or a shifted payment */
export function dividendSpikeFactor(): number {
  return 1.2;
}

/** Window of the cut flag in complete calendar years */
export function dividendCutWindowYears(): number {
  return 10;
}

/** Complete calendar years kept for the streak (plus the current partial year) */
export function dividendAnnualYears(): number {
  return 30;
}

/** The eight dividend keys, all null: a catalog-only row and a fund that never paid carry this */
export function dividendsEmpty(): DividendRow {
  return { dividendRate: null, dividendGrowth: null, dividendGrowth3y: null, dividendGrowth5y: null, dividendStreak: null, dividendCut10y: null, paymentsPerYear: null, payFrequency: null };
}

/** The first six keys: a row published before 2026-11-15 has only these, and still counts as published */
function dividendCoreKeys(): string[] {
  return ['dividendRate', 'dividendGrowth', 'dividendGrowth3y', 'dividendGrowth5y', 'dividendStreak', 'dividendCut10y'];
}

/** Calendar month index (year × 12 + month - 1) of an ISO date */
function dividendMonthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/**
 * Payments in the 365.25 days up to asOf and the payment frequency, first rule that matches:
 * no event in the window -> null; 40 events or more -> weekly; 11 calendar months or more, or the last 4 events of the whole
 * history in 4 consecutive calendar months with the newest in the window -> monthly; first bar less than 365 days before asOf
 * -> null (too young to tell); 3 to 5 months and 6 events or fewer -> quarterly; 2 months -> semiannual; 1 month -> annual;
 * else irregular. Months, not events, are counted: supplemental payments keep a monthly payer monthly, a December special
 * keeps a quarterly payer quarterly. `events` sorted by date (dividendsFromChart order)
 */
export function dividendPayFrequency(events: DividendEvent[], asOf: string, firstDay: string): { paymentsPerYear: number | null; payFrequency: string | null } {
  const list: DividendEvent[] = [];
  const all = Array.isArray(events) ? events : [];
  for (let i = 0; i < all.length; i += 1) {
    const event = all[i];
    if (event && typeof event.date === 'string' && typeof event.amount === 'number' && Number.isFinite(event.amount) && event.amount > 0) list.push(event);
  }
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const cutoff = new Date(asOfMs - 365.25 * 86400000).toISOString().slice(0, 10);
  const seen: Record<string, boolean> = {};
  let count = 0, months = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (!(list[i].date > cutoff)) continue;
    count += 1;
    const month = list[i].date.slice(0, 7);
    if (!seen[month]) { seen[month] = true; months += 1; }
  }
  if (!count) return { paymentsPerYear: null, payFrequency: null };
  let frequency: string | null;
  let lastFour = false;
  if (list.length >= 4 && list[list.length - 1].date > cutoff) {
    lastFour = true;
    for (let i = list.length - 3; i < list.length; i += 1) if (dividendMonthIndex(list[i].date) - dividendMonthIndex(list[i - 1].date) !== 1) lastFour = false;
  }
  const firstMs = Date.parse(`${firstDay}T00:00:00Z`);
  if (count >= 40) frequency = 'weekly';
  else if (months >= 11 || lastFour) frequency = 'monthly';
  else if (!Number.isFinite(firstMs) || asOfMs - firstMs < 365 * 86400000) frequency = null;
  else if (months >= 3 && months <= 5 && count <= 6) frequency = 'quarterly';
  else if (months === 2) frequency = 'semiannual';
  else if (months === 1) frequency = 'annual';
  else frequency = 'irregular';
  return { paymentsPerYear: count, payFrequency: frequency };
}

/** A payment above this factor times the median of the regular payments before it is a special dividend */
export function dividendSpecialFactor(): number {
  return 3;
}

/** The special test looks at up to this many regular payments before the event */
export function dividendSpecialLookback(): number {
  return 8;
}

/** Under this many regular payments before an event nothing is special */
export function dividendSpecialMinBase(): number {
  return 3;
}

/** Regular payments a year of a frequency (0 for irregular or unknown): the forward rate sums the payments of this many periods */
export function dividendPaymentsByFrequency(frequency: string | null): number {
  if (frequency === 'weekly') return 52;
  if (frequency === 'monthly') return 12;
  if (frequency === 'quarterly') return 4;
  if (frequency === 'semiannual') return 2;
  if (frequency === 'annual') return 1;
  return 0;
}

/** ISO date n calendar months before `iso`, the day clamped to the month's last day (Stocks scripts/metrics/ranges.ts minusMonths) */
export function dividendMinusMonths(iso: string, n: number): string {
  const parts = iso.split('-');
  const y = Number(parts[0]), m = Number(parts[1]), d = Number(parts[2]);
  const target = new Date(Date.UTC(y, m - 1 - n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function dividendDayMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function dividendByDate(a: DividendEvent, b: DividendEvent): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

/**
 * The payments split into regular ones and specials, both sorted by date (Stocks scripts/metrics/dividends.ts splitDividends).
 * A special is above dividendSpecialFactor() times `usual`, the median of the up to dividendSpecialLookback() regular payments
 * before it, and above that factor times the last regular payment, while neither neighbour event is above the first line too
 * (two in a row are a new level). Under dividendSpecialMinBase() regular payments before it nothing is special.
 * `yearly` (review B-26, 2026-12-24): a payment about a year earlier (within 31 days) was above that line too and at least the
 * special / the factor: a large payment of every December (VEA, VWO), counted in full by dividendForward, never a one-off
 */
export function dividendSplit(events: DividendEvent[]): { regular: DividendEvent[]; specials: DividendSpecial[] } {
  const list: DividendEvent[] = [];
  const all = Array.isArray(events) ? events : [];
  for (let i = 0; i < all.length; i += 1) {
    const event = all[i];
    if (event && typeof event.date === 'string' && typeof event.amount === 'number' && Number.isFinite(event.amount) && event.amount > 0) list.push(event);
  }
  list.sort(dividendByDate);
  const factor = dividendSpecialFactor();
  const regular: DividendEvent[] = [];
  const specials: DividendSpecial[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const event = list[i];
    const base = regular.slice(-dividendSpecialLookback()).map((e) => e.amount).sort((a, b) => a - b);
    if (base.length >= dividendSpecialMinBase()) {
      const mid = Math.floor(base.length / 2);
      const usual = base.length % 2 ? base[mid] : (base[mid - 1] + base[mid]) / 2;
      const above = (e: DividendEvent | undefined): boolean => !!e && e.amount > factor * usual;
      if (above(event) && event.amount > factor * regular[regular.length - 1].amount && !above(list[i - 1]) && !above(list[i + 1])) {
        const yearly = list.some((e) => Math.abs(dividendDayMs(event.date) - dividendDayMs(e.date) - 365.25 * 86400000) <= 31 * 86400000 && above(e) && event.amount <= factor * e.amount);
        specials.push({ date: event.date, amount: event.amount, usual, yearly });
        continue;
      }
    }
    regular.push(event);
  }
  return { regular, specials };
}

/**
 * The date the forward rate is counted at: asOf, or the last day a payment up to 31 days past the 12 calendar months was still
 * inside them while its successor (a payment about a year later, within 31 days) is not in the data yet (review B-26,
 * 2026-12-24: VEA pays most of the year on 2025-12-19 and the chart of 2026-12-24 has no December 2026). Without it the rate
 * falls for the days between the anniversary and the new payment. An irregular payer has no season to wait for, and
 * a payer silent for over 31 days more than its longest gap of the last year has stopped or skipped (ALIT, CVR): asOf
 */
export function dividendHeldAsOf(events: DividendEvent[], asOf: string, firstDay: string): string {
  const list = (Array.isArray(events) ? events : []).filter((e) => e && typeof e.date === 'string' && typeof e.amount === 'number' && Number.isFinite(e.amount) && e.amount > 0).sort(dividendByDate);
  const day = 86400000;
  const from = dividendMinusMonths(asOf, 12);
  const held = list.filter((e) => e.date <= from && dividendDayMs(from) - dividendDayMs(e.date) < 31 * day)[0];
  if (!held || dividendDayMs(list[list.length - 1].date) - dividendDayMs(held.date) >= (365.25 - 31) * day) return asOf;
  if (dividendPayFrequency(list, asOf, firstDay).payFrequency === 'irregular') return asOf;
  const last = dividendDayMs(list[list.length - 1].date);
  let gap = 0;
  for (let i = 1; i < list.length; i += 1) if (last - dividendDayMs(list[i].date) < (365.25 + 31) * day) gap = Math.max(gap, dividendDayMs(list[i].date) - dividendDayMs(list[i - 1].date));
  if (dividendDayMs(asOf) - last > gap + 31 * day) return asOf;
  return new Date(dividendDayMs(dividendMinusMonths(held.date, -12)) - day).toISOString().slice(0, 10);
}

/**
 * The yearly dividend per share behind dividendRate (Stocks scripts/metrics/dividends.ts forwardDividend, line by line; Q34 a,
 * 2026-12-09), from the regular payments: frequency from dividendPayFrequency of all payments, N by dividendPaymentsByFrequency;
 * a special with no regular payment within half a period counts as one of `usual`; while the newest regular payment is within
 * 1.5 periods of asOf the payments of the last N periods counted back from it (dates after newest - (N - 0.5) periods, never
 * before the 12 calendar months), and for quarterly and slower payers a cut (more than `tolerance` below the payment before it
 * and the same-season one a year earlier, every later payment still below its year-ago one) caps the older payments of the
 * window at the cut amount, except one above dividendSpecialFactor() times the payment before it whose year-ago payment was that
 * large too (VEA 2024-12 0.713 after 0.144, 2025-12 1.04 after 0.287: its December is large every year). A quarterly or
 * semiannual payer has such a cut only when it was steady: none of the last 3 years dipped (lower than both neighbours: more than
 * `tolerance` below the smaller one for a quarterly payer, below the larger one for a semiannual payer), and for a semiannual one
 * the payment before has a year-ago one: the small December of EZU (0.035
 * after 1.231, 0.326 after 1.043 two years earlier) says nothing about its June, the April of IBIE (0.062, then 0.670, 0.100)
 * nothing about its July (2026-12-25). An uneven payer has a cut only at a new level: its last two or more payments are all more
 * than `tolerance` below every payment of the 3 years before them (TACK 0.131, 0.096 after 0.68 to 1.61), the first of them is
 * the cut. Else (irregular, young, stopped) the regular payments in the exclusive 12 calendar months. The yearly
 * specials of the exclusive 12 calendar months come on top in full (less the `usual` already counted for one in place of a
 * regular payment), only the newer of two a year apart; the cut test never sees them. All of it is counted at dividendHeldAsOf
 */
export function dividendForward(events: DividendEvent[], lastDay: string, firstDay: string, tolerance?: number): { rate: number; paymentsPerYear: number | null; payFrequency: string | null } {
  const cutTolerance = tolerance === undefined ? dividendCutTolerance() : tolerance;
  const asOf = dividendHeldAsOf(events, lastDay, firstDay);
  const day = 86400000;
  const split = dividendSplit(events);
  const frequency = dividendPayFrequency(Array.isArray(events) ? events.slice().sort(dividendByDate) : [], asOf, firstDay).payFrequency;
  const n = dividendPaymentsByFrequency(frequency);
  const period = n ? (365.25 / n) * day : 0;
  const regular = split.regular.slice();
  const filled: Record<string, boolean> = {};
  if (n) {
    for (let s = 0; s < split.specials.length; s += 1) {
      const special = split.specials[s];
      let near = false;
      for (let i = 0; i < split.regular.length; i += 1) if (Math.abs(dividendDayMs(split.regular[i].date) - dividendDayMs(special.date)) <= period / 2) near = true;
      if (!near) { regular.push({ date: special.date, amount: special.usual }); filled[special.date] = true; }
    }
    regular.sort(dividendByDate);
  }
  const from = dividendMinusMonths(asOf, 12);
  const withYearly = (sum: number, counted: DividendEvent[]): { rate: number; paymentsPerYear: number | null; payFrequency: string | null } => {
    let rate = sum, count = counted.length;
    const yearly = split.specials.filter((e) => e.yearly && e.date > from && (!filled[e.date] || counted.some((c) => c.date === e.date)));
    for (let i = 0; i < yearly.length; i += 1) {
      if (yearly.some((e) => dividendDayMs(e.date) - dividendDayMs(yearly[i].date) > 300 * day)) continue;
      rate += yearly[i].amount - (filled[yearly[i].date] ? yearly[i].usual : 0);
      if (!filled[yearly[i].date]) count += 1;
    }
    return { rate, paymentsPerYear: count || null, payFrequency: frequency };
  };
  const newest = regular[regular.length - 1];
  if (n && newest && dividendDayMs(asOf) - dividendDayMs(newest.date) <= 1.5 * period) {
    const start = Math.max(dividendDayMs(newest.date) - (n - 0.5) * period, dividendDayMs(from));
    let first = regular.length - 1;
    while (first > 0 && dividendDayMs(regular[first - 1].date) > start) first -= 1;
    let cut = -1;
    if (n <= 4) {
      const below = (amount: number, base: number): boolean => amount < (1 - cutTolerance) * base - 1e-9;
      const paired = (i: number): boolean => i - n >= 0 && Math.abs(dividendDayMs(regular[i].date) - dividendDayMs(regular[i - n].date) - 365.25 * day) <= period / 2;
      const lower = (i: number): boolean => paired(i) && below(regular[i].amount, regular[i - n].amount);
      const dip = (i: number): boolean => regular[i].amount < Math.min(regular[i - 1].amount, regular[i + 1].amount) && below(regular[i].amount, (n === 4 ? Math.min : Math.max)(regular[i - 1].amount, regular[i + 1].amount));
      const steady = (i: number): boolean => {
        if (n === 1) return true;
        for (let j = Math.max(1, i - 3 * n + 1); j < i - 1; j += 1) if (dip(j)) return false;
        return n === 4 || paired(i - 1);
      };
      const level = (): number => {
        for (let j = regular.length - 2; j >= first && paired(j); j -= 1) {
          let low = Infinity, high = 0;
          for (let k = Math.max(0, j - 3 * n); k < j; k += 1) low = Math.min(low, regular[k].amount);
          for (let k = j; k < regular.length; k += 1) high = Math.max(high, regular[k].amount);
          if (below(high, low)) return j;
        }
        return -1;
      };
      for (let i = regular.length - 1; i >= first && i >= 1; i -= 1) {
        if (filled[regular[i].date]) continue;
        if (!lower(i)) break;
        if (below(regular[i].amount, regular[i - 1].amount)) { cut = steady(i) ? i : level(); break; }
      }
    }
    let rate = 0;
    const jump = (i: number): boolean => i >= 1 && regular[i].amount > dividendSpecialFactor() * regular[i - 1].amount;
    const seasonal = (i: number): boolean => jump(i) && jump(i - n) && Math.abs(dividendDayMs(regular[i].date) - dividendDayMs(regular[i - n].date) - 365.25 * day) <= period / 2;
    for (let i = first; i < regular.length; i += 1) rate += i < cut && !seasonal(i) ? Math.min(regular[i].amount, regular[cut].amount) : regular[i].amount;
    return withYearly(rate, regular.slice(first));
  }
  const recent = regular.filter((e) => e.date > from);
  return withYearly(recent.reduce((sum, e) => sum + e.amount, 0), recent);
}

function dividendRoundTo(value: number, digits: number): number | null {
  if (!Number.isFinite(value)) return null;
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function dividendIsoDay(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** Unrounded sums by calendar year, years after `listedYear` only; `years` newest first */
function dividendYearSums(events: DividendEvent[], listedYear?: number | null): { years: number[]; sums: Record<number, number> } {
  const sums: Record<number, number> = {};
  const years: number[] = [];
  const list = Array.isArray(events) ? events : [];
  for (let i = 0; i < list.length; i += 1) {
    const event = list[i];
    if (!event || typeof event.date !== 'string' || typeof event.amount !== 'number' || !Number.isFinite(event.amount) || event.amount <= 0) continue;
    const year = Number(event.date.slice(0, 4));
    if (!Number.isFinite(year)) continue;
    if (typeof listedYear === 'number' && Number.isFinite(listedYear) && year <= listedYear) continue;
    if (!(year in sums)) { sums[year] = 0; years.push(year); }
    sums[year] += event.amount;
  }
  years.sort((a, b) => b - a);
  return { years, sums };
}

/**
 * The Yahoo daily chart answer (text or parsed JSON) as dividend events. Null (a failed source) when there is no result, the
 * bars are not daily, there is no finite timestamp, `meta.firstTradeDate` is missing (completeness unproven) or the first bar
 * is more than 31 days after it (a truncated answer). Missing `events.dividends` is an honest empty list
 */
export function dividendsFromChart(payload: unknown): DividendsChart | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  let first = Infinity, last = -Infinity;
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp)) continue;
    if (stamp < first) first = stamp;
    if (stamp > last) last = stamp;
  }
  if (first === Infinity) return null;
  const listed = meta.firstTradeDate;
  if (typeof listed !== 'number' || !Number.isFinite(listed)) return null;
  if (first - listed > 31 * 86400) return null;
  const events: DividendEvent[] = [];
  const raw = result.events && typeof result.events === 'object' ? (result.events as Record<string, unknown>).dividends : null;
  if (raw && typeof raw === 'object') {
    const keys = Object.keys(raw);
    for (let i = 0; i < keys.length; i += 1) {
      const item = (raw as Record<string, unknown>)[keys[i]];
      if (!item || typeof item !== 'object') continue;
      const amount = (item as Record<string, unknown>).amount, when = (item as Record<string, unknown>).date;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) continue;
      const seconds = typeof when === 'number' && Number.isFinite(when) ? when : Number(keys[i]);
      if (!Number.isFinite(seconds)) continue;
      events.push({ date: dividendIsoDay(seconds), amount });
    }
  }
  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { asOf: dividendIsoDay(last), firstDay: dividendIsoDay(first), listed: dividendIsoDay(listed), events };
}

/** Calendar-year sums newest first, years after the listing year and within the last 30 complete years, 4 decimals (the current partial year included) */
export function dividendAnnual(events: DividendEvent[], asOf: string, listedYear?: number | null): Array<{ year: number; dps: number }> {
  const complete = Number(String(asOf).slice(0, 4)) - 1;
  const totals = dividendYearSums(events, listedYear);
  const out: Array<{ year: number; dps: number }> = [];
  for (let i = 0; i < totals.years.length; i += 1) {
    const year = totals.years[i];
    if (year > complete - dividendAnnualYears()) out.push({ year, dps: dividendRoundTo(totals.sums[year], 4) || 0 });
  }
  return out;
}

/**
 * Streak of yearly increases and the 10-year cut flag (Stocks scripts/metrics/dividends.ts, line by line): a year is compared
 * with its base (the year before, or the year before a spike), a cut is a drop of more than `tolerance` that the next complete
 * year does not recover, a year without payment after a paying year is a cut, years before the first payment are unknown
 */
export function dividendHistory(annual: Array<{ year: number; dps: number }>, asOf: string, tolerance?: number): { dividendStreak: number | null; dividendCut10y: boolean | null } {
  const cutTolerance = tolerance === undefined ? dividendCutTolerance() : tolerance;
  const spike = dividendSpikeFactor();
  const none = { dividendStreak: null, dividendCut10y: null };
  const lastYear = Number(String(asOf).slice(0, 4));
  if (!Number.isFinite(lastYear) || !annual.length) return none;
  const complete = lastYear - 1; // the current calendar year is partial
  const byYear: Record<number, number> = {};
  let first = Infinity;
  annual.forEach((a) => {
    if (!Number.isFinite(a.year) || !Number.isFinite(a.dps) || a.dps <= 0 || a.year > complete) return;
    byYear[a.year] = (byYear[a.year] === undefined ? 0 : byYear[a.year]) + a.dps;
    first = Math.min(first, a.year);
  });
  if (first === Infinity) return none;
  /** dps of a year, 0 for a year without payments after the first one, null before it */
  const dps = (y: number): number | null => (y < first ? null : byYear[y] === undefined ? 0 : byYear[y]);
  const base = (y: number): number | null => {
    const prev = dps(y - 1), before = dps(y - 2), cur = dps(y);
    if (prev === null) return null;
    if (before !== null && before > 0 && cur !== null && prev > spike * before && prev > spike * cur) return before;
    return prev;
  };
  const isCut = (y: number): boolean => {
    const b = base(y), cur = dps(y);
    if (b === null || cur === null || b <= 0 || cur >= (1 - cutTolerance) * b) return false;
    const next = y < complete ? dps(y + 1) : null;
    return next === null || next < (1 - cutTolerance) * b;
  };
  let paidInWindow = false;
  let cut = false;
  for (let y = complete - dividendCutWindowYears() + 1; y <= complete; y += 1) {
    const now = dps(y), prev = dps(y - 1);
    if ((now === null ? 0 : now) > 0 || (prev === null ? 0 : prev) > 0) paidInWindow = true;
    if (isCut(y)) cut = true;
  }
  let streak: number | null = null;
  const last = dps(complete);
  if ((last === null ? 0 : last) > 0) {
    streak = 0;
    for (let y = complete; ; y -= 1) {
      const b = base(y), cur = dps(y);
      if (b === null || cur === null || !(b > 0) || !(cur > b)) break;
      streak += 1;
    }
  }
  return { dividendStreak: streak, dividendCut10y: paidInWindow ? cut : null };
}

/**
 * The chart of one fund with `listed` set to the day the listing year rule works from: the earlier of meta.firstTradeDate and
 * the first bar. When that day is in the first five days of January and a date the provider knows (`inceptionDate`,
 * `inceptionDateFundPage`) is in an earlier calendar year, the fund traded before and the year is complete, so it is kept.
 * A fund converted or moved mid-year still loses that year: the chart has only a part of it
 */
export function dividendListedChart(chart: DividendsChart, row: unknown): DividendsChart {
  if (!chart.listed) return chart;
  const day = chart.firstDay && chart.firstDay < chart.listed ? chart.firstDay : chart.listed;
  const year = Number(day.slice(0, 4));
  const source = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
  // the date is ISO in two brands and text such as `Dec 31 2018` in the others: only its year is read
  const older = [source.inceptionDate, source.inceptionDateFundPage].some((known) => {
    const match = typeof known === 'string' ? /\b(?:19|20)\d{2}\b/.exec(known) : null;
    return match !== null && Number(match[0]) < year;
  });
  return { ...chart, listed: older && day.slice(5) <= '01-05' ? `${year - 1}-12-31` : day };
}

/** The eight keys of one fund from its chart: no wall clock, so a rerun on the same answer gives the same values */
export function dividendRow(chart: DividendsChart, tolerance?: number): DividendRow {
  const listedYear = chart.listed ? Number(chart.listed.slice(0, 4)) : null;
  const events = Array.isArray(chart.events) ? chart.events : [];
  const complete = Number(String(chart.asOf).slice(0, 4)) - 1; // the current calendar year is partial
  const totals = dividendYearSums(events, listedYear);
  const dps = (y: number): number | null => (y in totals.sums ? totals.sums[y] : null);
  const growth = (back: number): number | null => {
    const a = dps(complete), b = dps(complete - back);
    if (a === null || b === null || b <= 0) return null;
    return dividendRoundTo((back === 1 ? a / b - 1 : Math.pow(a / b, 1 / back) - 1) * 100, 2);
  };
  const history = dividendHistory(dividendAnnual(events, chart.asOf, listedYear), chart.asOf, tolerance);
  const payments = dividendForward(events, chart.asOf, chart.firstDay, tolerance);
  return {
    dividendRate: payments.rate > 0 ? dividendRoundTo(payments.rate, 4) : null,
    dividendGrowth: growth(1), dividendGrowth3y: growth(3), dividendGrowth5y: growth(5),
    dividendStreak: history.dividendStreak, dividendCut10y: history.dividendCut10y,
    paymentsPerYear: payments.paymentsPerYear, payFrequency: payments.payFrequency,
  };
}

/**
 * Wraps the brand fetch that withSwing uses (Yahoo-mode brands): every answer also fills `seen[ticker]` with its parsed
 * dividend events (null for an incomplete chart), the payload goes back untouched; a rejected fetch stores nothing
 */
export function dividendsTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, DividendsChart | null> } {
  const seen: Record<string, DividendsChart | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      seen[ticker] = dividendsFromChart(payload);
      return payload;
    },
  };
}

/** Own-request mode: the run stops taking new funds this long after it started (the soft deadline of every brand, etf-updater-contract) */
export function dividendSoftDeadlineMs(): number {
  return 25 * 60000;
}

/** Own-request mode: the requests get at least this long, also when the fund loop already reached the soft deadline (old fixed budget: 150 s) */
export function dividendMinBudgetMs(): number {
  return 60000;
}

/**
 * The published refresh date of each fund's Yahoo chart: `asOf` of its ranges.json entry, else of its candles.json entry (both
 * are written from the same request as the dividends in own-request mode); a fund in neither file is absent. A missing or
 * broken file counts as empty
 */
export async function dividendRefreshDates(feedRoot: URL | string): Promise<Record<string, string>> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const out: Record<string, string> = {};
  const files = [['ranges.json', 'ranges'], ['candles.json', 'candles']];
  for (let f = 0; f < files.length; f += 1) {
    const text = await fs.readFile(new URL(files[f][0], root), 'utf8').catch(() => '');
    let doc: unknown = null;
    try { doc = text ? JSON.parse(text) : null; } catch (_) { doc = null; }
    const entries = doc && typeof doc === 'object' ? (doc as Record<string, unknown>)[files[f][1]] : null;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const tickers = Object.keys(entries);
    for (let i = 0; i < tickers.length; i += 1) {
      const entry = (entries as Record<string, unknown>)[tickers[i]];
      const asOf = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).asOf : null;
      if (!(tickers[i] in out) && typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) out[tickers[i]] = asOf;
    }
  }
  return out;
}

/**
 * Own-request mode: the order of the requests, oldest refresh first (dividendRefreshDates; a fund without a date before every
 * dated one), equal dates in row order. A budget cut then leaves the most recently refreshed funds for the next run, so every
 * fund is reached within a few runs (review EB3: "dividend keys null first" put the non-paying funds in front of every run
 * and Goldman-Sachs read the same 77 of 200 funds run after run)
 */
export function dividendQueueOrder(tickers: string[], refreshed: Record<string, string>): number[] {
  const order: number[] = [];
  for (let i = 0; i < tickers.length; i += 1) order.push(i);
  const dateOf = (i: number): string => (Object.prototype.hasOwnProperty.call(refreshed, tickers[i]) ? refreshed[tickers[i]] : '');
  order.sort((a, b) => {
    const da = dateOf(a), db = dateOf(b);
    return da < db ? -1 : da > db ? 1 : a - b;
  });
  return order;
}

/**
 * The indicated yield in % (review B-20, 2026-12-24): the yearly regular payments per share (`dividendRate`) / the last close, both
 * from the same split adjusted Yahoo history, so one special or old payment is never multiplied by a frequency. A yearly payer
 * whose newest payment is not in that history yet (no rate, or a `held` one of dividendHeldAsOf): the brand's own latest payment,
 * as paid. Null without a close, without a payment in the 12 months before `feedDay` (the newest bar of the feed) or when the
 * fund's own last bar is older than that
 */
export function dividendIndicatedYield(row: Record<string, unknown>, feedDay: string, held?: boolean): number | null {
  const metrics = (row.metrics && typeof row.metrics === 'object' ? row.metrics : {}) as Record<string, unknown>;
  const close = metrics.range52wClose, asOf = calendarIso(metrics.range52wAsOf);
  if (typeof close !== 'number' || !Number.isFinite(close) || close <= 0 || !calendarIso(feedDay)) return null;
  const from = dividendMinusMonths(feedDay, 12);
  if (asOf && asOf <= from) return null;
  let rate = typeof metrics.dividendRate === 'number' && metrics.dividendRate > 0 ? metrics.dividendRate : null;
  const own = row.distributions && typeof row.distributions === 'object' ? row.distributions as Record<string, unknown> : null;
  if ((rate === null || held) && own &&/^(annual|yearly)/i.test(String(own.frequency || ''))) {
    const date = calendarIso(own.exDate), amount = Number(String(own.dividend === null || own.dividend === undefined ? '' : own.dividend).replace(/[$,\s]/g, ''));
    if (date && date > from && Number.isFinite(amount) && amount > 0) rate = amount;
  }
  return rate === null ? null : dividendRoundTo((rate / close) * 100, 2);
}

/** What stands behind an indicated yield; it starts with "indicated", which the brands map to the code of the basis */
export function dividendIndicatedKind(value: number | null): string {
  return value === null ? 'indicated yield not computable: no regular distribution in the last 12 months of the price history'
    : 'indicated yield computed by the updater: regular distributions of a year / last close (special and old distributions left out)';
}

/**
 * Puts the indicated yield into one published object (an index row, its `metrics`, a meta.json or its `yields`): the figure under
 * each name the brands use, its text, code and kind. Only a number is replaced. `official`: the fund has an official yield, so
 * only the separate indicated figure (ProShares, VanEck, SPDR) changes
 */
export function dividendSetIndicated(target: unknown, value: number | null, official: boolean): void {
  if (!target || typeof target !== 'object') return;
  const item = target as Record<string, unknown>;
  const before = item.dividendYield, effective = item.effectiveYield;
  const names = official ? ['indicatedYield', 'indicatedDividendYield'] : ['indicatedYield', 'indicatedDividendYield', 'dividendYield', 'effectiveYield'];
  // SP-Funds and WisdomTree publish the same figure as distributionRate
  if (!official && typeof before === 'number' && item.distributionRate === before) item.distributionRate = value;
  for (let i = 0; i < names.length; i += 1) {
    if (typeof item[names[i]] !== 'number') continue;
    item[names[i]] = value;
    if (`${names[i]}Text` in item) item[`${names[i]}Text`] = value === null ? '—' : `${value.toFixed(2)}%`;
  }
  if (official) return;
  if (typeof before === 'number') {
    if (typeof item.dividendYieldKind === 'string') item.dividendYieldKind = dividendIndicatedKind(value);
    if (typeof item.dividendYieldBasisText === 'string') item.dividendYieldBasisText = dividendIndicatedKind(value);
  }
  if (typeof effective === 'number' && typeof item.effectiveYieldBasis === 'string') item.effectiveYieldBasis = dividendIndicatedKind(value);
  if (value !== null) return;
  const codes = ['dividendYieldBasis', 'dividendYieldSource', 'effectiveYieldBasisCode'];
  for (let i = 0; i < codes.length; i += 1) if (item[codes[i]] === 'indicated') item[codes[i]] = null;
  const flags = ['dividendYieldComputed', 'effectiveYieldComputed'];
  for (let i = 0; i < flags.length; i += 1) if (item[flags[i]] === true) item[flags[i]] = false;
}

/**
 * Fresh meta.json objects that dividendHeldMeta kept back from the fund loop's write, by file URL; dividendWriteIndicated uses them
 * up. Kept on the function itself: a top-level const would not exist yet while the `await main()` above this block runs
 */
function dividendHeld(): Record<string, Record<string, unknown>> {
  const store = dividendHeld as unknown as { files?: Record<string, Record<string, unknown>> };
  if (!store.files) store.files = {};
  return store.files;
}

/** Sorted JSON of a meta.json without its time stamps: equal texts mean the same published content */
function dividendMetaText(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === 'generatedAt' || key === 'catalogReadAt' || key === 'savedAt') return undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const sorted: Record<string, unknown> = {}, names = Object.keys(item).sort();
    for (let i = 0; i < names.length; i += 1) sorted[names[i]] = (item as Record<string, unknown>)[names[i]];
    return sorted;
  });
}

/** The indicated figure in every part of a meta.json that can carry it */
function dividendSetMeta(meta: Record<string, unknown>, value: number | null, official: boolean): void {
  dividendSetIndicated(meta, value, official);
  dividendSetIndicated(meta.yields, value, official);
  dividendSetIndicated(meta.metrics, value, official);
}

/**
 * Wraps the meta in the fund loop's write: `writeIfChanged(file, await dividendHeldMeta(file, meta))`. The loop knows only its own
 * indicated figure, withDividends puts the final one in later; without this every run would write the file twice and give an
 * unchanged fund a new time stamp. When the published file differs from `meta` in that figure alone, the published content is
 * returned (nothing to write) and `meta` waits for dividendWriteIndicated, which writes it if the final figure moved
 */
export async function dividendHeldMeta<T>(file: URL | string, meta: T): Promise<T> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const url = file instanceof URL ? file : pathToFileURL(file);
  delete dividendHeld()[url.href];
  let published: Record<string, unknown> | null = null;
  try { published = JSON.parse(await fs.readFile(url, 'utf8')); } catch (_) { published = null; }
  if (!published || typeof published !== 'object' || Array.isArray(published)) return meta;
  const text = dividendMetaText(published);
  if (dividendMetaText(meta) === text) return meta;
  const parts = [published.yields, published.metrics, published];
  const names = ['indicatedYield', 'indicatedDividendYield', 'dividendYield', 'effectiveYield'];
  for (let n = 0; n < names.length; n += 1) {
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] as Record<string, unknown> | null | undefined;
      if (!part || typeof part !== 'object' || !(names[n] in part)) continue;
      const value = part[names[n]];
      if (value !== null && typeof value !== 'number') continue;
      for (let k = 0; k < 2; k += 1) {
        const settled = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
        dividendSetMeta(settled, value, k === 1);
        if (dividendMetaText(settled) !== text) continue;
        dividendHeld()[url.href] = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
        return published as unknown as T;
      }
    }
  }
  return meta;
}

/**
 * The same figure in the fund's published meta.json (`dataFile` under `feedRoot`), which the fund loop wrote before the rate was
 * known, or the meta that dividendHeldMeta kept back. The file keeps its indent and is written only when its content changes; a
 * missing or broken file is left alone
 */
export async function dividendWriteIndicated(feedRoot: URL | string, dataFile: string, value: number | null, official: boolean): Promise<boolean> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL(dataFile, root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let meta: Record<string, unknown> | null = null;
  try { meta = text ? JSON.parse(text) : null; } catch (_) { meta = null; }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  const held = dividendHeld()[file.href];
  delete dividendHeld()[file.href];
  const published = held ? dividendMetaText(meta) : '';
  if (held) meta = held;
  dividendSetMeta(meta, value, official);
  if (held && dividendMetaText(meta) === published) return false;
  const indent = /^\{\r?\n( +)/.exec(text);
  const next = JSON.stringify(meta, null, indent ? indent[1].length : 0) + (text.slice(-1) === '\n' ? '\n' : '');
  if (next === text) return false;
  const temporary = new URL(`${file.href}.tmp-${process.pid}`);
  await fs.writeFile(temporary, next);
  await fs.rename(temporary, file);
  return true;
}

export type DividendsOptions = {
  /** Tap mode: `dividendsTap(...).seen` of the swing request */
  charts?: Record<string, DividendsChart | null>;
  /** Own-request mode: GETs swingChartUrl(ticker) through the brand's own Yahoo fetch, returns the body text or parsed JSON */
  fetchChart?: (url: string, ticker: string) => Promise<unknown>;
  /** Own-request mode: the funds this run updated; always pass it (`[]` under SKIP_YAHOO) */
  tickers?: string[] | null;
  /** The previously published index rows: a fund that is not recomputed keeps their dividend keys */
  previous?: unknown[] | null;
  /** Own-request mode: parallel chart requests, default 4 */
  concurrency?: number;
  /** Own-request mode: time for all requests (tests); default the time left to `deadlineAt`, at least dividendMinBudgetMs() */
  budgetMs?: number;
  /** Own-request mode: epoch ms of the run's soft deadline; default process start + dividendSoftDeadlineMs() */
  deadlineAt?: number;
  /** One call per failed chart, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** The budget line, printed whenever the budget leaves funds unread (default console.warn: visible without VERBOSE) */
  log?: (line: string) => void;
};

/**
 * The index rows with the eight dividend keys in every `metrics`, after the swing keys and before `returnsBasis` and
 * `performanceAsOf`. Wired once: `withDividends(feedRoot, await withSwing(...), options)`.
 * - Tap mode (`charts`): a fund with a complete chart gets fresh keys, an incomplete chart is reported and keeps the published keys
 * - Own-request mode (`fetchChart`): one swingChartUrl request per fund of `tickers`, oldest refresh first (dividendQueueOrder over
 *   the published ranges.json and candles.json of `feedRoot`), until the soft deadline (`deadlineAt`, at least dividendMinBudgetMs());
 *   funds left unread keep their published keys and are named in one `[ dividend  ]` budget line through `log`
 * - A fund whose dividendYieldBasis is `indicated` gets dividendIndicatedYield in the row and in its meta.json
 * - A failed source never changes a published fund (`previous`, else the row's own keys); a row without `dataFile` gets
 *   dividendsEmpty(); a row without a `metrics` object is left as it is
 */
export async function withDividends<T>(feedRoot: URL | string, funds: T[], options?: DividendsOptions): Promise<T[]> {
  const opts: DividendsOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const rows = list.map((fund) => fund as unknown as Record<string, unknown>);
  const keys = Object.keys(dividendsEmpty());
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const hasData = (row: Record<string, unknown>): boolean => !!row && typeof row === 'object' && !!row.metrics && typeof row.metrics === 'object' && typeof row.dataFile === 'string' && row.dataFile !== '';
  const core = dividendCoreKeys();
  // published = the six keys of 2026-11-14 present; paymentsPerYear and payFrequency are null until a fresh chart fills them
  const own = (row: unknown): DividendRow | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    if (!metrics || typeof metrics !== 'object') return null;
    for (let k = 0; k < core.length; k += 1) if (!(core[k] in (metrics as Record<string, unknown>))) return null;
    const out = dividendsEmpty() as unknown as Record<string, unknown>;
    for (let k = 0; k < keys.length; k += 1) {
      if (keys[k] in (metrics as Record<string, unknown>)) out[keys[k]] = (metrics as Record<string, unknown>)[keys[k]];
    }
    return out as unknown as DividendRow;
  };
  const before: Record<string, unknown> = {};
  const previous = Array.isArray(opts.previous) ? opts.previous : [];
  for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
  const published = (row: Record<string, unknown>): DividendRow => own(before[tickerOf(row)]) || own(row) || dividendsEmpty();
  const computed: Array<DividendRow | null> = rows.map(() => null);
  const held: boolean[] = [];
  const isHeld = (chart: DividendsChart): boolean => dividendHeldAsOf(chart.events, chart.asOf, chart.firstDay) !== chart.asOf;
  const report = (ticker: string, error: unknown): void => { if (opts.onError) opts.onError(ticker, error); };
  if (opts.charts && typeof opts.charts === 'object') {
    const charts = opts.charts;
    for (let i = 0; i < rows.length; i += 1) {
      if (!hasData(rows[i])) continue;
      const ticker = tickerOf(rows[i]);
      if (!Object.prototype.hasOwnProperty.call(charts, ticker)) continue;
      const chart = charts[ticker];
      if (chart) { computed[i] = dividendRow(dividendListedChart(chart, rows[i])); held[i] = isHeld(chart); }
      else report(ticker, new Error('Yahoo chart is not a complete daily history'));
    }
  } else if (opts.fetchChart) {
    const fetchChart = opts.fetchChart;
    const wanted = Array.isArray(opts.tickers) ? opts.tickers.map((t) => String(t)) : null;
    const picked: number[] = [];
    for (let i = 0; i < rows.length; i += 1) if (hasData(rows[i]) && !(wanted && wanted.indexOf(tickerOf(rows[i])) < 0)) picked.push(i);
    const refreshed = await dividendRefreshDates(feedRoot);
    const queue = dividendQueueOrder(picked.map((i) => tickerOf(rows[i])), refreshed).map((k) => picked[k]);
    const started = Date.now();
    const deadlineAt = opts.deadlineAt !== undefined && Number.isFinite(Number(opts.deadlineAt)) ? Number(opts.deadlineAt) : started - process.uptime() * 1000 + dividendSoftDeadlineMs();
    const budget = opts.budgetMs !== undefined && Number.isFinite(Number(opts.budgetMs)) ? Math.max(0, Number(opts.budgetMs)) : Math.max(dividendMinBudgetMs(), deadlineAt - started);
    let next = 0, spent = false;
    const worker = async (): Promise<void> => {
      while (next < queue.length) {
        if (Date.now() - started >= budget) { spent = true; return; }
        const index = queue[next];
        next += 1;
        const ticker = tickerOf(rows[index]);
        try {
          const chart = dividendsFromChart(await fetchChart(swingChartUrl(ticker), ticker));
          if (!chart) throw new Error('Yahoo chart is not a complete daily history');
          computed[index] = dividendRow(dividendListedChart(chart, rows[index]));
          held[index] = isHeld(chart);
        } catch (error) {
          report(ticker, error);
        }
      }
    };
    const lanes = Math.max(1, Math.min(queue.length || 1, Math.floor(Number(opts.concurrency) || 4)));
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < lanes; i += 1) workers.push(worker());
    await Promise.all(workers);
    if (spent) {
      const left = queue.slice(next).map((i) => tickerOf(rows[i]));
      const line = `[ ${'dividend'.padEnd(9)} ] budget of ${Math.round(budget / 1000)} s reached: ${left.length} of ${queue.length} funds not read this run (oldest refresh first next run), their published dividend metrics and chart data kept: ${left.slice(0, 10).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''}`;
      (opts.log || ((text: string) => console.warn(text)))(line);
    }
  }
  const out: T[] = [];
  let feedDay = '';
  for (let i = 0; i < rows.length; i += 1) {
    const bars = rows[i] && typeof rows[i] === 'object' ? rows[i].metrics as Record<string, unknown> | null : null;
    const day = bars && typeof bars === 'object' ? calendarIso(bars.range52wAsOf) : null;
    if (day && day > feedDay) feedDay = day;
  }
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || !row.metrics || typeof row.metrics !== 'object') { out.push(list[i]); continue; }
    const values = (hasData(row) ? computed[i] || published(row) : dividendsEmpty()) as unknown as Record<string, unknown>;
    // the dividend keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {}, old = row.metrics as Record<string, unknown>, tail = ['returnsBasis', 'performanceAsOf'];
    const oldKeys = Object.keys(old);
    for (let k = 0; k < oldKeys.length; k += 1) if (tail.indexOf(oldKeys[k]) < 0 && keys.indexOf(oldKeys[k]) < 0) metrics[oldKeys[k]] = old[oldKeys[k]];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = values[keys[k]];
    for (let k = 0; k < tail.length; k += 1) if (tail[k] in old) metrics[tail[k]] = old[tail[k]];
    const done: Record<string, unknown> = { ...row, metrics };
    if (hasData(row)) {
      const official = metrics.dividendYieldBasis !== 'indicated';
      const indicated = dividendIndicatedYield(done, feedDay, held[i]);
      dividendSetIndicated(metrics, indicated, official);
      dividendSetIndicated(done, indicated, official);
      await dividendWriteIndicated(feedRoot, String(row.dataFile), indicated, official);
    }
    out.push(done as unknown as T);
  }
  return out;
}
// </dividends>

// <benchmark> shared block of .claude/tools/etfs/etf-std/benchmark.block.ts, applied by apply-block.ts: never edit it in one repo
// Fund against SPY and QQQ from the Yahoo daily chart the swing and dividends blocks already request (plan
// .claude/docs/open-items/etf-benchmark-screeners-plan.md, section 3.1): `close` (split adjusted) for price metrics,
// `adjclose` (dividend and split adjusted) for total-return metrics. Two benchmark requests per run, kept in memory.
// No top-level consts (the block sits after `await main()`), no wall clock in any formula: a rerun on the same answers
// gives the same values. Horizons start on the calendar date H years before the last bar (Feb 29 -> Feb 28); Stocks
// `priceReturns` steps back H × 365.25 days, so the two pick the same bar unless a bar sits on the day in between.
// `fromStart: false`: days on another price scale were cut off the start (onOneScale), so there is no return since inception.
export type BenchSeries = { dates: string[]; close: number[]; adj: number[]; fromStart?: boolean };

/** The 32 benchmark keys of an index row's `metrics`, in key order; a key left out means "keep the published value" */
export type BenchmarkRow = Record<string, number | string | null>;

/** { SPY, QQQ }: null for a benchmark whose chart failed this run */
export type Benchmarks = Record<string, BenchSeries | null>;

export function benchmarkTickers(): string[] {
  return ['SPY', 'QQQ'];
}

/** 'SPY' -> 'Spy', 'QQQ' -> 'Qqq': the key suffix of a benchmark */
export function benchmarkSuffix(ticker: string): string {
  const t = String(ticker).toUpperCase();
  return t.charAt(0) + t.slice(1).toLowerCase();
}

/** Horizons in years of perf, maxDrawdown and vs */
function benchHorizons(): number[] {
  return [1, 3, 5, 10];
}

/** The eleven keys of one benchmark, in key order */
function benchKeysOf(ticker: string): string[] {
  const b = benchmarkSuffix(ticker);
  return [`vs${b}1y`, `vs${b}3y`, `vs${b}5y`, `vs${b}10y`, `beta1y${b}`, `corr1y${b}`, `upCapture3y${b}`, `downCapture3y${b}`, `relStrength3m${b}`, `stressReturn${b}`, `stressBasis${b}`];
}

/** The 32 keys in key order: perf, perfSi, maxDrawdown, the eleven of SPY, the eleven of QQQ, benchmarkAsOf */
export function benchmarkKeys(): string[] {
  const out: string[] = [];
  const horizons = benchHorizons();
  for (let i = 0; i < horizons.length; i += 1) out.push(`perf${horizons[i]}y`);
  out.push('perfSi');
  for (let i = 0; i < horizons.length; i += 1) out.push(`maxDrawdown${horizons[i]}y`);
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const keys = benchKeysOf(tickers[i]);
    for (let k = 0; k < keys.length; k += 1) out.push(keys[k]);
  }
  out.push('benchmarkAsOf');
  return out;
}

/** 32 nulls: a catalog-only row and a fund without a chart carry this */
export function benchmarkEmpty(): BenchmarkRow {
  const out: BenchmarkRow = {};
  const keys = benchmarkKeys();
  for (let k = 0; k < keys.length; k += 1) out[keys[k]] = null;
  return out;
}

/** 2 decimals, null for a non-finite value, never -0 */
function benchRound(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r;
}

function benchPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function benchDayMs(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

/** The calendar date `years` before an ISO date, Feb 29 -> Feb 28 */
function benchYearsBack(iso: string, years: number): string {
  const year = String(Number(iso.slice(0, 4)) - years);
  const rest = iso.slice(4);
  return `${'0000'.slice(year.length)}${year}${rest === '-02-29' ? '-02-28' : rest}`;
}

/** Index of the last date on or before `iso`, -1 when every date is after it */
function benchOnOrBefore(dates: string[], iso: string): number {
  let lo = 0, hi = dates.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= iso) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/** start(H) on `dates` up to its last date: null when the series starts after the anchor or the bar is more than 7 days before it */
function benchStart(dates: string[], years: number): number | null {
  if (!dates.length) return null;
  const anchor = benchYearsBack(dates[dates.length - 1], years);
  if (dates[0] > anchor) return null;
  const i = benchOnOrBefore(dates, anchor);
  if (i < 0 || benchDayMs(anchor) - benchDayMs(dates[i]) > 7 * 86400000) return null;
  return i;
}

/**
 * The Yahoo daily chart answer (text or parsed JSON, swingChartUrl) as a close and adjusted-close series. Null (a failed
 * source) under the rules of dividendsFromChart: no result, bars other than daily, no finite `meta.firstTradeDate`, first bar
 * more than 31 days after it; and when `indicators.adjclose[0].adjclose` is missing or fewer than 2 bars have both closes
 * finite and positive. The date of a bar is the UTC day of its timestamp; a repeated day keeps the later bar. Only the days
 * on the price scale of the last close are kept (onOneScale), fewer than 2 of them are a failed source too
 */
export function benchSeriesFromChart(payload: unknown): BenchSeries | null {
  let json: unknown = payload;
  if (typeof payload === 'string') {
    try { json = JSON.parse(payload); } catch (_) { return null; }
  }
  const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
  const results = chart && Array.isArray(chart.result) ? chart.result : null;
  const result = results && results[0] && typeof results[0] === 'object' ? (results[0] as Record<string, unknown>) : null;
  if (!result) return null;
  const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
  if (typeof meta.dataGranularity === 'string' && meta.dataGranularity !== '1d') return null;
  const stamps = Array.isArray(result.timestamp) ? (result.timestamp as unknown[]) : [];
  let first = Infinity;
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i];
    if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp < first) first = stamp;
  }
  if (first === Infinity) return null;
  const listed = meta.firstTradeDate;
  if (typeof listed !== 'number' || !Number.isFinite(listed)) return null;
  if (first - listed > 31 * 86400) return null;
  const indicators = result.indicators && typeof result.indicators === 'object' ? (result.indicators as Record<string, unknown>) : {};
  const quotes = Array.isArray(indicators.quote) ? (indicators.quote as unknown[]) : [];
  const quote = quotes[0] && typeof quotes[0] === 'object' ? (quotes[0] as Record<string, unknown>) : {};
  const adjusted = Array.isArray(indicators.adjclose) ? (indicators.adjclose as unknown[]) : [];
  const adjBlock = adjusted[0] && typeof adjusted[0] === 'object' ? (adjusted[0] as Record<string, unknown>) : {};
  if (!Array.isArray(adjBlock.adjclose)) return null;
  const adjs = adjBlock.adjclose as unknown[];
  const closes = Array.isArray(quote.close) ? (quote.close as unknown[]) : [];
  const out: BenchSeries = { dates: [], close: [], adj: [] };
  for (let i = 0; i < stamps.length; i += 1) {
    const stamp = stamps[i], close = closes[i], adj = adjs[i];
    if (typeof stamp !== 'number' || !Number.isFinite(stamp) || !benchPositive(close) || !benchPositive(adj)) continue;
    const date = new Date(stamp * 1000).toISOString().slice(0, 10);
    const n = out.dates.length;
    if (n && out.dates[n - 1] === date) { out.close[n - 1] = close; out.adj[n - 1] = adj; continue; }
    if (n && out.dates[n - 1] > date) continue; // out of order: never rewrite the past
    out.dates.push(date); out.close.push(close); out.adj.push(adj);
  }
  const days = out.dates.map((date, i) => ({ date, close: out.close[i], adj: out.adj[i] }));
  const kept = onOneScale(days);
  if (kept.length < 2) return null;
  if (kept.length === days.length) return out;
  const cut: BenchSeries = { dates: kept.map((day) => day.date), close: kept.map((day) => day.close), adj: kept.map((day) => day.adj) };
  if (!scaleReachesStart(days, kept)) cut.fromStart = false;
  return cut;
}

/** The dates present in both series, with both closes of each */
function benchCommon(fund: BenchSeries, bench: BenchSeries): { dates: string[]; fc: number[]; fa: number[]; bc: number[]; ba: number[] } {
  const at: Record<string, number> = {};
  for (let i = 0; i < bench.dates.length; i += 1) at[bench.dates[i]] = i;
  const out = { dates: [] as string[], fc: [] as number[], fa: [] as number[], bc: [] as number[], ba: [] as number[] };
  for (let i = 0; i < fund.dates.length; i += 1) {
    const k = at[fund.dates[i]];
    if (k === undefined) continue;
    out.dates.push(fund.dates[i]); out.fc.push(fund.close[i]); out.fa.push(fund.adj[i]); out.bc.push(bench.close[k]); out.ba.push(bench.adj[k]);
  }
  return out;
}

/**
 * The benchmark's latest fall of 10% or more on its closes inside the last 5 years up to its last bar: the running peak
 * starts as the highest close of the whole series up to the window start, an episode runs from a peak to the lowest close
 * before the close gets back to that peak (or the series ends); the one with the latest trough wins. Null when none
 */
export function benchmarkStress(bench: BenchSeries): { peak: string; trough: string; fall: number } | null {
  const c = bench.close, d = bench.dates;
  if (d.length < 2) return null;
  let from = benchOnOrBefore(d, benchYearsBack(d[d.length - 1], 5));
  if (from < 0) from = 0;
  let peak = 0;
  for (let i = 0; i <= from; i += 1) if (c[i] >= c[peak]) peak = i;
  let best: { p: number; t: number } | null = null, cur: { p: number; t: number } | null = null;
  for (let i = from; i < d.length; i += 1) {
    if (c[i] >= c[peak]) {
      if (cur && c[cur.t] / c[cur.p] - 1 <= -0.1) best = cur;
      peak = i; cur = null;
      continue;
    }
    if (!cur || c[i] < c[cur.t]) cur = { p: peak, t: i };
  }
  if (cur && c[cur.t] / c[cur.p] - 1 <= -0.1) best = cur;
  return best ? { peak: d[best.p], trough: d[best.t], fall: (c[best.t] / c[best.p] - 1) * 100 } : null;
}

/** pow(product of (1 + r), 1 / n) - 1 of the fund over the benchmark's, × 100; null below 6 months or a flat benchmark */
function benchCapture(fund: number, bench: number, months: number): number | null {
  if (months < 6) return null;
  const b = Math.pow(bench, 1 / months) - 1;
  return b === 0 ? null : benchRound(((Math.pow(fund, 1 / months) - 1) / b) * 100);
}

/** The eleven keys of one benchmark plus the asOf of the common series (empty object for a stale fund chart) */
function benchAgainst(fund: BenchSeries, bench: BenchSeries, ticker: string): { values: BenchmarkRow; asOf: string | null } {
  const keys = benchKeysOf(ticker);
  const values: BenchmarkRow = {};
  const fundEnd = fund.dates[fund.dates.length - 1], benchEnd = bench.dates[bench.dates.length - 1];
  // a fund chart more than 7 days older than the benchmark's: stale, its keys keep the published values
  if (benchDayMs(benchEnd) - benchDayMs(fundEnd) > 7 * 86400000) return { values, asOf: null };
  for (let k = 0; k < keys.length; k += 1) values[keys[k]] = null;
  const m = benchCommon(fund, bench);
  const n = m.dates.length;
  if (n < 2) return { values, asOf: n ? m.dates[n - 1] : null };
  const e = n - 1;
  const horizons = benchHorizons();
  for (let h = 0; h < horizons.length; h += 1) {
    const years = horizons[h];
    const s = fund.dates[0] > benchYearsBack(m.dates[e], years) ? null : benchStart(m.dates, years);
    if (s === null) continue;
    const growth = (x: number[]): number => (Math.pow(x[e] / x[s], 1 / years) - 1) * 100;
    values[keys[h]] = benchRound(growth(m.fa) - growth(m.ba));
  }
  // beta and correlation of daily log returns of adjclose over the last 252 returns
  if (n >= 253) {
    const x: number[] = [], y: number[] = [];
    for (let i = n - 252; i < n; i += 1) { x.push(Math.log(m.ba[i] / m.ba[i - 1])); y.push(Math.log(m.fa[i] / m.fa[i - 1])); }
    let mx = 0, my = 0;
    for (let i = 0; i < x.length; i += 1) { mx += x[i]; my += y[i]; }
    mx /= x.length; my /= y.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < x.length; i += 1) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) * (x[i] - mx); syy += (y[i] - my) * (y[i] - my); }
    if (sxx > 0) {
      values[keys[4]] = benchRound(sxy / sxx);
      if (syy > 0) values[keys[5]] = benchRound(sxy / Math.sqrt(sxx * syy));
    }
  }
  // up and down capture over the last 36 complete calendar months (month ends = last common bar of each month)
  const lastMonth = m.dates[e].slice(0, 7);
  const ends: number[] = [];
  for (let i = 0; i < e; i += 1) {
    if (m.dates[i].slice(0, 7) === lastMonth) break;
    if (m.dates[i + 1].slice(0, 7) !== m.dates[i].slice(0, 7)) ends.push(i);
  }
  if (ends.length >= 37) {
    const used = ends.slice(ends.length - 37);
    let fu = 1, bu = 1, nu = 0, fd = 1, bd = 1, nd = 0;
    for (let k = 1; k < used.length; k += 1) {
      const fr = m.fa[used[k]] / m.fa[used[k - 1]], br = m.ba[used[k]] / m.ba[used[k - 1]];
      if (br > 1) { fu *= fr; bu *= br; nu += 1; } else if (br < 1) { fd *= fr; bd *= br; nd += 1; }
    }
    values[keys[6]] = benchCapture(fu, bu, nu);
    values[keys[7]] = benchCapture(fd, bd, nd);
  }
  // relative strength: 63-bar price change of the fund minus the benchmark's, on the common series
  if (n >= 64) values[keys[8]] = benchRound((m.fc[e] / m.fc[e - 63] - m.bc[e] / m.bc[e - 63]) * 100);
  // the fund in the benchmark's latest 10% fall: total return from the peak date to the trough date
  const stress = benchmarkStress(bench);
  if (stress) {
    const p = benchOnOrBefore(fund.dates, stress.peak), t = benchOnOrBefore(fund.dates, stress.trough);
    if (p >= 0 && t >= 0 && fund.dates[p] === stress.peak && fund.dates[t] === stress.trough) {
      values[keys[9]] = benchRound((fund.adj[t] / fund.adj[p] - 1) * 100);
      values[keys[10]] = `${String(ticker).toUpperCase()} ${Math.round(stress.fall)}% ${stress.peak} to ${stress.trough}`;
    }
  }
  return { values, asOf: m.dates[e] };
}

/**
 * The 32 keys of one fund: perf (price, `close`), perfSi, maxDrawdown (total return, `adj`), then per benchmark vs, beta,
 * correlation, captures, relative strength and the stress pair, then benchmarkAsOf. `null`, never 0, where a rule says so;
 * the keys of a benchmark that is null in `benchmarks` (failed chart) or of a stale fund chart are left out (keep published)
 */
export function benchmarkRow(fund: BenchSeries, benchmarks: Benchmarks): BenchmarkRow {
  const all: BenchmarkRow = {};
  const d = fund.dates, end = d.length - 1;
  const horizons = benchHorizons();
  for (let h = 0; h < horizons.length; h += 1) {
    const s = end >= 0 ? benchStart(d, horizons[h]) : null;
    all[`perf${horizons[h]}y`] = s === null ? null : benchRound((fund.close[end] / fund.close[s] - 1) * 100);
    let dd: number | null = null;
    if (s !== null) {
      let peak = 0, low = 0;
      for (let i = s; i <= end; i += 1) {
        if (fund.adj[i] > peak) peak = fund.adj[i];
        const fall = fund.adj[i] / peak - 1;
        if (fall < low) low = fall;
      }
      dd = benchRound(low * 100);
    }
    all[`maxDrawdown${horizons[h]}y`] = dd;
  }
  all.perfSi = d.length >= 253 && fund.fromStart !== false ? benchRound((fund.close[end] / fund.close[0] - 1) * 100) : null;
  let asOf: string | null = null;
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const bench = benchmarks ? benchmarks[tickers[i]] : null;
    if (!bench || !bench.dates || bench.dates.length < 2 || end < 0) continue;
    const against = benchAgainst(fund, bench, tickers[i]);
    const keys = benchKeysOf(tickers[i]);
    for (let k = 0; k < keys.length; k += 1) if (keys[k] in against.values) all[keys[k]] = against.values[keys[k]];
    if (asOf === null && against.asOf) asOf = against.asOf;
  }
  all.benchmarkAsOf = asOf || (end >= 0 ? d[end] : null);
  const out: BenchmarkRow = {};
  const keys = benchmarkKeys();
  for (let k = 0; k < keys.length; k += 1) if (keys[k] in all) out[keys[k]] = all[keys[k]];
  return out;
}

/**
 * The SPY and QQQ daily charts through the brand's own Yahoo fetch, once per run and before any fund chart. A failed or
 * incomplete chart is null (its eleven keys keep the published values for every fund) and is reported once
 */
export async function benchmarkLoad(fetchChart: (url: string, ticker: string) => Promise<unknown>, onError?: (ticker: string, error: unknown) => void): Promise<Benchmarks> {
  const out: Benchmarks = {};
  const tickers = benchmarkTickers();
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    try {
      const series = benchSeriesFromChart(await fetchChart(swingChartUrl(ticker), ticker));
      if (!series) throw new Error('Yahoo chart is not a complete daily history with adjusted closes');
      out[ticker] = series;
    } catch (error) {
      out[ticker] = null;
      if (onError) onError(ticker, error);
    }
  }
  return out;
}

/**
 * Wraps the fetch of the swing request (Yahoo-mode brands) or of the dividends request (history-mode brands): every answer
 * also fills `seen[ticker]` with the fund's 32 values (null for an incomplete chart), the payload goes back untouched; only
 * the values are kept, never the series; a rejected fetch stores nothing and rethrows
 */
export function benchmarkTap(fetchChart: (url: string, ticker: string) => Promise<unknown>, benchmarks: Benchmarks): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, BenchmarkRow | null> } {
  const seen: Record<string, BenchmarkRow | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const series = benchSeriesFromChart(payload);
      seen[ticker] = series ? benchmarkRow(series, benchmarks) : null;
      return payload;
    },
  };
}

export type BenchmarkOptions = {
  /** `benchmarkTap(...).seen`; `{}` under SKIP_YAHOO */
  rows?: Record<string, BenchmarkRow | null>;
  /** The previously published index rows: a fund without fresh values keeps their benchmark keys */
  previous?: unknown[] | null;
  /** One call per fund whose chart was incomplete, for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
};

/**
 * The index rows with the 32 benchmark keys in every `metrics`, after the dividend keys and before `returnsBasis` and
 * `performanceAsOf`. Wired once: `withBenchmark(feedRoot, await withDividends(...), options)`.
 * - A fund in `rows` with values gets them key by key (a key left out keeps the published value); in `rows` with null is
 *   reported and keeps the published keys; absent keeps the published keys silently
 * - Published keys: `previous` (by ticker) first, else the row's own, else null; a row without `dataFile` gets
 *   benchmarkEmpty(); a row without a `metrics` object is left as it is
 */
export async function withBenchmark<T>(feedRoot: URL | string, funds: T[], options?: BenchmarkOptions): Promise<T[]> {
  const opts: BenchmarkOptions = options || {};
  const list = Array.isArray(funds) ? funds : [];
  const keys = benchmarkKeys();
  const tail = ['returnsBasis', 'performanceAsOf'];
  const tickerOf = (row: unknown): string => (row && typeof row === 'object' && typeof (row as Record<string, unknown>).ticker === 'string' ? String((row as Record<string, unknown>).ticker) : '');
  const metricsOf = (row: unknown): Record<string, unknown> | null => {
    const metrics = row && typeof row === 'object' ? (row as Record<string, unknown>).metrics : null;
    return metrics && typeof metrics === 'object' ? (metrics as Record<string, unknown>) : null;
  };
  const before: Record<string, unknown> = {};
  const previous = Array.isArray(opts.previous) ? opts.previous : [];
  for (let i = 0; i < previous.length; i += 1) if (tickerOf(previous[i])) before[tickerOf(previous[i])] = previous[i];
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const out: T[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as unknown as Record<string, unknown>;
    const old = metricsOf(row);
    if (!old) { out.push(list[i]); continue; }
    const values: Record<string, unknown> = benchmarkEmpty();
    if (typeof row.dataFile === 'string' && row.dataFile !== '') {
      const ticker = tickerOf(row);
      const earlier = metricsOf(before[ticker]);
      const published = earlier && keys.some((key) => key in earlier) ? earlier : old;
      for (let k = 0; k < keys.length; k += 1) if (keys[k] in published) values[keys[k]] = published[keys[k]];
      if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
        const fresh = rows[ticker];
        if (fresh) {
          for (let k = 0; k < keys.length; k += 1) if (fresh[keys[k]] !== undefined) values[keys[k]] = fresh[keys[k]];
        } else if (opts.onError) {
          opts.onError(ticker, new Error('Yahoo chart is not a complete daily history with adjusted closes'));
        }
      }
    }
    // the benchmark keys go in front of returnsBasis and performanceAsOf, which stay the last two keys (metrics contract)
    const metrics: Record<string, unknown> = {};
    const oldKeys = Object.keys(old);
    for (let k = 0; k < oldKeys.length; k += 1) if (tail.indexOf(oldKeys[k]) < 0 && keys.indexOf(oldKeys[k]) < 0) metrics[oldKeys[k]] = old[oldKeys[k]];
    for (let k = 0; k < keys.length; k += 1) metrics[keys[k]] = values[keys[k]];
    for (let k = 0; k < tail.length; k += 1) if (tail[k] in old) metrics[tail[k]] = old[tail[k]];
    out.push({ ...row, metrics } as unknown as T);
  }
  return out;
}
// </benchmark>

// <price-ranges> shared block of .claude/tools/etfs/etf-std/price-ranges.block.ts, applied by apply-block.ts: never edit it in one repo
// `api/<feed>/ranges.json`: the lowest and highest daily close of nine windows (1W to 10Y) per fund, read by the accounts
// app (workspace pattern .claude/docs/patterns/price-ranges-feed, plan .claude/docs/plans/price-ranges.md section 7). The
// rules and the file text are those of Stocks scripts/metrics/ranges.ts; etf-std/blocks.test.ts runs both on the shared
// test vector and on one price set and expects identical output. Source: the split-adjusted `close` of the Yahoo daily
// chart the brand already requests (swing request in Yahoo-mode brands, dividends request in history-mode brands), read by
// a tap: no extra request. No top-level consts (the block sits after `await main()`), no wall clock in any range.

/** One symbol of ranges.json: the last bar, the first bar and low and high per window (null = history too short) */
export type PriceRangesEntry = { asOf: string; close: number; since: string; low: Array<number | null>; high: Array<number | null> };

/** Window names in file order; a reader finds a window by its name, never by its index */
export function priceRangeWindows(): string[] {
  return ['1W', '1M', '1Q', '6M', '1Y', '2Y', '3Y', '5Y', '10Y'];
}

/** First day of a window ending on `lastDate` (the day is inside): 1W = 7 days back, the others calendar months back, the day clipped to a shorter month */
export function priceRangeStart(lastDate: string, window: string): string {
  if (window === '1W') return new Date(Date.parse(`${lastDate}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const months: Record<string, number> = { '1M': 1, '1Q': 3, '6M': 6, '1Y': 12, '2Y': 24, '3Y': 36, '5Y': 60, '10Y': 120 };
  if (!(window in months)) throw new Error(`unknown price range window ${window}`);
  const y = Number(lastDate.slice(0, 4)), m = Number(lastDate.slice(5, 7)), d = Number(lastDate.slice(8, 10));
  const target = new Date(Date.UTC(y, m - 1 - months[window], 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function priceRangesRound(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * The nine windows of one daily close series (any order; a repeated date keeps the last bar read, bars without an ISO date
 * or a finite positive close are dropped). A window is every bar on or after its start; it is covered only when the
 * history has a bar on or before the start, else null in low and high. Null under 2 bars
 */
export function priceRangesOf(days: Array<{ date: string; close: number }>): PriceRangesEntry | null {
  const byDate: Record<string, number> = {};
  const list = Array.isArray(days) ? days : [];
  for (let i = 0; i < list.length; i += 1) {
    const day = list[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) continue;
    if (typeof day.close !== 'number' || !Number.isFinite(day.close) || day.close <= 0) continue;
    byDate[day.date] = day.close;
  }
  const dates = Object.keys(byDate).sort();
  if (dates.length < 2) return null;
  const first = dates[0], last = dates[dates.length - 1];
  const low: Array<number | null> = [], high: Array<number | null> = [];
  const windows = priceRangeWindows();
  for (let w = 0; w < windows.length; w += 1) {
    const start = priceRangeStart(last, windows[w]);
    if (first > start) { low.push(null); high.push(null); continue; }
    let min = Infinity, max = -Infinity;
    for (let i = dates.length - 1; i >= 0 && dates[i] >= start; i -= 1) {
      const close = byDate[dates[i]];
      if (close < min) min = close;
      if (close > max) max = close;
    }
    low.push(priceRangesRound(min));
    high.push(priceRangesRound(max));
  }
  return { asOf: last, close: priceRangesRound(byDate[last]), since: first, low, high };
}

/**
 * Wraps the brand's Yahoo daily chart fetch (the swing request in Yahoo mode, the dividends request in history mode):
 * every answer also fills `seen[ticker]` with the fund's entry, null for an answer that is no daily series (weekly bars, no
 * result, not JSON, under 2 closes) or a truncated one (first bar more than 31 days after `meta.firstTradeDate` when the
 * answer has it). The payload goes back untouched; only the entry is kept, never the series; a rejected fetch stores
 * nothing and rethrows. Days on another price scale than the last close (onOneScale) are left out with one `[ scale     ]`
 * line (console.warn, visible without VERBOSE); `since` stays the first bar of the chart, a window before the change is null
 */
export function priceRangesTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, PriceRangesEntry | null> } {
  const seen: Record<string, PriceRangesEntry | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const days = swingDaysFromChart(payload);
      const kept = days ? onOneScale(days) : [];
      let entry = days ? priceRangesOf(kept) : null;
      if (days && kept.length < days.length) {
        const gone = days.filter((day) => kept.indexOf(day) < 0);
        const bad = gone[gone.length - 1], after = kept.filter((day) => day.date > bad.date)[0];
        console.warn(`[ ${'scale'.padEnd(9)} ] ${ticker}: ${gone.length} days from ${gone[0].date} to ${bad.date} are on another price scale (${bad.close.toFixed(2)}, then ${after.close.toFixed(2)} on ${after.date}): left out of the metrics`);
        if (entry) entry.since = days[0].date;
      }
      if (entry) {
        let json: unknown = payload;
        if (typeof payload === 'string') {
          try { json = JSON.parse(payload); } catch (_) { json = null; }
        }
        const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
        const result = chart && Array.isArray(chart.result) && chart.result[0] && typeof chart.result[0] === 'object' ? (chart.result[0] as Record<string, unknown>) : {};
        const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
        const listed = meta.firstTradeDate;
        if (typeof listed === 'number' && Number.isFinite(listed) && Date.parse(`${entry.since}T00:00:00Z`) - listed * 1000 > 31 * 86400000) entry = null;
      }
      seen[ticker] = entry;
      return payload;
    },
  };
}

/** The file text of ranges.json: one top-level key per line, `ranges` with one symbol per line, a newline at the end */
export function priceRangesText(doc: Record<string, unknown>): string {
  const keys = Object.keys(doc);
  const lines: string[] = [];
  for (let k = 0; k < keys.length; k += 1) {
    const key = keys[k];
    if (key !== 'ranges') { lines.push(`${JSON.stringify(key)}: ${JSON.stringify(doc[key])}`); continue; }
    const ranges = doc.ranges && typeof doc.ranges === 'object' ? (doc.ranges as Record<string, unknown>) : {};
    const symbols = Object.keys(ranges).map((symbol) => `${JSON.stringify(symbol)}: ${JSON.stringify(ranges[symbol])}`);
    lines.push(symbols.length ? `"ranges": {\n${symbols.join(',\n')}\n}` : '"ranges": {}');
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

export type PriceRangesOptions = {
  /** `priceRangesTap(...).seen`; `{}` when no chart was read this run (SKIP_YAHOO, deadline) */
  rows?: Record<string, PriceRangesEntry | null>;
  /** One call per fund whose chart gave no usable series (or a truncated one), for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** Clock of `generatedAt` (tests) */
  now?: () => Date;
};

/**
 * Writes `<feedRoot>/ranges.json` (feedRoot = the folder of index.json) after the index rows are final. Entries: every
 * fund of `funds` with a `dataFile`, sorted by ticker; a fund with a fresh entry in `rows` gets it, a fund with null in
 * `rows`, with a fresh entry that starts more than 31 days after its published `since` (a truncated answer) or not in
 * `rows` keeps its published entry (the first two are reported); a fund that left the index or has no `dataFile` loses
 * it. The file is written atomically (tmp file plus rename) and only when its text changed with `generatedAt` left out;
 * no file is created while there is no entry. Returns true when it wrote
 */
export async function writePriceRanges(feedRoot: URL | string, funds: unknown[], options?: PriceRangesOptions): Promise<boolean> {
  const opts: PriceRangesOptions = options || {};
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL('ranges.json', root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let published: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) published = parsed as Record<string, unknown>;
  } catch (_) { published = null; }
  const old = published && published.ranges && typeof published.ranges === 'object' && !Array.isArray(published.ranges) ? (published.ranges as Record<string, unknown>) : {};
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const tickers: string[] = [];
  const list = Array.isArray(funds) ? funds : [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || typeof row.ticker !== 'string' || !row.ticker || typeof row.dataFile !== 'string' || row.dataFile === '') continue;
    if (tickers.indexOf(row.ticker) < 0) tickers.push(row.ticker);
  }
  tickers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ranges: Record<string, unknown> = {};
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    const before = old[ticker] && typeof old[ticker] === 'object' ? (old[ticker] as Record<string, unknown>) : null;
    let entry: unknown = before;
    if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
      const fresh = rows[ticker];
      const since = before && typeof before.since === 'string' ? Date.parse(`${before.since}T00:00:00Z`) : NaN;
      if (!fresh) {
        if (opts.onError) opts.onError(ticker, new Error('Yahoo chart is not a complete daily close series'));
      } else if (Number.isFinite(since) && Date.parse(`${fresh.since}T00:00:00Z`) - since > 31 * 86400000) {
        if (opts.onError) opts.onError(ticker, new Error(`Yahoo chart starts ${fresh.since}, after the published price ranges since ${String(before ? before.since : '')}`));
      } else {
        entry = fresh;
      }
    }
    if (entry) ranges[ticker] = entry;
  }
  const count = Object.keys(ranges).length;
  if (!published && !count) return false;
  const stamp = (opts.now ? opts.now() : new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const doc: Record<string, unknown> = {
    schemaVersion: 1, generatedAt: stamp, basis: 'Close', source: 'Yahoo Finance public chart API (split-adjusted daily close)',
    windows: priceRangeWindows(), counts: { symbols: count }, ranges,
  };
  const withoutStamp = (value: Record<string, unknown>): string => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) if (key !== 'generatedAt') copy[key] = value[key];
    return JSON.stringify(copy);
  };
  if (published && typeof published.generatedAt === 'string' && withoutStamp(published) === withoutStamp(doc)) doc.generatedAt = published.generatedAt;
  const next = priceRangesText(doc);
  if (next === text) return false;
  await fs.mkdir(root, { recursive: true });
  const tmp = new URL(`ranges.json.${process.pid}.tmp`, root);
  await fs.writeFile(tmp, next, 'utf8');
  await fs.rename(tmp, file);
  return true;
}
// </price-ranges>

// <candles> shared block of .claude/tools/etfs/etf-std/candles.block.ts, applied by apply-block.ts: never edit it in one repo
// `api/<feed>/candles.json`: the last three candles of D W M Q Y by daily closes and the highest close before the previous
// and before the current month per fund, read by the accounts app (workspace pattern .claude/docs/patterns/candles-feed,
// plan .claude/docs/plans/swing-low-screener-84a94096.md section 0). The rules and the file text are those of the pattern;
// etf-std/blocks.test.ts runs this block on the shared test vector of the pattern. Source: the split-adjusted `close` of
// the Yahoo daily chart the brand already requests (swing request in Yahoo-mode brands, dividends request in history-mode
// brands), read by a tap in front of the price ranges tap: no extra request. No top-level consts (the block sits after
// `await main()`), no wall clock in any candle: everything is counted from the date of the last bar.

/** One candle: [period start, lowest daily close, highest daily close, close of its last bar] */
export type CandlesCandle = [string, number, number, number];

/** One symbol of candles.json: the last bar, the first bar, three candles per timeframe (oldest first, null = no bars) and the ATH before the previous and the current month; `chartSince` is never published */
export type CandlesEntry = { asOf: string; close: number; since: string; D: Array<CandlesCandle | null>; W: Array<CandlesCandle | null>; M: Array<CandlesCandle | null>; Q: Array<CandlesCandle | null>; Y: Array<CandlesCandle | null>; ath: Array<[number, string] | null>; chartSince?: string };

/** Timeframe names in file order */
export function candleTimeframes(): string[] {
  return ['D', 'W', 'M', 'Q', 'Y'];
}

/** Start of the period that holds `date`: D the date, W its Monday, M the first of its month, Q of its quarter, Y January 1 */
export function candlePeriodStart(timeframe: string, date: string): string {
  if (timeframe === 'D') return date;
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)), d = Number(date.slice(8, 10));
  if (timeframe === 'W') {
    const at = Date.UTC(y, m - 1, d);
    return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
  }
  if (timeframe === 'M') return new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10);
  if (timeframe === 'Q') return new Date(Date.UTC(y, Math.floor((m - 1) / 3) * 3, 1)).toISOString().slice(0, 10);
  if (timeframe === 'Y') return new Date(Date.UTC(y, 0, 1)).toISOString().slice(0, 10);
  throw new Error(`unknown candle timeframe ${timeframe}`);
}

/** The period start `periods` periods after (negative: before) a period start: W 7 days a period, M Q Y 1, 3, 12 calendar months */
export function candlePeriodShift(timeframe: string, start: string, periods: number): string {
  const y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)), d = Number(start.slice(8, 10));
  if (timeframe === 'W') return new Date(Date.UTC(y, m - 1, d) + periods * 7 * 86400000).toISOString().slice(0, 10);
  const months: Record<string, number> = { M: 1, Q: 3, Y: 12 };
  if (!(timeframe in months)) throw new Error(`no period shift for candle timeframe ${timeframe}`);
  return new Date(Date.UTC(y, m - 1 + months[timeframe] * periods, 1)).toISOString().slice(0, 10);
}

function candlesRound(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * The candles of one daily close series (any order; a repeated date keeps the last bar read, bars without an ISO date or
 * a finite positive close are dropped). D: the last three bars; W M Q Y: the period of the last bar, the one before it and
 * one more back, each holding every bar with start <= date < the next period start (null when it has none). ath: the
 * highest close before the previous and before the current month (the earliest date of equal closes; null when no bar is
 * that old). Null under 2 bars
 */
export function candlesOf(days: Array<{ date: string; close: number }>): CandlesEntry | null {
  const byDate: Record<string, number> = {};
  const list = Array.isArray(days) ? days : [];
  for (let i = 0; i < list.length; i += 1) {
    const day = list[i];
    if (!day || typeof day.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.date)) continue;
    if (typeof day.close !== 'number' || !Number.isFinite(day.close) || day.close <= 0) continue;
    byDate[day.date] = day.close;
  }
  const dates = Object.keys(byDate).sort();
  if (dates.length < 2) return null;
  const first = dates[0], last = dates[dates.length - 1];
  const daily: Array<CandlesCandle | null> = [];
  for (let k = 3; k >= 1; k -= 1) {
    const i = dates.length - k;
    if (i < 0) { daily.push(null); continue; }
    const close = candlesRound(byDate[dates[i]]);
    daily.push([dates[i], close, close, close]);
  }
  const periods: Record<string, Array<CandlesCandle | null>> = {};
  const timeframes = ['W', 'M', 'Q', 'Y'];
  for (let t = 0; t < timeframes.length; t += 1) {
    const timeframe = timeframes[t];
    const current = candlePeriodStart(timeframe, last);
    const candles: Array<CandlesCandle | null> = [];
    for (let back = 2; back >= 0; back -= 1) {
      const start = candlePeriodShift(timeframe, current, -back);
      const next = candlePeriodShift(timeframe, current, 1 - back);
      let min = Infinity, max = -Infinity, close = 0, found = false;
      for (let i = 0; i < dates.length; i += 1) {
        if (dates[i] < start) continue;
        if (dates[i] >= next) break;
        const value = byDate[dates[i]];
        if (value < min) min = value;
        if (value > max) max = value;
        close = value;
        found = true;
      }
      candles.push(found ? [start, candlesRound(min), candlesRound(max), candlesRound(close)] : null);
    }
    periods[timeframe] = candles;
  }
  const month = candlePeriodStart('M', last);
  const ath: Array<[number, string] | null> = [];
  const limits = [candlePeriodShift('M', month, -1), month];
  for (let a = 0; a < limits.length; a += 1) {
    let best: [number, string] | null = null;
    for (let i = 0; i < dates.length && dates[i] < limits[a]; i += 1) {
      if (!best || byDate[dates[i]] > best[0]) best = [byDate[dates[i]], dates[i]];
    }
    ath.push(best ? [candlesRound(best[0]), best[1]] : null);
  }
  return { asOf: last, close: candlesRound(byDate[last]), since: first, D: daily, W: periods.W, M: periods.M, Q: periods.Q, Y: periods.Y, ath };
}

/**
 * Wraps the brand's Yahoo daily chart fetch (the swing request in Yahoo mode, the dividends request in history mode):
 * every answer also fills `seen[ticker]` with the fund's entry, null for an answer that is no daily series (weekly bars, no
 * result, not JSON, under 2 closes) or a truncated one (first bar more than 31 days after `meta.firstTradeDate` when the
 * answer has it). The payload goes back untouched; only the entry is kept, never the series; a rejected fetch stores
 * nothing and rethrows. Days on another price scale than the last close are left out (onOneScale), `chartSince`
 * then holds the first bar of the chart
 */
export function candlesTap(fetchChart: (url: string, ticker: string) => Promise<unknown>): { fetchChart: (url: string, ticker: string) => Promise<unknown>; seen: Record<string, CandlesEntry | null> } {
  const seen: Record<string, CandlesEntry | null> = {};
  return {
    seen,
    fetchChart: async (url: string, ticker: string): Promise<unknown> => {
      const payload = await fetchChart(url, ticker);
      const days = swingDaysFromChart(payload);
      let entry = days ? candlesOf(onOneScale(days)) : null;
      if (entry && days && entry.since > days[0].date) entry.chartSince = days[0].date;
      if (entry) {
        let json: unknown = payload;
        if (typeof payload === 'string') {
          try { json = JSON.parse(payload); } catch (_) { json = null; }
        }
        const chart = json && typeof json === 'object' ? (json as { chart?: { result?: unknown } }).chart : undefined;
        const result = chart && Array.isArray(chart.result) && chart.result[0] && typeof chart.result[0] === 'object' ? (chart.result[0] as Record<string, unknown>) : {};
        const meta = result.meta && typeof result.meta === 'object' ? (result.meta as Record<string, unknown>) : {};
        const listed = meta.firstTradeDate;
        if (typeof listed === 'number' && Number.isFinite(listed) && Date.parse(`${entry.chartSince || entry.since}T00:00:00Z`) - listed * 1000 > 31 * 86400000) entry = null;
      }
      seen[ticker] = entry;
      return payload;
    },
  };
}

/** The file text of candles.json: one top-level key per line, `candles` with one symbol per line, a newline at the end */
export function candlesText(doc: Record<string, unknown>): string {
  const keys = Object.keys(doc);
  const lines: string[] = [];
  for (let k = 0; k < keys.length; k += 1) {
    const key = keys[k];
    if (key !== 'candles') { lines.push(`${JSON.stringify(key)}: ${JSON.stringify(doc[key])}`); continue; }
    const candles = doc.candles && typeof doc.candles === 'object' ? (doc.candles as Record<string, unknown>) : {};
    const symbols = Object.keys(candles).map((symbol) => `${JSON.stringify(symbol)}: ${JSON.stringify(candles[symbol])}`);
    lines.push(symbols.length ? `"candles": {\n${symbols.join(',\n')}\n}` : '"candles": {}');
  }
  return `{\n${lines.join(',\n')}\n}\n`;
}

export type CandlesOptions = {
  /** `candlesTap(...).seen`; `{}` when no chart was read this run (SKIP_YAHOO, deadline) */
  rows?: Record<string, CandlesEntry | null>;
  /** One call per fund whose chart gave no usable series (or a truncated one), for the brand's log */
  onError?: (ticker: string, error: unknown) => void;
  /** Clock of `generatedAt` (tests) */
  now?: () => Date;
};

/**
 * Writes `<feedRoot>/candles.json` (feedRoot = the folder of index.json) after the index rows are final. Entries: every
 * fund of `funds` with a `dataFile`, sorted by ticker; a fund with a fresh entry in `rows` gets it, a fund with null in
 * `rows`, with a fresh entry that starts more than 31 days after its published `since` (a truncated answer) or not in
 * `rows` keeps its published entry (the first two are reported); a fund that left the index or has no `dataFile` loses
 * it. The file is written atomically (tmp file plus rename) and only when its text changed with `generatedAt` left out;
 * no file is created while there is no entry. Returns true when it wrote
 */
export async function writeCandles(feedRoot: URL | string, funds: unknown[], options?: CandlesOptions): Promise<boolean> {
  const opts: CandlesOptions = options || {};
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const file = new URL('candles.json', root);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let published: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) published = parsed as Record<string, unknown>;
  } catch (_) { published = null; }
  const old = published && published.candles && typeof published.candles === 'object' && !Array.isArray(published.candles) ? (published.candles as Record<string, unknown>) : {};
  const rows = opts.rows && typeof opts.rows === 'object' ? opts.rows : {};
  const tickers: string[] = [];
  const list = Array.isArray(funds) ? funds : [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || typeof row.ticker !== 'string' || !row.ticker || typeof row.dataFile !== 'string' || row.dataFile === '') continue;
    if (tickers.indexOf(row.ticker) < 0) tickers.push(row.ticker);
  }
  tickers.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const candles: Record<string, unknown> = {};
  for (let i = 0; i < tickers.length; i += 1) {
    const ticker = tickers[i];
    const before = old[ticker] && typeof old[ticker] === 'object' ? (old[ticker] as Record<string, unknown>) : null;
    let entry: unknown = before;
    if (Object.prototype.hasOwnProperty.call(rows, ticker)) {
      const fresh = rows[ticker];
      const since = before && typeof before.since === 'string' ? Date.parse(`${before.since}T00:00:00Z`) : NaN;
      if (!fresh) {
        if (opts.onError) opts.onError(ticker, new Error('Yahoo chart is not a complete daily close series'));
      } else if (Number.isFinite(since) && Date.parse(`${fresh.chartSince || fresh.since}T00:00:00Z`) - since > 31 * 86400000) {
        if (opts.onError) opts.onError(ticker, new Error(`Yahoo chart starts ${fresh.since}, after the published candles since ${String(before ? before.since : '')}`));
      } else {
        const { chartSince: _chart, ...rest } = fresh; // the start of the chart only settles the check above
        entry = rest;
      }
    }
    if (entry) candles[ticker] = entry;
  }
  const count = Object.keys(candles).length;
  if (!published && !count) return false;
  const stamp = (opts.now ? opts.now() : new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const doc: Record<string, unknown> = {
    schemaVersion: 1, generatedAt: stamp, basis: 'Close', source: 'Yahoo Finance public chart API (split-adjusted daily close)',
    timeframes: candleTimeframes(), counts: { symbols: count }, candles,
  };
  const withoutStamp = (value: Record<string, unknown>): string => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) if (key !== 'generatedAt') copy[key] = value[key];
    return JSON.stringify(copy);
  };
  if (published && typeof published.generatedAt === 'string' && withoutStamp(published) === withoutStamp(doc)) doc.generatedAt = published.generatedAt;
  const next = candlesText(doc);
  if (next === text) return false;
  await fs.mkdir(root, { recursive: true });
  const tmp = new URL(`candles.json.${process.pid}.tmp`, root);
  await fs.writeFile(tmp, next, 'utf8');
  await fs.rename(tmp, file);
  return true;
}
// </candles>

// <sec-contact> shared block of .claude/tools/etfs/etf-std/sec-contact.block.ts, applied by apply-block.ts: never edit it in one repo
import * as secContactFs from 'node:fs';
import * as secContactPath from 'node:path';
/**
 * ~/.config/daggerok/sec-ua: the owner's SEC contact, one line, outside every repo (investments/scripts/update-data.sh asks for it
 * once). Only from $HOME, never the account's home directory: a test child started with a bare env (PATH, TZ) reads no file
 */
export function secContactFile(): string | null {
  const home = process.env.HOME ?? '';
  return home ? secContactPath.join(home, '.config', 'daggerok', 'sec-ua') : null;
}
/**
 * The default of SEC_UA when the environment has none (env SEC_UA > this file > blank): the file trimmed, '' when it is missing.
 * Never read under bun test (NODE_ENV=test): tests pass a path. A second line or a NUL is an error, like the CR/LF/NUL check of
 * every control. Function declarations only: the brand calls it at module load, before the rest of this block runs.
 */
export function secContactFromFile(path: string | null = process.env.NODE_ENV === 'test' ? null : secContactFile()): string {
  if (!path) return '';
  let text = '';
  try { text = secContactFs.readFileSync(path, 'utf8'); } catch { return ''; }
  const value = text.trim();
  if (/[\r\n\0]/.test(value)) throw new Error(`${path}: one line expected (the SEC contact: your name and email)`);
  return value;
}
/**
 * The SEC contact when the run has none: the line of ~/.config/daggerok/sec-ua, '' without it. Under bun test (NODE_ENV=test)
 * a fixed dummy contact instead, so the mocked SEC paths of the brand tests run as before and no test reads the real file
 */
export function secContactDefault(): string {
  return process.env.NODE_ENV === 'test' ? 'Test Agent test@invalid.test' : secContactFromFile(secContactFile());
}
/**
 * SEC contact guard (2026-12-09, recipe etf-std/rollout-sec-ua-env.md). No repo file holds the contact: the brand's config
 * default and code fallback are '', SEC_UA comes from the environment (the owner's shell, the repository secret SEC_UA in CI).
 * This guard adds the default of the local machine, so every brand gets it whatever its config plumbing. Wired once in main(),
 * right after installSystemCa(...): `globalThis.fetch = guardSecContact(globalThis.fetch);`
 * - the contact goes to sec.gov only: there a blank or missing User-Agent gets secContactDefault() (read once per run)
 * - still blank on sec.gov: the request never leaves the machine, one notice line per run, then it fails at once as a failed
 *   source, so the EDGAR fallback is skipped and the published data of the fund is kept
 * - elsewhere a User-Agent that is blank or carries the contact (an email address, or the value of SEC_UA) becomes the plain tool
 *   name: the Vanguard sites answer 403 to an email address there (2026-12-24, B-2); every other request passes unchanged
 */
// texts as functions: the brand's main() runs before this block's consts are initialized (the block sits at the end of the file)
function secContactMissingText(): string { return 'SEC_UA is blank: SEC EDGAR requests are skipped (set SEC_UA or ~/.config/daggerok/sec-ua, see README)'; }
function secContactGenericUaText(): string { return 'daggerok ETF feed'; }
export const SEC_CONTACT_MISSING = secContactMissingText();
export const SEC_CONTACT_GENERIC_UA = secContactGenericUaText();
export function secContactHost(url: string): boolean {
  try { return /(^|\.)sec\.gov$/i.test(new URL(url).hostname); } catch { return false; }
}
/** A User-Agent that carries the SEC contact: any email address, or the SEC_UA of the environment as it is */
export function secContactInAgent(agent: string): boolean {
  const contact = (process.env.SEC_UA ?? '').trim();
  return agent.includes('@') || (contact !== '' && agent.trim() === contact);
}
export function guardSecContact(fetchImpl: typeof fetch, log: (line: string) => void = console.warn, fallback: () => string = secContactDefault): typeof fetch {
  if ('secContactGuard' in fetchImpl) return fetchImpl; // a second main() in the same process wraps nothing twice
  let noticed = false;
  let local: string | null = null;
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = typeof input === 'object' && 'url' in input && 'headers' in input ? input : null;
    const url = typeof input === 'string' ? input : request ? request.url : String(input);
    const headers = new Headers(init && init.headers ? init.headers : request ? request.headers : undefined);
    const agent = headers.get('User-Agent');
    if (!secContactHost(url)) {
      if (agent === null || (agent.trim() && !secContactInAgent(agent))) return fetchImpl(input, init);
      headers.set('User-Agent', secContactGenericUaText());
      return fetchImpl(input, Object.assign({}, init, { headers }));
    }
    if (agent !== null && agent.trim()) return fetchImpl(input, init);
    if (local === null) local = fallback().trim();
    if (!local) {
      if (!noticed) { noticed = true; log(`[ notice    ] ${secContactMissingText()}`); }
      throw new Error(secContactMissingText());
    }
    headers.set('User-Agent', local);
    return fetchImpl(input, Object.assign({}, init, { headers }));
  };
  Object.defineProperty(guarded, 'secContactGuard', { value: true });
  return guarded as unknown as typeof fetch;
}
// </sec-contact>

// <stale-nav> shared block of .claude/tools/etfs/etf-std/stale-nav.block.ts, applied by apply-block.ts: never edit it in one repo
/** An index row as far as this block reads it: the date of its NAV. */
export type StaleNavRow = { asOfDate?: unknown };

/** The weekdays after `from` and before `today` (both ISO, `today` itself is not over yet). An exchange holiday counts as a weekday. */
export function weekdaysBetween(from: string, today: string): number {
  let count = 0;
  for (let at = Date.parse(`${from}T00:00:00Z`) + 86400000; at < Date.parse(`${today}T00:00:00Z`); at += 86400000) {
    const day = new Date(at).getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

/**
 * The newest NAV date of the whole brand and whether the brand stands still: more than 3 weekdays without a newer NAV of any
 * fund (review B-22: Global-X stood still from 2026-12-15 and Sprott from 2026-12-17 while every run was green). One newest
 * date for all funds on purpose: closed and thinly updated funds are old in a healthy feed. An issuer that is one day late
 * around an exchange holiday stays under the limit. A date more than 7 days ahead is a typo of the site and is not read
 * (Themes dates its files a day or two ahead).
 */
export function staleNav(rows: ReadonlyArray<StaleNavRow>, now: Date): { newest: string | null; weekdays: number; stale: boolean } {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  let newest: string | null = null;
  for (let i = 0; i < rows.length; i++) {
    const day = calendarIso(rows[i].asOfDate);
    if (day && day <= limit && (!newest || day > newest)) newest = day;
  }
  const weekdays = newest ? weekdaysBetween(newest, today) : 0;
  return { newest, weekdays, stale: rows.length > 0 && (!newest || weekdays > 3) };
}

/**
 * Prints the newest NAV date of the run; when the brand stands still, a warning in the log, in the step summary and as an
 * annotation of the GitHub run. The run stays green: the published data is old, not wrong. Under bun test only with an
 * explicit `now`, since the mocked feeds carry fixed old dates.
 */
export async function reportStaleNav(rows: ReadonlyArray<StaleNavRow>, now?: Date, env: Record<string, string | undefined> = process.env): Promise<void> {
  if (!now && process.env.NODE_ENV === 'test') return;
  const found = staleNav(rows, now ?? new Date());
  if (!found.stale) {
    if (found.newest) console.log(`[ source    ] newest NAV date ${found.newest}`);
    return;
  }
  const text = found.newest
    ? `STALE NAV: the newest NAV date of all ${rows.length} funds is ${found.newest}, ${found.weekdays} weekdays without a newer one: the source is blocked, stopped or changed its layout`
    : `STALE NAV: none of the ${rows.length} funds has a readable NAV date: the source changed its layout`;
  console.warn(`[ stale     ] WARNING ${text}`);
  if (env.GITHUB_ACTIONS === 'true') console.log(`::warning title=Stale NAV::${text}`);
  if (env.GITHUB_STEP_SUMMARY) {
    const fs = await import('node:fs/promises');
    await fs.appendFile(env.GITHUB_STEP_SUMMARY, `### STALE NAV\n\n${text}\n\n`, 'utf8').catch(() => undefined);
  }
}
// </stale-nav>

// <removed-funds> shared block of .claude/tools/etfs/etf-std/removed-funds.block.ts, applied by apply-block.ts: never edit it in one repo
/**
 * The index rows without the `removed` funds and without the `unlaunched` ones that have no data yet (such a fund appears by itself
 * once its first data is published). A run with TICKERS keeps what is published. Both lists are proven by hand, so no cap is needed.
 */
export function withoutRemovedFunds<T extends object>(rows: ReadonlyArray<T>, previous: ReadonlyArray<object>, options: { full: boolean; removed: ReadonlyArray<string>; unlaunched?: ReadonlyArray<string> }): T[] {
  const tickerOf = (row: object): string => String((row as { ticker?: unknown }).ticker);
  const published = previous.map(tickerOf);
  const out: string[] = [];
  const kept = rows.filter((row) => {
    const ticker = tickerOf(row);
    const gone = options.removed.indexOf(ticker) >= 0 || ((options.unlaunched ?? []).indexOf(ticker) >= 0 && !(row as { dataFile?: unknown }).dataFile);
    if (!gone || (!options.full && published.indexOf(ticker) >= 0)) return true;
    if (published.indexOf(ticker) >= 0) out.push(ticker);
    return false;
  });
  if (out.length) console.log(`REMOVED FUNDS: ${out.sort().join(', ')}`);
  return kept;
}

/** Deletes funds/<T>/ of the removed funds that have no index row any more. */
export async function deleteRemovedFunds(feedRoot: URL | string, rows: ReadonlyArray<object>, removed: ReadonlyArray<string>): Promise<void> {
  const fs = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const root = feedRoot instanceof URL ? new URL(feedRoot.href.replace(/\/?$/, '/')) : new URL(pathToFileURL(String(feedRoot).replace(/\/?$/, '/')).href);
  const listed = rows.map((row) => String((row as { ticker?: unknown }).ticker));
  for (const ticker of removed) {
    if (listed.indexOf(ticker) < 0 && /^[A-Z0-9][A-Z0-9.-]*$/.test(ticker)) await fs.rm(new URL(`funds/${ticker}/`, root), { recursive: true, force: true });
  }
}
// </removed-funds>
