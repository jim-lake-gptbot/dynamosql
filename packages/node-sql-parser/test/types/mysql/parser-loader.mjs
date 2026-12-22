import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after } from 'node:test';
import { isAST, isTableColumnAst } from './types.guard.ts';

const require = createRequire(import.meta.url);
// NODE_SQL_PARSER_BUILD selects another build, such as bench-results/peggy-build/mysql.js.
const { Parser: BuildParser } = require(process.env.NODE_SQL_PARSER_BUILD ?? '../../../build/mysql.js');

// Check successful parses even in property and round-trip tests. Report the whole file at
// once, outside assert.throws(), so a guard failure can never count as a syntax rejection.
const failures = new Set();
after(() => {
  assert.equal(failures.size, 0, [...failures].join('\n'));
});

export function checkStatements(api, sql, ast) {
  const statements = Array.isArray(ast) ? ast : [ast];
  if (!statements.length) failures.add(`${api} empty AST: ${sql}`);
  statements.forEach((stmt, index) => {
    if (!isAST(stmt)) failures.add(`${api} isAST[${index}]: ${sql}`);
  });
}

export function checkParse(sql, result) {
  if (!isTableColumnAst(result)) failures.add(`parse isTableColumnAst: ${sql}`);
  checkStatements('parse', sql, result?.ast);
}

// Delegate to an intact parser. Overriding parse on the build instance disables AST-only dispatch.
export class Parser {
  #parser = new BuildParser();

  astify(sql, options) {
    const ast = this.#parser.astify(sql, options);
    checkStatements('astify', sql, ast);
    return ast;
  }

  parse(sql, options) {
    const result = this.#parser.parse(sql, options);
    checkParse(sql, result);
    return result;
  }

  sqlify(ast, options) {
    return this.#parser.sqlify(ast, options);
  }
}
