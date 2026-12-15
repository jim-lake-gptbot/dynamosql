// BENCH.md section 3, task 5: analysis of the .cpuprofile files written by task5-profile.mjs.
//
// Diagnostic only. Reads one run directory (bench-results/investigation/5/<label>/), aggregates the
// profiled passes, and writes analysis.json and analysis.md in that directory.
//
// Time per sample: the sample's weight is the gap to the next sample (timeDeltas[i+1]). Shares are
// weight divided by the total weight of the profiled passes. Only profiled passes are read, so warm-up
// and startup samples are excluded.
//
// Self time: weight of samples whose leaf is the function.
// Inclusive time: weight of samples that have the function anywhere on the stack (counted once per sample).
//
// Mapping generated code to grammar (build/mysql.mjs has no sourcemap entries for the Peggy output, see
// the analysis.md notes):
//   peg$parse<rule>  -> rule <rule>; line in the expanded grammar where the rule is defined. The expanded
//                       grammar is pegjs/mysql.pegjs with each @import inlined (same as scripts/grammar.js),
//                       and each line keeps its origin file and line.
//   peg$f<N>         -> action N. Enclosing rule: the first peg$parse<rule> function whose body calls peg$f<N>.
//                       Grammar line: the action's code, matched after removing whitespace from the function
//                       body in the build against the expanded grammar.
//   other peg$*      -> Peggy runtime (expectation, location, failure helpers).
//   peg$parse        -> per-call entry (creates the constants and expectation objects for each parse).
//   other build functions -> src/*.js via build/mysql.mjs.map (VLQ decoded). Those are the to-SQL and AST
//                       helpers in the grammar actions, and the Parser class.
//
// Usage: node bench/investigation/task5-analyze.mjs <run-dir> [--top 25]

import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_DIR = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const argv = process.argv.slice(2);
const runDirArg = argv.find((a) => !a.startsWith('--'));
if (!runDirArg) throw new Error('usage: task5-analyze.mjs <run-dir> [--top N]');
const topAt = argv.indexOf('--top');
const TOP = topAt === -1 ? 25 : Number(argv[topAt + 1]);
const runDir = path.resolve(runDirArg);
const run = JSON.parse(readFileSync(path.join(runDir, 'run.json'), 'utf8'));

const BUILD = path.join(PACKAGE_DIR, 'build', 'mysql.mjs');
const BUILD_LINES = readFileSync(BUILD, 'utf8').split('\n');
const BUILD_MAP = JSON.parse(readFileSync(`${BUILD}.map`, 'utf8'));
const GRAMMAR_ENTRY = path.join(PACKAGE_DIR, 'pegjs', 'mysql.pegjs');
const PARSE_START_LINE = BUILD_LINES.findIndex((l) => l.startsWith('function peg$parse(input, options)'));

// ---- expanded grammar with origin ------------------------------------------------------------
const IMPORT_RE = /^([ \t]*)@import[ \t]+'([^']+)';?[ \t]*$/;
function expandWithOrigin(file, out = []) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((text, i) => {
    const m = IMPORT_RE.exec(text);
    if (m) {
      expandWithOrigin(path.join(PACKAGE_DIR, 'pegjs', m[2]), out);
    } else {
      out.push({ text, file: path.relative(PACKAGE_DIR, file), line: i + 1 });
    }
  });
  return out;
}
const GRAMMAR = expandWithOrigin(GRAMMAR_ENTRY);
// A rule starts at column 0 with its name, either with `=` on the same line or with `=` on the next line.
const RULE_SAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:"(?:[^"\\]|\\.)*"\s*)?=(?!=)/;
const RULE_NAME_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:"(?:[^"\\]|\\.)*"\s*)?$/;
const ruleDefs = new Map();
GRAMMAR.forEach((g, i) => {
  let name = null;
  const same = RULE_SAME_RE.exec(g.text);
  if (same) name = same[1];
  else if (RULE_NAME_RE.exec(g.text) && GRAMMAR[i + 1] && /^\s*=/.test(GRAMMAR[i + 1].text)) name = RULE_NAME_RE.exec(g.text)[1];
  if (name && !ruleDefs.has(name)) ruleDefs.set(name, { file: g.file, line: g.line });
});
// Grammar initializer functions (pegjs/common/initializer/*.pegjs) are emitted as plain `function name(`.
const initializerFn = (name) => {
  const re = new RegExp(`^\\s*function\\s+${name}\\s*\\(`);
  const hit = GRAMMAR.find((g) => re.test(g.text));
  return hit ? { file: hit.file, line: hit.line } : null;
};
// Stripped grammar (no whitespace) with a map from stripped index to grammar entry index.
const STRIPPED_PARTS = [];
GRAMMAR.forEach((g, gi) => {
  for (const ch of g.text) if (!/\s/.test(ch)) STRIPPED_PARTS.push({ ch, gi });
});
const STRIPPED = STRIPPED_PARTS.map((p) => p.ch).join('');

