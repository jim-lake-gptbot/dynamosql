// Classifies every final-Peggy occurrence of the release build (BENCH_TODO section 3, bullet 2).
//
// Driver: node --import tsx difftest/classify-fallbacks.mts [--routes <route-report.json>] [--control <peggy-ids.json>] [--out <dir>]
// Defaults: bench-results/compare.hxsPLC/final-routes/route-report.json, bench-results/peggy-control/peggy-ids.json,
// bench-results/fallback-classes.
//
// Inputs are read only. No build and no timing run here. Warm cost is the control median from the peggy-control run,
// because that run measured the same 392 IDs (no ID moved to a new timing).
// MySQL 8.4 is consulted with PREPARE in the scratch database zz_parser_chk. Table and column errors count as accepted syntax.
//
// Outputs (in --out): classes.json (one record per occurrence) and classes.md (summary).
// The first full-decline reason, position and token come from src/mysql-fast.ts tryFast with diag, as in peggy-blockers.mts.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertManifestIdentity, buildCorpusManifest, readFrozenIdentity } from '../bench/manifest.mjs';

type Disposition = 'legitimate-rejection' | 'unsafe-ambiguity' | 'missing-implementation' | 'supported-syntax-declined';
const DISPOSITIONS: readonly Disposition[] = [
  'legitimate-rejection',
  'unsafe-ambiguity',
  'missing-implementation',
  'supported-syntax-declined',
];
const RECOVERABLE: readonly Disposition[] = ['missing-implementation', 'supported-syntax-declined'];

interface Diag {
  reason?: string;
  pos?: number | null;
  token?: string | null;
}
interface SourceTryFast {
  tryFast: (input: unknown, parseOptions?: unknown, diag?: Diag) => unknown;
  UNSUPPORTED: unknown;
}
interface Occurrence {
  id: string;
  family: string;
  kind: string;
  bytes: number;
  route: string;
  restart: boolean;
  outcome: string;
  digest: string;
}
interface RouteReport {
  schema: string;
  manifestIdentitySha256: string;
  buildSha256: string;
  calls: number;
  distinctSql: number;
  occurrences: Occurrence[];
}
interface ControlRecord {
  id: string;
  fullReason: string;
  usMedian: number;
}
interface MysqlResult {
  syntax: boolean;
  code: string | null;
  message: string | null;
}
interface Rule {
  feature: string;
  re: RegExp;
}
interface Classified {
  id: string;
  family: string;
  restart: boolean;
  outcome: string;
  sqlChars: number;
  sql: string;
  reason: string;
  pos: number | null;
  token: string | null;
  feature: string;
  laterBlockers: string[];
  peerSupported: boolean;
  mysql: MysqlResult;
  controlReason: string;
  controlReasonMatches: boolean;
  disposition: Disposition;
  warmUs: number;
}

const SELF = fileURLToPath(import.meta.url);
const PKG_DIR = path.resolve(path.dirname(SELF), '..');
const SRC_TRYFAST = path.join(PKG_DIR, 'src', 'mysql-fast.ts');
const DEFAULT_ROUTES = path.join(PKG_DIR, 'bench-results', 'compare.hxsPLC', 'final-routes', 'route-report.json');
const DEFAULT_CONTROL = path.join(PKG_DIR, 'bench-results', 'peggy-control', 'peggy-ids.json');
const DEFAULT_OUT = path.join(PKG_DIR, 'bench-results', 'fallback-classes');
const MYSQL_DB = 'zz_parser_chk';
const SYNTAX_CODES = new Set(['1064', '1149']);
const EXPECT = { calls: 25610, distinctSql: 23198, rejected: 7, peggy: 392, peggyDirect: 220, peggyRestart: 172 };
const AMBIGUOUS_REASONS = new Set(['reserved-word', 'qualified-column']);
const NAMED_RERANK = ['named windows', 'UPDATE JOIN', 'SET values', 'INSERT DEFAULT', 'grouped join'];

