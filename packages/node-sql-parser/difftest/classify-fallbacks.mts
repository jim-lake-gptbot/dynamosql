// Classifies every final-Peggy occurrence of the release build (BENCH_TODO section 3, bullet 2).
//
// Driver: node --import tsx difftest/classify-fallbacks.mts --routes <route-report.json> --control <peggy-ids.json> --out <dir>
// All three arguments are required. Nothing is defaulted.
//
// --control is the peggy-ids.json written by difftest/peggy-blockers.mts. Its provenance.json (same directory)
// must name the same build, route report and manifest. Expected counts come from the route report.
//
// Inputs are read only. No build and no timing run here. Warm cost is the control median from --control.
// MySQL 8.4 PREPARE checks are optional. They run only when CLASSIFY_MYSQL_DB is set to a scratch database
// whose name starts with zz_ (for example zz_parser_chk). The script creates that database when it is missing,
// drops it at the end only if this run created it, and never touches other databases. Without the variable,
// MySQL-dependent outcomes are marked 'unknown' and the run continues.
//
// Outputs (in --out): classes.json (one record per occurrence) and classes.md (summary).
// The first full-decline reason, position and token come from src/mysql-fast.ts tryFast with diag, as in peggy-blockers.mts.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  controlSha256: string;
  calls: number;
  distinctSql: number;
  routeCounts: Record<string, number>;
  restartCounts: Record<string, number>;
  occurrences: Occurrence[];
}
interface ControlRecord {
  id: string;
  family: string;
  route: string;
  direct: string;
  fullReason: string;
  usMedian: number;
}
interface Provenance {
  schema: string;
  buildSha256: string;
  routesSha256: string;
  manifestIdentitySha256: string;
  peggyFinals: number;
  peggyDirect: number;
  peggyRestart: number;
}
// checked is false when no MySQL target is configured. Then syntax is null and the outcome is 'unknown'.
interface MysqlResult {
  checked: boolean;
  syntax: boolean | null;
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
const ROUTE_REPORT_SCHEMA = 'node-sql-parser-route-report/v3';
const PROVENANCE_SCHEMA = 'node-sql-parser-peggy-blockers/v1';
const MYSQL_DB = process.env.CLASSIFY_MYSQL_DB ?? null;
const SYNTAX_CODES = new Set(['1064', '1149']);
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
  if (at === -1) return null;
  const v = process.argv[at + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
  return v;
};
const requireArg = (name: string): string => {
  const v = argValue(name);
  if (!v) throw new Error(`missing required argument ${name} <path>`);
  return v;
};
const check = (ok: boolean, message: string): void => {
  if (!ok) throw new Error(`CHECK FAILED: ${message}`);
};
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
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

const UNKNOWN_MYSQL: MysqlResult = { checked: false, syntax: null, code: null, message: null };

// Runs PREPARE in MYSQL_DB. Only called when MYSQL_DB is set.
function mysqlCheck(sql: string, db: string): MysqlResult {
  const lit = sql.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  try {
    execFileSync('mysql', [db, '-e', `PREPARE zz_s FROM '${lit}'`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    });
    return { checked: true, syntax: false, code: null, message: null };
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    const m = /ERROR (\d+) \(([0-9A-Z]+)\) at line \d+: ([^\n]*)/.exec(stderr);
    if (!m) throw new Error(`mysql check failed without an ERROR line (${stderr.split('\n')[0].slice(0, 120)})`);
    const code = m[1];
    return { checked: true, syntax: SYNTAX_CODES.has(code), code, message: m[3].slice(0, 200) };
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
      mysqlUnknown: items.filter((x) => !x.mysql.checked).length,
      warmMs: items.reduce((a, x) => a + x.warmUs, 0) / 1000,
      topReason,
    });
  });
}

