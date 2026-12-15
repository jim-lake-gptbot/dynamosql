// Public surface of the fast-path grammar. The implementation lives in ast.ts (types and
// NO_MATCH), constants.ts, tokens.ts, context.ts, expressions.ts, functions.ts, select.ts and
// ddl.ts.
export * from './ast'
export { parseSelectWithoutFrom } from './select'
export { parseDropTable } from './ddl'
export type { DropParse } from './ddl'
export { parseInsertTable } from './insert'
export type { InsertParse } from './insert'