// Feature rules on the SQL text. Order is the priority used when the reason does not name a feature.
const RULES: Rule[] = [
  { feature: 'named windows', re: /\bWINDOW\s+[\w`]+\s+AS\s*\(/i },
  { feature: 'window functions', re: /\bOVER\s*[(\w]/i },
  { feature: 'UPDATE JOIN', re: /^\s*UPDATE\b[\s\S]*\bJOIN\b/i },
  { feature: 'INSERT DEFAULT', re: /^\s*INSERT\b[\s\S]*\bDEFAULT\b/i },
  { feature: 'INSERT values', re: /^\s*INSERT\b/i },
  { feature: 'SET values', re: /^\s*SET\b/i },
  { feature: 'ALTER', re: /^\s*ALTER\s+TABLE\b/i },
  { feature: 'JSON_TABLE', re: /\bJSON_TABLE\s*\(/i },
  { feature: 'UNION', re: /\bUNION\b/i },
  { feature: 'CTAS', re: /^\s*CREATE\b[\s\S]*\bAS\s*\(?\s*SELECT\b/i },
  { feature: 'grouped join', re: /\(\s*[\w.`]+(\s+AS\s+[\w`]+)?\s+((NATURAL|CROSS|LEFT|RIGHT|INNER)\s+)*(STRAIGHT_JOIN|JOIN)\b/i },
  { feature: 'LATERAL', re: /\bLATERAL\b/i },
  { feature: 'derived table', re: /\b(FROM|JOIN)\s*\(\s*SELECT\b|,\s*\(\s*SELECT\b/i },
  { feature: 'subquery', re: /\(\s*SELECT\b/i },
  { feature: 'JOIN USING', re: /\bJOIN\b[^()]*\bUSING\s*\(/i },
  { feature: 'COLLATE', re: /\bCOLLATE\b/i },
  { feature: 'charset conversion', re: /\bUSING\s+(utf8|latin|binary|ascii|ucs2|utf16)|\bCHARACTER\s+SET\b|\bCHARSET\b/i },
  { feature: 'LIKE ESCAPE', re: /\bESCAPE\b/i },
  { feature: 'SHOW', re: /^\s*SHOW\b/i },
  { feature: 'DROP INDEX', re: /^\s*DROP\s+INDEX\b/i },
  { feature: 'IGNORE modifier', re: /^\s*(UPDATE|DELETE)\s+IGNORE\b/i },
  { feature: 'DELETE multi-table', re: /^\s*DELETE\s+[\w.`]+\s+FROM\b/i },
  { feature: 'ODKU alias', re: /\bAS\s+\w+\s+ON\s+DUPLICATE\s+KEY\b/i },
  { feature: 'session functions', re: /\b(CURRENT_USER|SESSION_USER|SYSTEM_USER)\b|\bUSER\s*\(/i },
  { feature: 'row constructor', re: /\bROW\s*\(|^\s*SELECT\s*\([^)]*,[^)]*\)\s*=\s*\(/i },
  { feature: 'DATE_ADD interval', re: /\bDATE_(ADD|SUB)\s*\(/i },
  { feature: 'SUBSTRING FROM', re: /\bSUBSTRING\s*\([^)]*\bFROM\b/i },
  { feature: 'CAST and CONVERT', re: /\b(CAST|CONVERT)\s*\(/i },
  { feature: 'star with items', re: /\bSELECT\s+\*\s*,/i },
  { feature: 'block comment', re: /\/\*/ },
  { feature: 'CREATE database options', re: /^\s*CREATE\s+DATABASE\b/i },
  {
    feature: 'column types',
    re: /^\s*CREATE\b[\s\S]*\b(UNSIGNED|FIXED|DEC|NUMERIC|BOOL|BOOLEAN|CHARACTER\s+VARYING|DOUBLE\s+PRECISION)\b|^\s*CREATE\b[\s\S]*\b(FLOAT|REAL|BIT|YEAR|TIME|DATETIME|TIMESTAMP|DECIMAL|VARCHAR|CHAR)\s*\(\s*\d/i,
  },
  { feature: 'CREATE table options', re: /^\s*CREATE\b[\s\S]*\b(ENGINE|COMMENT)\s*=/i },
  { feature: 'column defaults', re: /^\s*(CREATE|ALTER)\b[\s\S]*\bDEFAULT\b|\bON\s+UPDATE\b/i },
  { feature: 'key and PK forms', re: /^\s*CREATE\b[\s\S]*\b(PRIMARY\s+KEY|KEY|INDEX|UNIQUE)\b[^,)]*\(/i },
];

// Exact reason to feature. Checked before any SQL rule.
const REASON_EXACT = new Map<string, string>([
  ['set-value', 'SET values'],
  ['set-form', 'SET values'],
  ['subquery', 'subquery'],
  ['subquery-no-from', 'subquery'],
  ['subquery-alias', 'subquery'],
  ['subquery-second', 'subquery'],
  ['scalar-subquery-columns', 'subquery'],
  ['exists-follow', 'subquery'],
  ['derived-close', 'UNION'],
  ['derived-union-from', 'UNION'],
  ['union-derived', 'UNION'],
  ['union-alias-qualifier', 'UNION'],
  ['create-paren-trailing', 'UNION'],
  ['update-form', 'UPDATE JOIN'],
  ['modifier', 'IGNORE modifier'],
  ['delete-form', 'DELETE multi-table'],
  ['default-value', 'column defaults'],
  ['column-option', 'column defaults'],
  ['group-join-kind', 'grouped join'],
  ['join-kind-paren', 'grouped join'],
  ['group-alias', 'grouped join'],
  ['derived-not-select', 'derived table'],
  ['derived-comma', 'derived table'],
  ['derived-alias-count', 'derived table'],
  ['derived-alias', 'derived table'],
  ['derived-inner-from', 'derived table'],
  ['derived-nested', 'derived table'],
  ['derived-using', 'derived table'],
  ['derived-not-last', 'LATERAL'],
  ['lateral-comma', 'LATERAL'],
  ['lateral-not-last', 'LATERAL'],
  ['straight-using', 'JOIN USING'],
  ['create-select', 'CTAS'],
  ['create-database-trailing', 'CREATE database options'],
  ['show-form', 'SHOW'],
  ['drop-kind', 'DROP INDEX'],
  ['collate', 'COLLATE'],
  ['arrow-operand', 'COLLATE'],
  ['char-charset', 'charset conversion'],
  ['convert-operand', 'charset conversion'],
  ['convert-charset', 'charset conversion'],
  ['cast-target', 'charset conversion'],
  ['like-operand', 'LIKE ESCAPE'],
  ['like-escape', 'LIKE ESCAPE'],
  ['type-size', 'column types'],
  ['type-suffix', 'column types'],
  ['column-type', 'column types'],
  ['column-list-end', 'key and PK forms'],
  ['index-column', 'key and PK forms'],
  ['primary-key', 'key and PK forms'],
  ['table-option', 'CREATE table options'],
  ['qualified-column', 'ODKU alias'],
  ['reserved-word', 'reserved word'],
  ['star-with-items', 'star with items'],
  ['row-constructor', 'row constructor'],
  ['date-interval-argument', 'DATE_ADD interval'],
]);

// Token that blocked the statement, used when the reason itself does not name a feature.
const TOKEN_FEATURE: Record<string, (sql: string) => string | undefined> = {
  COLLATE: () => 'COLLATE',
  UNION: () => 'UNION',
  JSON_TABLE: () => 'JSON_TABLE',
  USING: () => 'charset conversion',
  WINDOW: () => 'named windows',
  ESCAPE: () => 'LIKE ESCAPE',
  LATERAL: () => 'LATERAL',
  UNSIGNED: () => 'column types',
  ENGINE: () => 'CREATE table options',
  COMMENT: () => 'CREATE table options',
  IGNORE: () => 'IGNORE modifier',
  ROW: () => 'row constructor',
  DEFAULT: () => 'column defaults',
  USER: () => 'session functions',
  CURRENT_USER: () => 'session functions',
  SESSION_USER: () => 'session functions',
  SYSTEM_USER: () => 'session functions',
  CHARACTER: () => 'charset conversion',
  CHARSET: () => 'charset conversion',
  INTERVAL: () => 'DATE_ADD interval',
  NATURAL: () => 'grouped join',
  FROM: (sql) => (/\bSUBSTRING\s*\(/i.test(sql) ? 'SUBSTRING FROM' : undefined),
};

const argValue = (name: string): string | null => {
  const at = process.argv.indexOf(name);
  return at === -1 || at + 1 >= process.argv.length ? null : process.argv[at + 1];
};
const check = (ok: boolean, message: string): void => {
  if (!ok) throw new Error(`CHECK FAILED: ${message}`);
};
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function featureOf(reason: string, token: string | null, sql: string): string {
  const exact = REASON_EXACT.get(reason);
  if (exact) return exact;
  if (reason === 'window') return /\bWINDOW\s+[\w`]+\s+AS\s*\(/i.test(sql) ? 'named windows' : 'window functions';
  if (reason === 'value-column-ref' || reason === 'row') {
    if (!/^\s*INSERT\b/i.test(sql)) return 'INSERT values';
    return /\bDEFAULT\b/i.test(sql) ? 'INSERT DEFAULT' : 'INSERT values';
  }
  if (reason.startsWith('json-')) return 'JSON_TABLE';
  if (reason.startsWith('alter-')) return 'ALTER';
  if (reason.startsWith('scan:')) return 'scanner';
  if (token !== null && Object.prototype.hasOwnProperty.call(TOKEN_FEATURE, token.toUpperCase())) {
    const f = TOKEN_FEATURE[token.toUpperCase()](sql);
    if (f) return f;
  }
  if (reason === 'function' && token !== null && /^[A-Za-z_]+$/.test(token)) return `function ${token.toUpperCase()}`;
  const hit = RULES.find((r) => r.re.test(sql));
  return hit ? hit.feature : `other:${reason}`;
}

function regexFor(feature: string): RegExp | null {
  const rule = RULES.find((r) => r.feature === feature);
  if (rule) return rule.re;
  if (feature.startsWith('function ')) return new RegExp(`\\b${escapeRe(feature.slice('function '.length))}\\s*\\(`, 'i');
  return null;
}

function mysqlCheck(sql: string): MysqlResult {
  const lit = sql.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  try {
    execFileSync('mysql', [MYSQL_DB, '-e', `PREPARE zz_s FROM '${lit}'`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    });
    return { syntax: false, code: null, message: null };
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    const m = /ERROR (\d+) \(([0-9A-Z]+)\) at line \d+: ([^\n]*)/.exec(stderr);
    if (!m) throw new Error(`mysql check failed without an ERROR line (${stderr.split('\n')[0].slice(0, 120)})`);
    const code = m[1];
    return { syntax: SYNTAX_CODES.has(code), code, message: m[3].slice(0, 200) };
  }
}

function summarize(list: Classified[]): string[] {
  const groups = new Map<string, Classified[]>();
  for (const c of list) {
    if (!groups.has(c.feature)) groups.set(c.feature, []);
    groups.get(c.feature)?.push(c);
  }
  return [...groups.entries()].map(([feature, items]) => {
    const dispCount = (d: Disposition): number => items.filter((x) => x.disposition === d).length;
    const reasons = new Map<string, number>();
    for (const x of items) reasons.set(x.reason, (reasons.get(x.reason) ?? 0) + 1);
    const topReason = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return JSON.stringify({
      feature,
      calls: items.length,
      missing: dispCount('missing-implementation'),
      declined: dispCount('supported-syntax-declined'),
      ambiguous: dispCount('unsafe-ambiguity'),
      rejected: dispCount('legitimate-rejection'),
      restart: items.filter((x) => x.restart).length,
      warmMs: items.reduce((a, x) => a + x.warmUs, 0) / 1000,
      topReason,
    });
  });
}

async function main(): Promise<void> {
  const routesPath = path.resolve(argValue('--routes') ?? DEFAULT_ROUTES);
  const controlPath = path.resolve(argValue('--control') ?? DEFAULT_CONTROL);
  const outDir = path.resolve(argValue('--out') ?? DEFAULT_OUT);
  for (const p of [routesPath, controlPath]) check(existsSync(p), `input does not exist: ${p}`);

  // Manifest identity and order, as in peggy-blockers.mts.
  const frozen = readFrozenIdentity().identitySha256;
  assertManifestIdentity(frozen);
  const manifest = buildCorpusManifest();
  check(manifest.identitySha256 === frozen, 'corpus manifest differs from the frozen identity');
  check(manifest.totals.distinctSql === EXPECT.distinctSql, `distinct SQL ${manifest.totals.distinctSql}`);
  const report = JSON.parse(readFileSync(routesPath, 'utf8')) as RouteReport;
  check(report.manifestIdentitySha256 === frozen, 'route report manifest identity differs');
  check(report.calls === EXPECT.calls && report.occurrences.length === EXPECT.calls, 'occurrence count');
  check(manifest.inputs.length === EXPECT.calls, 'manifest input count');
  report.occurrences.forEach((o, i) => check(o.id === manifest.inputs[i].id, `manifest order differs at ${i}`));
  check(report.occurrences.filter((o) => o.outcome === 'rejected').length === EXPECT.rejected, 'rejection count');
  const peggyOcc = report.occurrences.filter((o) => o.route === 'peggy');
  check(peggyOcc.length === EXPECT.peggy, `peggy finals ${peggyOcc.length}`);
  check(peggyOcc.filter((o) => !o.restart).length === EXPECT.peggyDirect, 'direct peggy finals');
  check(peggyOcc.filter((o) => o.restart).length === EXPECT.peggyRestart, 'restarted peggy finals');
  const sqlById = new Map<string, string>(manifest.inputs.map((x) => [x.id, x.sql]));
  const control = JSON.parse(readFileSync(controlPath, 'utf8')) as ControlRecord[];
  const controlById = new Map<string, ControlRecord>(control.map((c) => [c.id, c]));

  // Source diagnostic and acceptance of every distinct SQL, for peer checks.
  const src = (await import(pathToFileURL(SRC_TRYFAST).href)) as SourceTryFast;
  const acceptedSql: string[] = [];
  const seenSql = new Set<string>();
  for (const { sql } of manifest.inputs) {
    if (seenSql.has(sql)) continue;
    seenSql.add(sql);
    if (src.tryFast(sql) !== src.UNSUPPORTED) acceptedSql.push(sql);
  }
  const peerMemo = new Map<string, boolean>();
  const peerSupported = (feature: string): boolean => {
    const memo = peerMemo.get(feature);
    if (memo !== undefined) return memo;
    const re = regexFor(feature);
    const ok = re !== null && acceptedSql.some((s) => re.test(s));
    peerMemo.set(feature, ok);
    return ok;
  };

  // Scratch database for MySQL PREPARE checks.
  execFileSync('mysql', ['-e', `CREATE DATABASE IF NOT EXISTS ${MYSQL_DB}`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  const mysqlMemo = new Map<string, MysqlResult>();

  const classified: Classified[] = [];
  for (const o of peggyOcc) {
    const sql = sqlById.get(o.id);
    if (sql === undefined) throw new Error(`no SQL for ${o.id}`);
    const diag: Diag = {};
    check(src.tryFast(sql, undefined, diag) === src.UNSUPPORTED, `${o.id} is accepted by source tryFast`);
    const reason = diag.reason;
    check(typeof reason === 'string' && reason.length > 0, `no decline reason for ${o.id}`);
    const token = diag.token ?? null;
    const ctl = controlById.get(o.id);
    check(ctl !== undefined, `no control timing for ${o.id}`);
    let mysql = mysqlMemo.get(sql);
    if (!mysql) {
      mysql = mysqlCheck(sql);
      mysqlMemo.set(sql, mysql);
    }
    const feature = featureOf(reason, token, sql);
    const laterBlockers = RULES.filter((r) => r.feature !== feature && r.re.test(sql)).map((r) => r.feature);
    const c: Classified = {
      id: o.id,
      family: o.family,
      restart: o.restart,
      outcome: o.outcome,
      sqlChars: sql.length,
      sql,
      reason,
      pos: diag.pos ?? null,
      token,
      feature,
      laterBlockers,
      peerSupported: peerSupported(feature),
      mysql,
      controlReason: ctl.fullReason,
      controlReasonMatches: ctl.fullReason === reason,
      disposition: 'missing-implementation',
      warmUs: ctl.usMedian,
    };
    if (o.outcome === 'rejected') c.disposition = 'legitimate-rejection';
    else if (mysql.syntax) c.disposition = 'legitimate-rejection';
    else if (AMBIGUOUS_REASONS.has(reason)) c.disposition = 'unsafe-ambiguity';
    else c.disposition = c.peerSupported ? 'supported-syntax-declined' : 'missing-implementation';
    classified.push(c);
  }

  // Every occurrence must carry a known disposition.
  check(classified.length === EXPECT.peggy, 'classified count');
  const unclassified = classified.filter((c) => !DISPOSITIONS.includes(c.disposition));
  check(unclassified.length === 0, `${unclassified.length} occurrences unclassified`);
  const controlMismatch = classified.filter((c) => !c.controlReasonMatches).length;

  const count = (d: Disposition): number => classified.filter((c) => c.disposition === d).length;
  const mysqlAcceptedRejected = classified.filter((c) => c.outcome === 'rejected' && !c.mysql.syntax);
  const peggyAcceptedMysqlRejected = classified.filter((c) => c.outcome !== 'rejected' && c.mysql.syntax);

  // Ranking of recoverable features by summed warm cost.
  const recoverable = classified.filter((c) => RECOVERABLE.includes(c.disposition));
  const rows = summarize(recoverable).map((s) => JSON.parse(s) as {
    feature: string; calls: number; missing: number; declined: number; ambiguous: number; rejected: number; restart: number; warmMs: number; topReason: string;
  });
  rows.sort((a, b) => b.warmMs - a.warmMs || b.calls - a.calls);
  const rankOf = new Map<string, number>(rows.map((r, i) => [r.feature, i + 1]));

  const allGroups = summarize(classified).map((s) => JSON.parse(s) as { feature: string; calls: number; warmMs: number });
  const totalMs = classified.reduce((a, c) => a + c.warmUs / 1000, 0);
  const recoverableMs = recoverable.reduce((a, c) => a + c.warmUs / 1000, 0);

  const lines: string[] = [];
  lines.push('# Final Peggy occurrence classes');
  lines.push('');
  lines.push(`Route report: ${path.relative(PKG_DIR, routesPath)} (manifest ${frozen.slice(0, 12)}, build ${report.buildSha256.slice(0, 12)}).`);
  lines.push(`Control timing: ${path.relative(PKG_DIR, controlPath)}. Every one of the ${EXPECT.peggy} Peggy finals has a control median. No ID was re-measured.`);
  lines.push(`Reason cross-check against control: ${controlMismatch} mismatches.`);
  lines.push(`Warm cost of all ${EXPECT.peggy} finals: ${totalMs.toFixed(2)} ms per pass. Recoverable groups: ${recoverableMs.toFixed(2)} ms.`);
  lines.push('');
  lines.push('## Dispositions');
  lines.push('');
  lines.push('| disposition | occurrences | warm ms |');
  lines.push('| --- | ---: | ---: |');
  for (const d of DISPOSITIONS) {
    const ms = classified.filter((c) => c.disposition === d).reduce((a, c) => a + c.warmUs / 1000, 0);
    lines.push(`| ${d} | ${count(d)} | ${ms.toFixed(3)} |`);
  }
  lines.push('');
  lines.push('## Recoverable groups by feature (missing-implementation and supported-syntax-declined), ranked by warm ms');
  lines.push('');
  lines.push('| rank | feature | calls | missing | declined | ambiguous | rejected | restart | warm ms | top first-decline reason |');
  lines.push('| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  rows.forEach((r, i) => {
    lines.push(`| ${i + 1} | ${r.feature} | ${r.calls} | ${r.missing} | ${r.declined} | ${r.ambiguous} | ${r.rejected} | ${r.restart} | ${r.warmMs.toFixed(3)} | ${r.topReason} |`);
  });
  lines.push('');
  lines.push('## Named re-rank');
  lines.push('');
  lines.push('| feature | rank among recoverable | calls | warm ms | group disposition |');
  lines.push('| --- | ---: | ---: | ---: | --- |');
  for (const name of NAMED_RERANK) {
    const g = allGroups.find((x) => x.feature === name);
    const r = rows.find((x) => x.feature === name);
    const disp = r ? `missing ${r.missing}, declined ${r.declined}` : 'none recoverable';
    lines.push(`| ${name} | ${rankOf.get(name) ?? 'n/a'} | ${g ? g.calls : 0} | ${g ? g.warmMs.toFixed(3) : '0.000'} | ${disp} |`);
  }
  lines.push('');
  lines.push('## Unresolved (not recoverable)');
  lines.push('');
  for (const d of ['legitimate-rejection', 'unsafe-ambiguity'] as const) {
    const items = classified.filter((c) => c.disposition === d);
    lines.push(`### ${d}: ${items.length}`);
    const byReason = new Map<string, Classified[]>();
    for (const c of items) {
      if (!byReason.has(c.reason)) byReason.set(c.reason, []);
      byReason.get(c.reason)?.push(c);
    }
    for (const [reason, list] of [...byReason.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const ids = list.length <= 8 ? ` ids: ${list.map((c) => c.id).join(', ')}` : '';
      lines.push(`- ${reason}: ${list.length}.${ids}`);
    }
    lines.push('');
  }
  lines.push('## Checks against MySQL 8.4 (PREPARE in zz_parser_chk)');
  lines.push('');
  lines.push(`- Frozen-Peggy rejections that MySQL PREPARE accepts: ${mysqlAcceptedRejected.length}.${mysqlAcceptedRejected.length ? ' ids: ' + mysqlAcceptedRejected.map((c) => `${c.id} (${c.mysql.code ?? 'ok'})`).join(', ') : ''}`);
  lines.push(`- Peggy-accepted statements that MySQL rejects with a syntax error: ${peggyAcceptedMysqlRejected.length}.${peggyAcceptedMysqlRejected.length ? ' ids: ' + peggyAcceptedMysqlRejected.map((c) => `${c.id} (${c.mysql.code})`).join(', ') : ''}`);
  lines.push('');
  lines.push('## Method notes');
  lines.push('');
  lines.push('- Feature: exact reason first, then the reason prefix, then the blocking token, then the first SQL rule that matches. `laterBlockers` lists every other SQL rule that matches.');
  lines.push('- supported-syntax-declined: another distinct manifest statement with the same feature rule is accepted by source tryFast. Otherwise missing-implementation. This is a feature-level check, not a shape-level check.');
  lines.push('- unsafe-ambiguity: reserved-word and qualified-column declines, where the keyword or alias role depends on grammar context.');
  lines.push('- Warm cost uses control medians (µs). These were measured on the control build, not on the release build.');

  const md = lines.join('\n') + '\n';
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'classes.md'), md);
  writeFileSync(
    path.join(outDir, 'classes.json'),
    JSON.stringify(
      {
        schema: 'node-sql-parser-fallback-classes/v1',
        manifestIdentitySha256: frozen,
        buildSha256: report.buildSha256,
        counts: Object.fromEntries(DISPOSITIONS.map((d) => [d, count(d)])),
        controlReasonMismatches: controlMismatch,
        occurrences: classified.map((c) => ({
          id: c.id,
          family: c.family,
          route: 'peggy',
          direct: c.restart ? 'restart' : 'direct',
          outcome: c.outcome,
          sqlChars: c.sqlChars,
          sql: c.sql,
          firstDecline: { reason: c.reason, pos: c.pos, token: c.token },
          feature: c.feature,
          laterBlockers: c.laterBlockers,
          mysql: c.mysql,
          peerSupported: c.peerSupported,
          disposition: c.disposition,
          warmUsMedian: c.warmUs,
        })),
        recoverableRanking: rows,
      },
      null,
      1,
    ),
  );
  console.log(md);
  console.log(`written to ${outDir}: classes.json, classes.md`);
}

await main();