// Creates the scratch database when it is missing. Returns true when this run created it.
function ensureScratchDb(db: string): boolean {
  const q = `SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = '${db}'`;
  const before = execFileSync('mysql', ['-N', '-B', '-e', q], { encoding: 'utf8', timeout: 20000 }).trim();
  if (before !== '0') return false;
  execFileSync('mysql', ['-e', `CREATE DATABASE \`${db}\``], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
  return true;
}

async function main(): Promise<void> {
  const routesPath = path.resolve(requireArg('--routes'));
  const controlPath = path.resolve(requireArg('--control'));
  const outDir = path.resolve(requireArg('--out'));
  for (const p of [routesPath, controlPath]) check(existsSync(p), `input does not exist: ${p}`);
  const provenancePath = path.join(path.dirname(controlPath), 'provenance.json');
  check(existsSync(provenancePath), `provenance.json next to --control is missing: ${provenancePath}`);
  if (MYSQL_DB !== null) {
    check(/^zz_[A-Za-z0-9_]+$/.test(MYSQL_DB), `CLASSIFY_MYSQL_DB must be a zz_ scratch database name, got ${MYSQL_DB}`);
  }

  // Manifest identity and order, as in peggy-blockers.mts.
  const frozen = readFrozenIdentity().identitySha256;
  assertManifestIdentity(frozen);
  const manifest = buildCorpusManifest();
  check(manifest.identitySha256 === frozen, 'corpus manifest differs from the frozen identity');
  const report = JSON.parse(readFileSync(routesPath, 'utf8')) as RouteReport;
  check(report.schema === ROUTE_REPORT_SCHEMA, `route report schema is ${report.schema}`);
  check(report.manifestIdentitySha256 === frozen, 'route report manifest identity differs');
  check(report.calls === manifest.inputs.length && report.occurrences.length === manifest.inputs.length,
    `route report has ${report.occurrences.length} occurrences, manifest has ${manifest.inputs.length}`);
  check(report.distinctSql === manifest.totals.distinctSql, `distinct SQL ${manifest.totals.distinctSql} differs from route report ${report.distinctSql}`);
  report.occurrences.forEach((o, i) => check(o.id === manifest.inputs[i].id, `manifest order differs at ${i}`));
  const rejectedCount = report.occurrences.filter((o) => o.outcome === 'rejected').length;
  const peggyOcc = report.occurrences.filter((o) => o.route === 'peggy');
  const peggyDirectCount = peggyOcc.filter((o) => !o.restart).length;
  const peggyRestartCount = peggyOcc.filter((o) => o.restart).length;
  check(report.routeCounts.peggy === peggyOcc.length, `routeCounts.peggy ${report.routeCounts.peggy} differs from occurrences ${peggyOcc.length}`);
  check(report.restartCounts.peggy === peggyRestartCount, 'restartCounts.peggy differs from occurrences');

  // The control file must come from the same build and route report.
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8')) as Provenance;
  check(provenance.schema === PROVENANCE_SCHEMA, `provenance schema is ${provenance.schema}`);
  check(provenance.buildSha256 === report.buildSha256, 'control was measured on a different build than the route report');
  check(provenance.routesSha256 === sha256(readFileSync(routesPath)), 'control was measured from a different route report (stale)');
  check(provenance.manifestIdentitySha256 === frozen, 'control manifest identity differs');
  check(provenance.peggyFinals === peggyOcc.length && provenance.peggyDirect === peggyDirectCount && provenance.peggyRestart === peggyRestartCount,
    'provenance counts differ from the route report');

  const sqlById = new Map<string, string>(manifest.inputs.map((x) => [x.id, x.sql]));
  // peggy-ids.json also holds the AST-only finals that source tryFast declines. Only the Peggy finals are classified here.
  const control = (JSON.parse(readFileSync(controlPath, 'utf8')) as ControlRecord[]).filter((c) => c.route === 'peggy');
  const controlById = new Map<string, ControlRecord>(control.map((c) => [c.id, c]));
  check(control.length === peggyOcc.length && controlById.size === peggyOcc.length,
    `control has ${control.length} Peggy records, route report has ${peggyOcc.length} Peggy finals`);
  const peggyIdsInOrder = peggyOcc.map((o) => o.id);
  check(JSON.stringify(control.map((c) => c.id)) === JSON.stringify(peggyIdsInOrder),
    'control IDs are not the Peggy finals in manifest order');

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

  // Optional scratch database for MySQL PREPARE checks. Created here only if missing, dropped below only if created here.
  let createdScratch = false;
  if (MYSQL_DB !== null) createdScratch = ensureScratchDb(MYSQL_DB);
  const mysqlMemo = new Map<string, MysqlResult>();
  const mysqlFor = (sql: string): MysqlResult => {
    if (MYSQL_DB === null) return UNKNOWN_MYSQL;
    let r = mysqlMemo.get(sql);
    if (!r) {
      r = mysqlCheck(sql, MYSQL_DB);
      mysqlMemo.set(sql, r);
    }
    return r;
  };

  try {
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
      const mysql = mysqlFor(sql);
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
      else if (mysql.syntax === true) c.disposition = 'legitimate-rejection';
      else if (AMBIGUOUS_REASONS.has(reason)) c.disposition = 'unsafe-ambiguity';
      else c.disposition = c.peerSupported ? 'supported-syntax-declined' : 'missing-implementation';
      classified.push(c);
    }

    // Every occurrence must carry a known disposition.
    check(classified.length === peggyOcc.length, 'classified count');
    const unclassified = classified.filter((c) => !DISPOSITIONS.includes(c.disposition));
    check(unclassified.length === 0, `${unclassified.length} occurrences unclassified`);
    const controlMismatch = classified.filter((c) => !c.controlReasonMatches).length;
    const count = (d: Disposition): number => classified.filter((c) => c.disposition === d).length;
    const mysqlUnknown = classified.filter((c) => !c.mysql.checked).length;
    const mysqlAcceptedRejected = classified.filter((c) => c.outcome === 'rejected' && c.mysql.syntax === false);
    const peggyAcceptedMysqlRejected = classified.filter((c) => c.outcome !== 'rejected' && c.mysql.syntax === true);

    // Ranking of recoverable features by summed warm cost.
    const recoverable = classified.filter((c) => RECOVERABLE.includes(c.disposition));
    const rows = summarize(recoverable).map((s) => JSON.parse(s) as {
      feature: string; calls: number; missing: number; declined: number; ambiguous: number; rejected: number;
      restart: number; mysqlUnknown: number; warmMs: number; topReason: string;
    });
    rows.sort((a, b) => b.warmMs - a.warmMs || b.calls - a.calls);
    const rankOf = new Map<string, number>(rows.map((r, i) => [r.feature, i + 1]));

    const allGroups = summarize(classified).map((s) => JSON.parse(s) as { feature: string; calls: number; warmMs: number });
    const totalMs = classified.reduce((a, c) => a + c.warmUs / 1000, 0);
    const recoverableMs = recoverable.reduce((a, c) => a + c.warmUs / 1000, 0);

    const mysqlLine = MYSQL_DB === null
      ? `- Not run: CLASSIFY_MYSQL_DB is not set. ${mysqlUnknown} occurrences have MySQL outcome 'unknown'. Dispositions that depend on MySQL syntax use the SQL rules only.`
      : `- Run in ${MYSQL_DB}. Unchecked occurrences: ${mysqlUnknown}.`;

    const lines: string[] = [];
    lines.push('# Final Peggy occurrence classes');
    lines.push('');
    lines.push(`Route report: ${path.relative(PKG_DIR, routesPath)} (manifest ${frozen.slice(0, 12)}, build ${report.buildSha256.slice(0, 12)}).`);
    lines.push(`Control timing: ${path.relative(PKG_DIR, controlPath)}, measured on the same build and route report (provenance checked). Every one of the ${peggyOcc.length} Peggy finals has a control median. No ID was re-measured.`);
    lines.push(`Reason cross-check against control: ${controlMismatch} mismatches.`);
    lines.push(`Warm cost of all ${peggyOcc.length} finals: ${totalMs.toFixed(2)} ms per pass. Recoverable groups: ${recoverableMs.toFixed(2)} ms.`);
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
    lines.push('| rank | feature | calls | missing | declined | ambiguous | rejected | restart | mysql unknown | warm ms | top first-decline reason |');
    lines.push('| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    rows.forEach((r, i) => {
      lines.push(`| ${i + 1} | ${r.feature} | ${r.calls} | ${r.missing} | ${r.declined} | ${r.ambiguous} | ${r.rejected} | ${r.restart} | ${r.mysqlUnknown} | ${r.warmMs.toFixed(3)} | ${r.topReason} |`);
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
    lines.push('## Checks against MySQL 8.4 (PREPARE)');
    lines.push('');
    lines.push(mysqlLine);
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
          schema: 'node-sql-parser-fallback-classes/v2',
          manifestIdentitySha256: frozen,
          buildSha256: report.buildSha256,
          routesSha256: provenance.routesSha256,
          mysqlChecked: MYSQL_DB !== null,
          mysqlUnknown,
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
  } finally {
    if (MYSQL_DB !== null && createdScratch) {
      execFileSync('mysql', ['-e', `DROP DATABASE IF EXISTS \`${MYSQL_DB}\``], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    }
  }
}

await main();
