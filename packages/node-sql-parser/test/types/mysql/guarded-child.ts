import { execFileSync } from 'node:child_process';
import { deserialize } from 'node:v8';
import { checkStatements, checkParse } from './parser-loader.mjs';

export interface ChildResult {
  ast?: unknown;
  tableList?: string[];
  columnList?: string[];
  error?: string;
}

// Keep trap state isolated in the child. Send both results back before the JSON projection
// used for parity checks, so parse().ast and astify() are guarded independently.
export function runChildResults(build: string, sqls: string[], fastOnly: boolean): ChildResult[] {
  const script = `
    const { Parser } = require(process.env.BUILD_PATH);
    const p = new Parser();
    const out = [];
    for (const sql of ${JSON.stringify(sqls)}) {
      const result = {};
      try {
        result.ast = p.astify(sql, { database: 'MySQL' });
        result.parsed = p.parse(sql, { database: 'MySQL' });
      } catch (e) {
        result.error = e.name;
      }
      out.push(result);
    }
    process.stdout.write(require('node:v8').serialize(out));
  `;
  const stdout = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, BUILD_PATH: build, MYSQL_FAST_ONLY_TRAP: fastOnly ? '1' : '' },
    timeout: 120000,
  });
  const results = deserialize(stdout);
  return sqls.map((sql, index) => {
    const result = results[index];
    if ('ast' in result) checkStatements('astify', sql, result.ast);
    if ('parsed' in result) checkParse(sql, result.parsed);
    if ('error' in result) return { error: result.error };
    const { tableList, columnList } = result.parsed;
    return { ast: result.ast, tableList, columnList };
  });
}

export function runChild(build: string, sqls: string[], fastOnly: boolean): string {
  const results = runChildResults(build, sqls, fastOnly);
  const failures = results.flatMap((r, i) => r.error ? [`${r.error}: ${sqls[i]}`] : []);
  if (failures.length) throw new Error(failures.join('\n'));
  return JSON.stringify(results);
}
