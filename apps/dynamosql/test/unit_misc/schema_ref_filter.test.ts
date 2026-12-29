import { expect } from 'chai';
import { Parser } from 'node-sql-parser/build/mysql';

import { extractSchemaTableFilter } from '../../src/lib/helpers/schema_ref_filter';
import { resolveReferences } from '../../src/lib/helpers/column_ref_helper';
import { Session } from '../../src/session';

import type { ExpressionValue, Select } from 'node-sql-parser/build/mysql';

const parser = new Parser();

function parseSelect(sql: string): Select {
  const ast = parser.astify(sql, { database: 'MySQL' });
  if (Array.isArray(ast) || ast.type !== 'select') {
    throw new Error(`not a single SELECT: ${sql}`);
  }
  return ast;
}

function filterFor(
  sql: string,
  schemaColumn: 'schema_name' | 'table_schema' = 'table_schema',
  opts?: { skipResolve?: boolean; currentDatabase?: string }
) {
  const ast = parseSelect(sql);
  const from = (ast.from as { type: string }[])[0] as never;
  const session = new Session({ dynamoDBClientConfig: null });
  if (opts?.currentDatabase !== undefined) {
    session.setCurrentDatabase(opts.currentDatabase);
  }
  return extractSchemaTableFilter(ast.where as ExpressionValue, {
    from,
    schemaColumn,
    session,
    signal: new AbortController().signal,
    columnRefMap: opts?.skipResolve
      ? undefined
      : resolveReferences(ast).columnRefMap,
  });
}

const COLUMNS_FROM = 'FROM information_schema.columns';