// ---- build: call sites of peg$f<N> and enclosing rule ----------------------------------------
const actionRule = new Map(); // N -> rule name
{
  let currentRule = null;
  for (let i = PARSE_START_LINE; i < BUILD_LINES.length; i += 1) {
    const line = BUILD_LINES[i];
    const def = /^\s*function peg\$parse([A-Za-z0-9_]+)\(/.exec(line);
    if (def) currentRule = def[1];
    for (const m of line.matchAll(/peg\$f(\d+)\(/g)) {
      const n = Number(m[1]);
      if (!actionRule.has(n) && currentRule) actionRule.set(n, currentRule);
    }
  }
}

// Grammar line of action N. Matches the stripped body of build function peg$f<N> against the grammar.
const actionGrammarCache = new Map();
function actionGrammar(n) {
  if (actionGrammarCache.has(n)) return actionGrammarCache.get(n);
  let result = { mapped: false };
  const sig = BUILD_LINES.findIndex((l) => l.startsWith(`  function peg$f${n}(`));
  if (sig !== -1) {
    const sigLine = BUILD_LINES[sig];
    let body;
    if (sigLine.trimEnd().endsWith('}')) {
      // One-line function: the body is between the first `{` and the last `}`.
      body = [sigLine.slice(sigLine.indexOf('{') + 1, sigLine.lastIndexOf('}'))];
    } else {
      body = [];
      for (let i = sig + 1; i < BUILD_LINES.length && BUILD_LINES[i] !== '  }'; i += 1) body.push(BUILD_LINES[i]);
    }
    const needle = body.join('').replace(/\s+/g, '').slice(0, 60);
    if (needle.length >= 8) {
      const at = STRIPPED.indexOf(needle);
      if (at !== -1) {
        const g = GRAMMAR[STRIPPED_PARTS[at].gi];
        const count = STRIPPED.split(needle).length - 1;
        result = { mapped: true, file: g.file, line: g.line, matches: count };
      } else {
        result = { mapped: false, reason: 'body not found in grammar' };
      }
    } else {
      result = { mapped: false, reason: 'body too short to match' };
    }
  }
  actionGrammarCache.set(n, result);
  return result;
}

// ---- sourcemap (VLQ) for src/*.js lookups ---------------------------------------------------
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function decodeVlq(str) {
  const values = [];
  let shift = 0;
  let value = 0;
  for (const ch of str) {
    let digit = B64.indexOf(ch);
    const cont = digit & 32;
    digit &= 31;
    value += digit << shift;
    if (cont) {
      shift += 5;
    } else {
      const neg = value & 1;
      value >>>= 1;
      values.push(neg ? -value : value);
      value = 0;
      shift = 0;
    }
  }
  return values;
}
const genSegments = [];
{
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  BUILD_MAP.mappings.split(';').forEach((lineMaps, genLine) => {
    let genCol = 0;
    const segs = [];
    for (const seg of lineMaps.split(',')) {
      if (!seg) continue;
      const v = decodeVlq(seg);
      genCol += v[0];
      if (v.length >= 4) {
        srcIdx += v[1];
        origLine += v[2];
        origCol += v[3];
        segs.push({ genCol, src: BUILD_MAP.sources[srcIdx], line: origLine + 1 });
      }
    }
    if (segs.length) genSegments[genLine] = segs;
  });
}
function srcOf(lineIdx, col, allowFirst = false) {
  const segs = genSegments[lineIdx];
  if (!segs) return null;
  let best = null;
  for (const s of segs) if (s.genCol <= col) best = s;
  if (!best && allowFirst) best = segs[0];
  return best ? { file: best.src.replace(/^\.\.\//, ''), line: best.line } : null;
}

// ---- classification ------------------------------------------------------------------------------
function classify(frame) {
  const name = frame.functionName || '(anonymous)';
  const url = frame.url || '';
  if (name === '(root)' || name === '(program)' || name === '(idle)' || name === '(garbage collector)') {
    return { group: 'v8 special', label: name, detail: null };
  }
  if (url.startsWith('node:')) return { group: 'node internal', label: name, detail: url };
  if (url.endsWith('build/mysql.mjs')) {
    if (name === 'peg$parse') {
      return { group: 'generated parser', label: 'peg$parse (per-call entry)', detail: 'build/mysql.mjs:3117' };
    }
    let m = /^peg\$parse(.+)$/.exec(name);
    if (m) {
      const def = ruleDefs.get(m[1]);
      return {
        group: 'grammar rule',
        label: `rule ${m[1]}`,
        detail: def ? `${def.file}:${def.line}` : 'rule definition not found',
        rule: m[1],
      };
    }
    m = /^peg\$f(\d+)$/.exec(name);
    if (m) {
      const n = Number(m[1]);
      const ag = actionGrammar(n);
      const rule = actionRule.get(n) ?? null;
      return {
        group: 'grammar action',
        label: `action peg$f${n}${rule ? ` in rule ${rule}` : ''}`,
        detail: ag.mapped ? `${ag.file}:${ag.line}` : `build line ${frame.lineNumber + 1} (${ag.reason ?? 'unmapped'})`,
        rule,
        action: n,
      };
    }
    if (name.startsWith('peg$')) return { group: 'peggy runtime', label: name, detail: `build line ${frame.lineNumber + 1}` };
    // Anonymous or non-peg build functions: sourcemap (src/*.js), then grammar initializer by name.
    const src = srcOf(frame.lineNumber, frame.columnNumber);
    if (src) return { group: 'src (sourcemap)', label: name, detail: `${src.file}:${src.line}` };
    const init = name !== '(anonymous)' ? initializerFn(name) : null;
    if (init) return { group: 'grammar initializer', label: name, detail: `${init.file}:${init.line}` };
    const srcFirst = srcOf(frame.lineNumber, frame.columnNumber, true);
    if (srcFirst) return { group: 'src (sourcemap)', label: name, detail: `${srcFirst.file}:${srcFirst.line} (line-level)` };
    return { group: 'build other', label: name, detail: `build line ${frame.lineNumber + 1}` };
  }
  if (url.includes('/bench/')) return { group: 'harness', label: name, detail: url.replace(/^file:\/\//, '').replace(PACKAGE_DIR + '/', '') };
  return { group: 'other', label: name, detail: url };
}

// ---- aggregation ---------------------------------------------------------------------------------
const profiles = run.passes.filter((p) => p.profile).map((p) => ({ index: p.index, file: path.join(PACKAGE_DIR, p.profile) }));
if (profiles.length === 0) throw new Error(`no profiled passes in ${runDir}`);

const selfMs = new Map();
const inclMs = new Map();
const callers = new Map(); // key -> Map(callerKey -> ms)
const keyInfo = new Map();
let totalMs = 0;
const perPass = [];
const stackSamples = new Map(); // leaf key -> sample count (reporting only)

const keyOf = (frame) => `${frame.functionName}|${frame.url}|${frame.lineNumber}|${frame.columnNumber}`;

for (const prof of profiles) {
  const p = JSON.parse(readFileSync(prof.file, 'utf8'));
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  for (const n of p.nodes) {
    const key = keyOf(n.callFrame);
    if (!keyInfo.has(key)) keyInfo.set(key, { frame: n.callFrame, cls: classify(n.callFrame) });
  }
  let passTotal = 0;
  const passSelf = new Map();
  for (let i = 0; i < p.samples.length; i += 1) {
    const w = i + 1 < p.timeDeltas.length ? p.timeDeltas[i + 1] / 1000 : 0; // µs to ms
    passTotal += w;
    const leaf = byId.get(p.samples[i]);
    const leafKey = keyOf(leaf.callFrame);
    selfMs.set(leafKey, (selfMs.get(leafKey) ?? 0) + w);
    passSelf.set(leafKey, (passSelf.get(leafKey) ?? 0) + w);
    // Inclusive: each function once per sample. Callers recorded for the leaf.
    const seen = new Set();
    let cur = p.samples[i];
    const chain = [];
    while (cur !== undefined) {
      const node = byId.get(cur);
      const k = keyOf(node.callFrame);
      chain.push(k);
      if (!seen.has(k)) {
        seen.add(k);
        inclMs.set(k, (inclMs.get(k) ?? 0) + w);
      }
      cur = parent.get(cur);
    }
    // Immediate caller chain of the leaf, three levels, for the stack report.
    const callerKeys = chain.slice(1, 4).join(' <- ');
    if (!callers.has(leafKey)) callers.set(leafKey, new Map());
    const cm = callers.get(leafKey);
    cm.set(callerKeys, (cm.get(callerKeys) ?? 0) + w);
    stackSamples.set(leafKey, (stackSamples.get(leafKey) ?? 0) + 1);
  }
  totalMs += passTotal;
  const topSelf = [...passSelf.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  perPass.push({
    index: prof.index,
    file: path.relative(PACKAGE_DIR, prof.file),
    samples: p.samples.length,
    weightMs: passTotal,
    topSelf: topSelf.map(([k, ms]) => ({ label: keyInfo.get(k).cls.label, sharePct: (ms / passTotal) * 100 })),
  });
}

const shareOf = (ms) => (ms / totalMs) * 100;
const table = (map) =>
  [...map.entries()]
    .map(([k, ms]) => {
      const info = keyInfo.get(k);
      return { key: k, ms, sharePct: shareOf(ms), group: info.cls.group, label: info.cls.label, detail: info.cls.detail, rule: info.cls.rule ?? null, action: info.cls.action ?? null };
    })
    .sort((a, b) => b.ms - a.ms);

const selfRows = table(selfMs);
const inclRows = table(inclMs);

// Category totals (self). Each sample is in exactly one category.
const groupTotals = new Map();
for (const row of selfRows) groupTotals.set(row.group, (groupTotals.get(row.group) ?? 0) + row.ms);

// Rule roll-up: self time of a rule function plus all of its actions (by enclosing rule).
const ruleRoll = new Map();
for (const row of selfRows) {
  if (row.group === 'grammar rule' || row.group === 'grammar action') {
    const rule = row.rule ?? (row.label.match(/rule (\S+)/)?.[1]) ?? '(unattributed action)';
    ruleRoll.set(rule, (ruleRoll.get(rule) ?? 0) + row.ms);
  }
}
const ruleRows = [...ruleRoll.entries()].sort((a, b) => b[1] - a[1]).map(([rule, ms]) => ({ rule, ms, sharePct: shareOf(ms), defined: ruleDefs.get(rule) ? `${ruleDefs.get(rule).file}:${ruleDefs.get(rule).line}` : null }));

// Caller chains for the top self frames.
const topCallers = selfRows.slice(0, TOP).map((row) => {
  const cm = callers.get(row.key) ?? new Map();
  const best = [...cm.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2);
  return {
    label: row.label,
    chains: best.map(([chain, ms]) => ({
      sharePctOfFrame: (ms / row.ms) * 100,
      chain: chain
        ? chain.split(' <- ').map((k) => keyInfo.get(k)?.cls.label ?? k).join(' <- ')
        : '(root)',
    })),
  };
});

const fmt = (x, d = 2) => Number(x.toFixed(d));
const result = {
  schema: 'node-sql-parser-investigation-task5-analysis/v1',
  diagnostic: true,
  scored: false,
  runDir: path.relative(PACKAGE_DIR, runDir),
  label: run.label,
  control: run.control,
  command: run.command,
  build: run.build,
  selection: run.selection,
  protocol: run.protocol,
  profiledPasses: profiles.length,
  totalSampledMs: fmt(totalMs),
  sampleCount: perPass.reduce((s, p) => s + p.samples, 0),
  perPass,
  groupSharePct: [...groupTotals.entries()].sort((a, b) => b[1] - a[1]).map(([group, ms]) => ({ group, ms: fmt(ms), sharePct: fmt(shareOf(ms)) })),
  topSelf: selfRows.slice(0, TOP).map((r) => ({ label: r.label, group: r.group, detail: r.detail, selfMs: fmt(r.ms), selfSharePct: fmt(r.sharePct) })),
  topInclusive: inclRows.slice(0, TOP).map((r) => ({ label: r.label, group: r.group, detail: r.detail, inclusiveMs: fmt(r.ms), inclusiveSharePct: fmt(r.sharePct) })),
  topRules: ruleRows.slice(0, TOP).map((r) => ({ rule: r.rule, selfMs: fmt(r.ms), selfSharePct: fmt(r.sharePct), defined: r.defined })),
  topCallers,
};
writeFileSync(path.join(runDir, 'analysis.json'), `${JSON.stringify(result, null, 2)}\n`);

const md = [];
md.push(`# Task 5 analysis: ${run.label}${run.control ? ' (control, no profiler)' : ''}`, '');
md.push(`Selection: ${run.selection.idFilter}, ${run.selection.calls} calls. Profiled passes: ${profiles.length}. Sampled weight: ${fmt(totalMs, 1)} ms over ${result.sampleCount} samples at ${run.protocol.intervalUs} µs.`, '');
md.push('Per profiled pass (weight is time to the next sample):', '');
md.push('| pass | samples | weight ms | top self frame (share %) |', '| ---: | ---: | ---: | --- |');
for (const p of perPass) md.push(`| ${p.index} | ${p.samples} | ${fmt(p.weightMs, 1)} | ${p.topSelf.map((t) => `${t.label} ${fmt(t.sharePct, 1)}%`).join('; ')} |`);
md.push('', '## Share by group (self time, both passes)', '', '| group | ms | share % |', '| --- | ---: | ---: |');
for (const g of result.groupSharePct) md.push(`| ${g.group} | ${g.ms} | ${g.sharePct} |`);
md.push('', `## Top ${TOP} self-time frames`, '', '| # | frame | group | mapped to | self ms | self % |', '| ---: | --- | --- | --- | ---: | ---: |');
result.topSelf.forEach((r, i) => md.push(`| ${i + 1} | ${r.label} | ${r.group} | ${r.detail ?? ''} | ${fmt(r.selfMs, 1)} | ${r.selfSharePct} |`));
md.push('', `## Top ${TOP} grammar rules (self time of the rule function plus its actions)`, '', '| # | rule | defined at | self ms | self % |', '| ---: | --- | --- | ---: | ---: |');
result.topRules.forEach((r, i) => md.push(`| ${i + 1} | ${r.rule} | ${r.defined ?? ''} | ${fmt(r.selfMs, 1)} | ${r.selfSharePct} |`));
md.push('', `## Top ${TOP} inclusive frames (on the stack, counted once per sample)`, '', '| # | frame | group | mapped to | inclusive ms | inclusive % |', '| ---: | --- | --- | --- | ---: | ---: |');
result.topInclusive.forEach((r, i) => md.push(`| ${i + 1} | ${r.label} | ${r.group} | ${r.detail ?? ''} | ${fmt(r.inclusiveMs, 1)} | ${r.inclusiveSharePct} |`));
md.push('', '## Caller chains of the top self frames (immediate callers, three levels; share of that frame\'s self time)', '');
topCallers.slice(0, 10).forEach((t) => {
  md.push(`- ${t.label}`);
  t.chains.forEach((c) => md.push(`  - ${fmt(c.sharePctOfFrame, 1)}%: ${c.chain}`));
});
writeFileSync(path.join(runDir, 'analysis.md'), `${md.join('\n')}\n`);
console.log(md.join('\n'));
