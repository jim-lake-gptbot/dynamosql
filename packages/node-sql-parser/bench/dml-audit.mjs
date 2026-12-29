// Task 2.1: repeatable, UNTIMED audit of fast-parser fallbacks over the frozen corpus.
//
// Usage (from the package directory, after `source bench-results/run-env.sh`):
//   node bench/dml-audit.mjs [--corpus <dir>] [--out <dir>] [--control <dir>]
// Defaults: --corpus $CORPUS, --out bench-results/audit-2.1, --control $CONTROL_DIR.
//
// What it does (no timings, deterministic output):
//   0. Snapshot-isolate inputs against concurrent rebuilds: double-copy each bundle,
//      sha256 both copies, re-copy until equal, import only the accepted copy. The
//      accepted sha256 values are recorded in the audit header.
//   1. Build the corpus manifest and fail on drift from bench/manifest.identity.json.
//   2. Peggy pass (trap off): classify every id×api as accepted/rejected with the
//      snapshot peggy build. Family classification is copied from bench/dml-subsets.mjs
//      (Peggy stmt.type, TABLE special case, batch rule, DML set = insert/replace/update/
//      delete/select/values/call/load_data + table) so the dml/ddl partition is identical.
//      Batches additionally record whether ANY statement is DML (0 batches in this corpus).
//   3. Trap pass (MYSQL_FAST_ONLY_TRAP=1): release astify/parse per id×api; FastOnlyTrap
//      records {reason, pos}; any other throw is a finding (must be zero: the trap fires
//      before Peggy can raise a parse error).
//   4. Parity pass (trap unset): release vs peggy re-run, util.isDeepStrictEqual on the
//      raw results; rejected ids compared by error name+message. Also re-checks that the
//      peggy re-run reproduces the pass-2 record (determinism of this audit).
//   5. Cross-reference with $CONTROL_DIR/families.json (all/dml/ddl/peggy144/restarts) and
//      $CONTROL_DIR/routes/{route-report.json,subsets.json}: partition equality, trap-miss
//      overlaps, peggy144 DML split, restarts∩peggy144.
//   6. Outputs in --out: audit.json (header+summary+records), misses-by-reason.json,
//      audit-families.json (families.json-compatible: all/dml/ddl + miss-dml-<reason> /
//      miss-nondml-<reason> keys usable by difftest/subset-timing.mts --ids; the frozen
//      control families.json is never modified). Reruns are byte-stable below the header.
//
// Reason legend (from src/mysql-fast.ts and src/mysql-fast/, source read-only here):
//   The trap is thrown in guardPeggy (:850) whenever the release build enters its Peggy
//   fallback; the reason is the first decline recorded on the diagnostic during a re-run
//   of tryFast (public route, includeLocations-false options).
//   not-string                 tryFastRoute :330 — input is not a string.
//   options                    tryFastRoute :331 — parseOptions not undefined and not exactly {includeLocations:false} (isDefaultOptions :152). The sanity assert uses this reason.
//   comment                    tryFastRoute :333 — prepareFastInput :342 (stripClientWrapping) saw an unterminated leading comment/wrapper.
//   tail-semicolon             finishPrepared :370 — terminatedShape :309 could not decide whether the last ';' terminates.
//   explain-format             tryExplain :486-498 — EXPLAIN FORMAT= value not in the accepted shape.
//   not-select                 tryFastStatementInner :416 — leading keyword outside the verb dispatch (not SELECT/paren/WITH).
//   unknown                    any route wrapper whose inner decline carried no reason (parsed.decline ?? {reason:'unknown'}).
//   fast-accepted-on-recheck   guardPeggy :855 — Parser.astify entered Peggy through the AST-only entry (astOnly :787, whose internal routes run with collectMeta=false) but the public tryFast re-run ACCEPTS. The internal reason there is 'ast-only' (expressions.ts:1054, select.ts:338, object-prototype column names), which never reaches the diag because astOnly passes undefined; this reason marks a route mismatch, not a real decline. It can trap astify while parse stays on the fast path.
//   <other>                    first-decline reasons from the route parsers under src/mysql-fast/, recorded by context.ts fail() (:102) — hundreds of specific strings (unexpected-token, trailing-token, column-option, …); scanner lex failures appear as scan:<reason> (tokens.ts:103).

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCorpusManifest, readFrozenIdentity } from './manifest.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APIS = ['astify', 'parse'];
const OPTIONS = { database: 'MySQL' };
// The documented sanity trap: non-default parseOptions always declines into Peggy.
const SANITY_OPTIONS = { database: 'MySQL', parseOptions: { includeLocations: true } };
const DML_FAMILIES = new Set(['insert', 'replace', 'update', 'delete', 'select', 'values', 'call', 'load_data']);
const isDmlFamily = (family) => DML_FAMILIES.has(family) || family === 'table';