describe('extractSchemaTableFilter', () => {
  it('returns unrestricted for a missing WHERE', () => {
    expect(filterFor(`SELECT * ${COLUMNS_FROM}`)).to.deep.equal({
      schemas: null,
      tables: null,
    });
  });

  it('extracts a table_schema equality', () => {
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE table_schema='mvcc_ddl_a'`)
    ).to.deep.equal({ schemas: ['mvcc_ddl_a'], tables: null });
  });

  it('extracts TABLE_SCHEMA and TABLE_NAME conjunction', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE TABLE_SCHEMA='X' AND TABLE_NAME='y'`
      )
    ).to.deep.equal({ schemas: ['x'], tables: ['y'] });
  });

  it('extracts mixed-case column spelling', () => {
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE Table_Schema='X'`)
    ).to.deep.equal({ schemas: ['x'], tables: null });
  });

  it('extracts IN lists', () => {
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE table_schema IN ('a', 'b')`)
    ).to.deep.equal({ schemas: ['a', 'b'], tables: null });
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' AND table_name IN ('t1','T2')`
      )
    ).to.deep.equal({ schemas: ['a'], tables: ['t1', 't2'] });
  });

  it('accepts the literal on the left of an equality', () => {
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE 'x' = table_schema`)
    ).to.deep.equal({ schemas: ['x'], tables: null });
  });

  it('uses the accepted schema column name (schema_name for schemata)', () => {
    expect(
      filterFor(
        "SELECT * FROM information_schema.schemata WHERE schema_name='s'",
        'schema_name'
      )
    ).to.deep.equal({ schemas: ['s'], tables: null });
    // schemata rows have no table_schema column: must not restrict
    expect(
      filterFor(
        "SELECT * FROM information_schema.schemata WHERE table_schema='s'",
        'schema_name'
      )
    ).to.deep.equal({ schemas: null, tables: null });
    // tables/columns rows have no schema_name column: must not restrict
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE schema_name='s'`)
    ).to.deep.equal({ schemas: null, tables: null });
  });

  it('ignores OR nodes entirely', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' OR table_schema='b'`
      )
    ).to.deep.equal({ schemas: null, tables: null });
    // AND at top, OR nested below: only the conjuncts count
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' AND (table_name='x' OR 1=1)`
      )
    ).to.deep.equal({ schemas: ['a'], tables: null });
  });

  it('ignores NOT and other operator shapes', () => {
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE NOT (table_schema='a')`)
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE table_schema != 'a'`)
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE table_schema NOT IN ('a', 'b')`)
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema IN (SELECT schema_name FROM information_schema.schemata)`
      )
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      filterFor(`SELECT * ${COLUMNS_FROM} WHERE table_schema LIKE 'a%'`)
    ).to.deep.equal({ schemas: null, tables: null });
  });

  it('ignores unrelated columns', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' AND COLUMN_NAME='c'`
      )
    ).to.deep.equal({ schemas: ['a'], tables: null });
  });

  it('intersects same-key conjuncts; conflicts yield an empty list', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' AND table_schema IN ('a','b')`
      )
    ).to.deep.equal({ schemas: ['a'], tables: null });
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='a' AND table_schema='b'`
      )
    ).to.deep.equal({ schemas: [], tables: null });
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_name='x' AND table_name IN ('y','z')`
      )
    ).to.deep.equal({ schemas: null, tables: [] });
  });

  it('evaluates folded constants like DATABASE()', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema=DATABASE()`,
        'table_schema',
        { currentDatabase: 'User_DB' }
      )
    ).to.deep.equal({ schemas: ['user_db'], tables: null });
  });

  it('honors a column alias qualifier without a resolver map', () => {
    expect(
      filterFor(
        `SELECT * FROM information_schema.columns c WHERE c.table_schema='x'`,
        'table_schema',
        { skipResolve: true }
      )
    ).to.deep.equal({ schemas: ['x'], tables: null });
    // qualifier names a different source: must not restrict this from
    expect(
      filterFor(
        `SELECT * FROM information_schema.columns c WHERE t.table_schema='x'`,
        'table_schema',
        { skipResolve: true }
      )
    ).to.deep.equal({ schemas: null, tables: null });
  });

  it('does not trust unqualified refs when a provided map lacks the node', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='x'`,
        'table_schema',
        { skipResolve: false }
      )
    ).to.deep.equal({ schemas: ['x'], tables: null });
    const ast = parseSelect(`SELECT * ${COLUMNS_FROM} WHERE table_schema='x'`);
    const result = extractSchemaTableFilter(ast.where as ExpressionValue, {
      from: (ast.from as { type: string }[])[0] as never,
      schemaColumn: 'table_schema',
      session: new Session({ dynamoDBClientConfig: null }),
      signal: new AbortController().signal,
      columnRefMap: new Map(),
    });
    expect(result).to.deep.equal({ schemas: null, tables: null });
  });

  it('accepts unqualified refs when no map was provided at all', () => {
    expect(
      filterFor(
        `SELECT * ${COLUMNS_FROM} WHERE table_schema='x'`,
        'table_schema',
        { skipResolve: true }
      )
    ).to.deep.equal({ schemas: ['x'], tables: null });
  });

  it('does not trust refs owned by a different from in the map', () => {
    const ast = parseSelect(
      `SELECT * FROM information_schema.tables, information_schema.columns WHERE table_schema='x'`
    );
    const froms = ast.from as never[];
    const session = new Session({ dynamoDBClientConfig: null });
    function call(from: never) {
      return extractSchemaTableFilter(ast.where as ExpressionValue, {
        from,
        schemaColumn: 'table_schema',
        session,
        signal: new AbortController().signal,
        columnRefMap: resolveReferences(ast).columnRefMap,
      });
    }
    // ambiguous unqualified name across two froms: never restrict either
    expect(call(froms[0] as never)).to.deep.equal({
      schemas: null,
      tables: null,
    });
    expect(call(froms[1] as never)).to.deep.equal({
      schemas: null,
      tables: null,
    });
  });

  it('never throws on odd shapes', () => {
    const ast = parseSelect(`SELECT * ${COLUMNS_FROM} WHERE table_schema='a'`);
    const from = (ast.from as { type: string }[])[0] as never;
    const session = new Session({ dynamoDBClientConfig: null });
    const state = {
      from,
      schemaColumn: 'table_schema' as const,
      session,
      signal: new AbortController().signal,
    };
    expect(extractSchemaTableFilter(null, state)).to.deep.equal({
      schemas: null,
      tables: null,
    });
    expect(extractSchemaTableFilter(undefined, state)).to.deep.equal({
      schemas: null,
      tables: null,
    });
    expect(
      extractSchemaTableFilter({ type: 'garbage' } as never, state)
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      extractSchemaTableFilter(
        {
          type: 'binary_expr',
          operator: 'IN',
          left: { type: 'column_ref', column: 'table_schema' },
        } as never,
        state
      )
    ).to.deep.equal({ schemas: null, tables: null });
    expect(
      extractSchemaTableFilter(
        {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', column: 'table_schema' },
          right: { type: 'column_ref', column: 'table_name' },
        } as never,
        state
      )
    ).to.deep.equal({ schemas: null, tables: null });
  });
});