// --- copied verbatim from bench/dml-subsets.mjs / bench/dml-routes.mjs (no import from them) ---
// Peggy represents standalone TABLE as SELECT *.
function astType(stmt, sql) {
  return stmt.type === 'select' && /^\s*TABLE\b/i.test(sql) ? 'table' : stmt.type;
}
// -----------------------------------------------------------------------------------------------

function argValue(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`);
  return v;
}

const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const sha16 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

function errorInfo(err) {
  const offset = err && err.location && err.location.start && err.location.start.offset;
  return {
    name: (err && err.name) || 'unknown',
    message: String((err && err.message) || err),
    pos: typeof offset === 'number' ? offset : null,
  };
}
const errorKey = (info) => `${info.name}|${info.message}`;

// Double-copy until the two reads agree, so a concurrent rebuild cannot land mid-copy.
function snapshotBundle(src, outDir, name) {
  const finalPath = path.join(outDir, name);
  const a = `${finalPath}.rel1`;
  const b = `${finalPath}.rel2`;
  let last = [null, null];
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    cpSync(src, a);
    cpSync(src, b);
    last = [sha256File(a), sha256File(b)];
    if (last[0] === last[1]) {
      renameSync(a, finalPath);
      rmSync(b, { force: true });
      return { source: src, file: finalPath, sha256: last[0], attempts: attempt };
    }
  }
  throw new Error(`snapshot of ${src} did not stabilize in 20 attempts: ${last.join(' vs ')}`);
}

async function importParser(file) {
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.Parser !== 'function') throw new Error(`${file} does not export Parser`);
  return new mod.Parser();
}

function assertReleaseTraps(release) {
  process.env.MYSQL_FAST_ONLY_TRAP = '1';
  try {
    for (const api of APIS) {
      let trapped = null;
      try {
        release[api]('SELECT 1', SANITY_OPTIONS);
      } catch (err) {
        trapped = err;
      }
      if (!trapped || trapped.name !== 'FastOnlyTrap') {
        throw new Error(`release ${api} did not trap with MYSQL_FAST_ONLY_TRAP=1 (got ${trapped ? trapped.name : 'no throw'})`);
      }
    }
  } finally {
    delete process.env.MYSQL_FAST_ONLY_TRAP;
  }
}

const REASON_LEGEND = {
  'not-string': 'tryFast input guard: not a string.',
  'options': 'parseOptions not undefined / not exactly {includeLocations:false}.',
  'comment': 'unterminated leading comment or client wrapper (prepareFastInput null).',
  'tail-semicolon': 'parsed, but undecidable whether the last ";" terminates (terminatedShape SEMI_UNDECIDED).',
  'explain-format': 'EXPLAIN FORMAT= option outside the accepted shape.',
  'not-select': 'leading keyword outside the verb dispatch and not SELECT/paren/WITH.',
  'unknown': 'inner decline carried no reason.',
  'fast-accepted-on-recheck': 'astify entered Peggy through the AST-only entry (internal reason ast-only) but the public tryFast re-run accepts; route mismatch, parse stays fast.',
  '<other>': 'first decline from a route parser in src/mysql-fast/ (context.ts fail(), hundreds of literals); scanner failures as scan:<reason>.',
};

async function main() {
  const corpusArg = argValue('--corpus');
  const corpusDir = corpusArg ? path.resolve(corpusArg) : (process.env.CORPUS ? path.resolve(process.env.CORPUS) : undefined);
  const outDir = path.resolve(argValue('--out', path.join(PACKAGE_DIR, 'bench-results', 'audit-2.1')));
  const controlArg = argValue('--control');
  const controlDir = controlArg ? path.resolve(controlArg) : (process.env.CONTROL_DIR ? path.resolve(process.env.CONTROL_DIR) : null);
  mkdirSync(outDir, { recursive: true });

  // 1. Manifest, identity-gated like bench/dml-subsets.mjs.
  const frozen = readFrozenIdentity();
  const manifest = buildCorpusManifest(corpusDir);
  if (manifest.identitySha256 !== frozen.identitySha256) {
    throw new Error(`manifest drift: corpus regenerates ${manifest.identitySha256}, frozen ${frozen.identitySha256}`);
  }
  const inputs = manifest.inputs;

  // 0. Snapshots. Release = current build; $CONTROL_DIR/mysql.mjs is snapshotted too and
  //    used only if the working-tree build cannot import or cannot trap.
  const peggySnap = snapshotBundle(path.join(PACKAGE_DIR, 'bench-results', 'peggy-build', 'mysql.mjs'), outDir, 'snap-peggy.mjs');
  let releaseSnap = snapshotBundle(path.join(PACKAGE_DIR, 'build', 'mysql.mjs'), outDir, 'snap-release.mjs');
  let releaseSource = 'build/mysql.mjs';
  let releaseLoadError = null;
  let release = null;
  try {
    release = await importParser(releaseSnap.file);
    assertReleaseTraps(release);
  } catch (err) {
    releaseLoadError = `${releaseSource}: ${err.message}`;
    if (!controlDir) throw err;
    releaseSnap = snapshotBundle(path.join(controlDir, 'mysql.mjs'), outDir, 'snap-release.mjs');
    releaseSource = `${path.relative(PACKAGE_DIR, path.join(controlDir, 'mysql.mjs'))} (fallback: ${releaseLoadError})`;
    release = await importParser(releaseSnap.file);
    assertReleaseTraps(release);
  }
  const peggy = await importParser(peggySnap.file);

  const records = new Map();
  const rejected = [];
  const familyCounts = {};

  // 2. Peggy pass.
  for (const { id, sql } of inputs) {
    const rec = { id, family: null, batch: false, dml: false, anyDml: false, stmtTypes: null, peggy: {}, trap: {}, parity: {} };
    let ast;
    let astErr = null;
    try {
      ast = peggy.astify(sql, OPTIONS);
    } catch (err) {
      astErr = err;
    }
    if (astErr) {
      rec.peggy.astify = { accepted: false, error: errorInfo(astErr) };
      rec.family = '(rejected)';
      rejected.push(id);
    } else {
      const stmts = Array.isArray(ast) ? ast : [ast];
      rec.peggy.astify = { accepted: true, sha: sha16(ast) };
      if (stmts.length === 1) {
        rec.family = astType(stmts[0], sql);
        rec.dml = isDmlFamily(rec.family);
        rec.anyDml = rec.dml;
      } else {
        // Partition-compatible with dml-subsets (batch is never dml), plus the
        // "any statement DML" fact for batch calls.
        rec.batch = true;
        rec.family = 'batch';
        rec.stmtTypes = stmts.map((s) => s.type);
        rec.dml = false;
        rec.anyDml = rec.stmtTypes.some(isDmlFamily);
      }
    }
    try {
      const parsed = peggy.parse(sql, OPTIONS);
      rec.peggy.parse = { accepted: true, sha: sha16(parsed) };
    } catch (err) {
      rec.peggy.parse = { accepted: false, error: errorInfo(err) };
    }
    familyCounts[rec.family] = (familyCounts[rec.family] || 0) + 1;
    records.set(id, rec);
  }

  // 3. Trap pass.
  const findings = []; // unexpected non-trap release throws (must be zero)
  process.env.MYSQL_FAST_ONLY_TRAP = '1';
  try {
    for (const { id, sql } of inputs) {
      const rec = records.get(id);
      for (const api of APIS) {
        try {
          release[api](sql, OPTIONS);
          rec.trap[api] = { trapped: false };
        } catch (err) {
          if (err && err.name === 'FastOnlyTrap') {
            rec.trap[api] = { trapped: true, reason: err.reason, pos: err.pos ?? null };
          } else {
            rec.trap[api] = { trapped: false, error: errorInfo(err) };
            findings.push({ id, api, error: errorInfo(err) });
          }
        }
      }
    }
  } finally {
    delete process.env.MYSQL_FAST_ONLY_TRAP;
  }

  // 4. Parity pass (trap unset).
  const parityDiffs = [];
  const peggyNondet = [];
  for (const { id, sql } of inputs) {
    const rec = records.get(id);
    for (const api of APIS) {
      let p = { accepted: false, error: null };
      try {
        const value = api === 'astify' ? peggy.astify(sql, OPTIONS) : peggy.parse(sql, OPTIONS);
        p = { accepted: true, value, sha: sha16(value) };
      } catch (err) {
        p = { accepted: false, error: errorInfo(err) };
      }
      const prior = rec.peggy[api];
      const same = prior.accepted === p.accepted && (!prior.accepted || prior.sha === p.sha);
      if (!same) peggyNondet.push({ id, api });
      let r;
      try {
        r = { accepted: true, value: release[api](sql, OPTIONS) };
      } catch (err) {
        r = { accepted: false, error: errorInfo(err) };
      }
      let outcome;
      if (p.accepted && r.accepted) outcome = isDeepStrictEqual(r.value, p.value) ? 'ok' : 'diff';
      else if (!p.accepted && !r.accepted) outcome = errorKey(p.error) === errorKey(r.error) ? 'ok-error' : 'diff-error';
      else outcome = 'diff-shape';
      if (outcome !== 'ok' && outcome !== 'ok-error') {
        parityDiffs.push({ id, api, family: rec.family, outcome });
      }
      rec.parity[api] = outcome;
    }
  }

  // 5. Cross-reference with the frozen control lists.
  let control = null;
  let controlError = null;
  if (controlDir && existsSync(path.join(controlDir, 'families.json'))) {
    const fam = JSON.parse(readFileSync(path.join(controlDir, 'families.json'), 'utf8'));
    if (fam.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('control families.json is for another manifest');
    const all = inputs.map((i) => i.id);
    const dml = all.filter((id) => records.get(id).dml);
    const ddl = all.filter((id) => !records.get(id).dml);
    const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    let subsets = null;
    let routeReport = null;
    try { subsets = JSON.parse(readFileSync(path.join(controlDir, 'routes', 'subsets.json'), 'utf8')); } catch { subsets = null; }
    try { routeReport = JSON.parse(readFileSync(path.join(controlDir, 'routes', 'route-report.json'), 'utf8')); } catch { routeReport = null; }
    const missIdsAstify = all.filter((id) => records.get(id).trap.astify.trapped);
    const missIdsParse = all.filter((id) => records.get(id).trap.parse.trapped);
    const missIds = all.filter((id) => records.get(id).trap.astify.trapped || records.get(id).trap.parse.trapped);
    const inter = (a, b) => { const s = new Set(b); return a.filter((x) => s.has(x)); };
    const minus = (a, b) => { const s = new Set(b); return a.filter((x) => !s.has(x)); };
    const p144 = new Set(fam.peggy144);
    control = {
      controlDir,
      familiesSha256: sha256File(path.join(controlDir, 'families.json')),
      partitionMatches: eq(all, fam.all) && eq(dml, fam.dml) && eq(ddl, fam.ddl),
      rejectedMatchesFrozen: eq(rejected, fam.rejectedIds || []),
      subsetsDeclinesMatchPeggy144: subsets ? eq(subsets.declines, fam.peggy144) : null,
      routeReportBuildSha256: routeReport ? routeReport.buildSha256 : null,
      counts: {
        peggy144: fam.peggy144.length,
        peggy144Dml: inter(fam.peggy144, dml).length,
        peggy144NonDml: minus(fam.peggy144, dml).length,
        restarts: fam.restarts.length,
        restartsInPeggy144: inter(fam.restarts, fam.peggy144).length,
        restartsInMyMisses: inter(fam.restarts, missIds).length,
        restartsDml: inter(fam.restarts, dml).length,
        missIdsAstifyVsPeggy144: { same: inter(missIdsAstify, fam.peggy144).length, onlyMine: minus(missIdsAstify, fam.peggy144), onlyTheirs: minus(fam.peggy144, missIdsAstify) },
        missIdsParseVsPeggy144: { same: inter(missIdsParse, fam.peggy144).length, onlyMine: minus(missIdsParse, fam.peggy144), onlyTheirs: minus(fam.peggy144, missIdsParse) },
        missIdsVsRestarts: inter(missIds, fam.restarts).length,
      },
      // keep arrays out of the summary print but in the object
    };
  } else if (controlDir) {
    controlError = `${controlDir}/families.json missing`;
  } else {
    controlError = 'no --control directory and CONTROL_DIR unset';
  }

  // 6. Outputs.
  const dmlIds = inputs.filter((i) => records.get(i.id).dml).map((i) => i.id);
  const dmlSet = new Set(dmlIds);
  const allIds = inputs.map((i) => i.id);
  const missByApi = { astify: {}, parse: {} };
  for (const api of APIS) {
    for (const id of allIds) {
      const t = records.get(id).trap[api];
      if (!t.trapped) continue;
      const bucket = (missByApi[api][t.reason] ??= { dml: [], nonDml: [] });
      bucket[dmlSet.has(id) ? 'dml' : 'nonDml'].push(id);
    }
  }
  const reasons = [...new Set([...Object.keys(missByApi.astify), ...Object.keys(missByApi.parse)])].sort();
  const missesByReason = { schema: 'node-sql-parser-dml-audit-misses/v1', manifestIdentitySha256: manifest.identitySha256, reasons: {} };
  for (const reason of reasons) {
    const perApi = {};
    for (const api of APIS) {
      const b = missByApi[api][reason] || { dml: [], nonDml: [] };
      perApi[api] = { count: b.dml.length + b.nonDml.length, dml: b.dml, nonDml: b.nonDml };
    }
    const unionIds = new Set([...perApi.astify.dml, ...perApi.astify.nonDml, ...perApi.parse.dml, ...perApi.parse.nonDml]);
    missesByReason.reasons[reason] = {
      ...perApi,
      unionCount: unionIds.size,
      dmlCount: [...unionIds].filter((id) => dmlSet.has(id)).length,
    };
  }
  const families = {
    schema: 'node-sql-parser-dml-audit-families/v1',
    manifestIdentitySha256: manifest.identitySha256,
    corpusDir: manifest.corpusDir ?? (corpusDir ?? '(default)'),
    classifier: 'bench/dml-subsets.mjs logic: peggy-build astify type, TABLE special case, batch rule',
    all: allIds,
    dml: dmlIds,
    ddl: allIds.filter((id) => !dmlSet.has(id)),
  };
  for (const reason of reasons) {
    const u = missesByReason.reasons[reason];
    const union = new Set([...u.astify.dml, ...u.astify.nonDml, ...u.parse.dml, ...u.parse.nonDml]);
    families[`miss-dml-${reason}`] = allIds.filter((id) => union.has(id) && dmlSet.has(id));
    families[`miss-nondml-${reason}`] = allIds.filter((id) => union.has(id) && !dmlSet.has(id));
  }

  const missSummary = (api) => {
    const counts = { trapped: 0, dml: 0, nonDml: 0, byReason: {} };
    for (const id of allIds) {
      const t = records.get(id).trap[api];
      if (!t.trapped) continue;
      counts.trapped += 1;
      counts[dmlSet.has(id) ? 'dml' : 'nonDml'] += 1;
      counts.byReason[t.reason] = (counts.byReason[t.reason] || 0) + 1;
    }
    return counts;
  };
  const summary = {
    calls: allIds.length,
    dml: dmlIds.length,
    ddl: allIds.length - dmlIds.length,
    batchCalls: allIds.filter((id) => records.get(id).batch).length,
    batchAnyDml: allIds.filter((id) => records.get(id).batch && records.get(id).anyDml).length,
    familyCounts,
    rejectedIds: rejected,
    rejectedCount: rejected.length,
    astify: missSummary('astify'),
    parse: missSummary('parse'),
    unexpectedReleaseThrows: findings,
    parityDiffs,
    peggyNondet,
    control,
  };
  let revision = 'unknown';
  try { revision = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: PACKAGE_DIR, encoding: 'utf8' }).trim(); } catch { revision = 'unknown'; }
  const header = {
    schema: 'node-sql-parser-dml-audit/v1',
    generatedAt: new Date().toISOString(),
    revision,
    corpusDir: manifest.corpusDir ?? (corpusDir ?? '(default)'),
    controlDir,
    manifestIdentitySha256: manifest.identitySha256,
    releaseSha256: releaseSnap.sha256,
    releaseSource,
    peggySha256: peggySnap.sha256,
    snapshotAttempts: { release: releaseSnap.attempts, peggy: peggySnap.attempts },
    releaseFallbackNote: releaseLoadError,
    reasonLegend: REASON_LEGEND,
  };
  const writeJson = (name, obj, indent = 2) => {
    const file = path.join(outDir, name);
    writeFileSync(file, `${JSON.stringify(obj, null, indent)}\n`);
    return file;
  };
  writeJson('audit.json', { header, summary, records: allIds.map((id) => records.get(id)) }, 0);
  writeJson('misses-by-reason.json', missesByReason);
  const familiesFile = writeJson('audit-families.json', families);

  // Console summary.
  const line = (label, value) => console.log(`  ${String(label).padEnd(34)} ${value}`);
  console.log(`=== dml-audit (untimed) out=${outDir} ===`);
  line('manifest identity', `${manifest.identitySha256.slice(0, 16)}… OK, calls ${manifest.totals.inputCalls}`);
  line('release snapshot', `${releaseSnap.sha256.slice(0, 16)}… (${releaseSource}, attempts ${releaseSnap.attempts})`);
  line('peggy snapshot', `${peggySnap.sha256.slice(0, 16)}… (attempts ${peggySnap.attempts})`);
  line('dml / ddl partition', `dml ${summary.dml}  ddl ${summary.ddl}  batch ${summary.batchCalls} (anyDml ${summary.batchAnyDml})`);
  line('peggy-rejected ids', `${rejected.length}: ${rejected.join(', ') || '-'}`);
  for (const api of APIS) {
    const s = summary[api];
    line(`${api}: trapped`, `${s.trapped} (dml ${s.dml}, non-dml ${s.nonDml})`);
    const reasonsSorted = Object.entries(s.byReason).sort((a, b) => b[1] - a[1]);
    line(`${api}: reasons`, reasonsSorted.map(([r, n]) => `${r}=${n}`).join(', ') || '-');
  }
  line('unexpected release throws', `${findings.length} (expected 0)${findings.length ? ' ' + JSON.stringify(findings.slice(0, 5)) : ''}`);
  line('parity diffs', `${parityDiffs.length} (expected 0)${parityDiffs.length ? ' ' + JSON.stringify(parityDiffs.slice(0, 5)) : ''}`);
  line('peggy re-run nondeterminism', `${peggyNondet.length} (expected 0)`);
  if (control) {
    const c = control.counts;
    line('control partition identical', String(control.partitionMatches));
    line('control rejected identical', String(control.rejectedMatchesFrozen));
    line('subsets.declines == peggy144', String(control.subsetsDeclinesMatchPeggy144));
    line('peggy144 dml/non-dml', `${c.peggy144}: dml ${c.peggy144Dml}, non-dml ${c.peggy144NonDml} (includes non-DML: ${c.peggy144NonDml > 0})`);
    line('restarts', `${c.restarts} total, ${c.restartsDml} dml, ${c.restartsInPeggy144} ∩ peggy144, ${c.restartsInMyMisses} ∩ my misses`);
    line('astify misses vs peggy144', `same ${c.missIdsAstifyVsPeggy144.same}, only-mine ${c.missIdsAstifyVsPeggy144.onlyMine.length}, only-theirs ${c.missIdsAstifyVsPeggy144.onlyTheirs.length}`);
    line('parse misses vs peggy144', `same ${c.missIdsParseVsPeggy144.same}, only-mine ${c.missIdsParseVsPeggy144.onlyMine.length}, only-theirs ${c.missIdsParseVsPeggy144.onlyTheirs.length}`);
  } else {
    line('control cross-reference', `SKIPPED: ${controlError}`);
  }
  line('outputs', `${path.join(outDir, 'audit.json')}, ${path.join(outDir, 'misses-by-reason.json')}, ${familiesFile}`);
  console.log(`=== done ===`);
}

await main();
