// Fast path for the MySQL parser. It handles a small subset of statements and
// returns the same AST the Peggy grammar returns. Anything else returns
// UNSUPPORTED and the Peggy grammar parses the input.
//
// Contract:
// - tryFast(input, parseOptions, diag) returns the AST or UNSUPPORTED. It does
//   not throw for input it does not understand. Any exception is a bug.
// - parseOptions must be undefined or exactly { includeLocations: false }.
//   Any other value declines.
// - diag, when given, receives { reason, pos, token } for the first decline.
//   The release path passes undefined.
// - The default export wrapMysql(peggyParse) keeps the public parse signature.

import { parseSelectWithoutFrom, parseSelectAstOnly, parseParenUnion, parseSetOpChain, parseSetOpChainAt, startsWithParen, RESTART,parseDropTable, parseInsertTable, parseUpdateTable, parseUpdateWithSeed, parseDeleteTable, parseDeleteWithSeed, parseCreateTable, parseShow, parseUseText, parseSetText, parseTransactionText, selectAst, parseWithSeed, parseSelectFromSeed, parseCallText, parseTableText, parseValuesText, parseLoadDataText } from './mysql-fast/parser'
import { parseAlterTable, parseOptimizeTable, parseDescTable } from './mysql-fast/alter'
import { publicColumnList } from './mysql-fast/ast'
import { isSpace, skipSpaceComments } from './mysql-fast/scanner'
import { beginPoolScope, currentStreamBase, currentTailPos, endPoolScope, noteStreamSlice, resetStreamWindow } from './mysql-fast/tokens'
import { expandVersionComments } from './version-comments.js'
import type { AlterTableParse, OptimizeParse, DescParse } from './mysql-fast/alter'
import type { CallParse, CreateParse, DeleteParse, DropIndexParse, DropDatabaseParse, DropParse, InsertParse, LoadDataParse, SetParse, ShowParse, TableParse, TransactionParse, UpdateParse, UseParse, ValuesParse } from './mysql-fast/parser'

import type { ColumnRefNode, Expr, FromNode, SelectAst, SelectDecline, SelectParse } from './mysql-fast/parser'

export const UNSUPPORTED: unique symbol = Symbol('mysql-fast:unsupported')
export type Unsupported = typeof UNSUPPORTED

// Peggy's parse entry point as the wrapper sees it. Typed once here, at the boundary.
export interface PeggyParser {
  parse(input: string, parseOptions?: unknown): unknown
}

export interface Diag {
  reason?: string
  pos?: number | null
  token?: string | null
}

export interface ParseOptionsLike {
  includeLocations?: boolean
}

export interface SelectResult {
  tableList: string[]
  columnList: string[]
  ast: SelectAst
}

export interface DropResult {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'drop'
    keyword: 'table'
    prefix: 'if exists' | null
    name: FromNode[]
    temporary: 'temporary' | undefined
    suffix: [{ type: 'origin', value: 'restrict' | 'cascade' }] | undefined
  }
}

export interface DropDatabaseResult {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'drop'
    keyword: 'database' | 'schema'
    prefix: 'if exists' | null
    name: string
  }
}

export interface DropIndexResult {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'drop'
    keyword: 'index'
    name: ColumnRefNode
    table: { db: string | null, table: string }
    options: null
  }
}

export interface InsertResult {
  tableList: string[]
  columnList: string[]
  ast: InsertParse['ast']
}

export interface UpdateResult {
  tableList: string[]
  columnList: string[]
  ast: UpdateParse['ast']
}

export interface DeleteResult {
  tableList: string[]
  columnList: string[]
  ast: DeleteParse['ast']
}

export interface CreateResult {
  tableList: string[]
  columnList: string[]
  ast: CreateParse['ast']
}

export interface ShowResult {
  tableList: string[]
  columnList: string[]
  ast: ShowParse['ast']
}

export interface UseResult {
  tableList: string[]
  columnList: string[]
  ast: UseParse['ast']
}

export interface SetResult {
  tableList: string[]
  columnList: string[]
  ast: SetParse['ast']
}

export interface TransactionResult {
  tableList: string[]
  columnList: string[]
  ast: TransactionParse['ast']
}

export interface CallResult {
  tableList: string[]
  columnList: string[]
  ast: CallParse['ast']
}

export interface TableResult {
  tableList: string[]
  columnList: string[]
  ast: TableParse['ast']
}

export interface ValuesResult {
  tableList: string[]
  columnList: string[]
  ast: ValuesParse['ast']
}

export interface LoadDataResult {
  tableList: string[]
  columnList: string[]
  ast: LoadDataParse['ast']
}

export type { Expr, SelectParse }

// The eligibility check runs on every call. It must not memoize on object identity: a caller
// may mutate its options object between parses (flip `includeLocations`, add or remove a key),
// and a cached verdict would route the call by the object's old shape. Release callers pass one
// stable options object (the wrapper's DEFAULT parseOptions), so the check costs an
// Object.keys allocation per call; the per-call evaluation is what keeps mutated options correct.
function isDefaultOptions(parseOptions: unknown): boolean {
  if (parseOptions == null) return true
  const keys = Object.keys(parseOptions)
  const options = parseOptions as ParseOptionsLike
  return keys.length === 1 && keys[0] === 'includeLocations' && options.includeLocations === false
}

// O(1) statement-kind check. Reads at most the leading whitespace and the first keyword, with
// no allocation and no whole-input work. Returns the leading keyword (SELECT, DROP, INSERT, UPDATE, DELETE, CREATE, SHOW, USE, SET, START, BEGIN, COMMIT, ROLLBACK, CALL, TABLE, VALUES, VALUE or LOAD) when the input
// starts with that keyword followed by whitespace, '(' (SELECT only), a hint comment `/*+` (hintable verbs only), or the end of input.
// Otherwise null.
type LeadKeyword = 'SELECT' | 'WITH' | 'EXPLAIN' | 'DROP' | 'ALTER' | 'OPTIMIZE' | 'DESC' | 'DESCRIBE' | 'INSERT' | 'REPLACE' | 'UPDATE' | 'DELETE' | 'CREATE' | 'SHOW' | 'USE' | 'SET' | 'START' | 'BEGIN' | 'COMMIT' | 'ROLLBACK' | 'SAVEPOINT' | 'RELEASE' | 'CALL' | 'TABLE' | 'VALUES' | 'VALUE' | 'LOAD'

function leadingKeyword(input: string): LeadKeyword | null {
  let pos = 0
  while (pos < input.length && isSpace(input.charCodeAt(pos))) pos += 1
  // Corpus-frequency order (SELECT, CREATE, DROP, INSERT, SHOW, UPDATE, DELETE, USE, SET, ...)
  // keeps the hot verbs at the front of the match cascade. Prefix pairs keep their relative
  // order: DESCRIBE before DESC, VALUES before VALUE, so the longer word wins the match.
  const kind: LeadKeyword | null = matchesKeyword(input, pos, 'SELECT') ? 'SELECT'
    : matchesKeyword(input, pos, 'CREATE') ? 'CREATE'
    : matchesKeyword(input, pos, 'DROP') ? 'DROP'
    : matchesKeyword(input, pos, 'INSERT') ? 'INSERT'
    : matchesKeyword(input, pos, 'SHOW') ? 'SHOW'
    : matchesKeyword(input, pos, 'UPDATE') ? 'UPDATE'
    : matchesKeyword(input, pos, 'DELETE') ? 'DELETE'
    : matchesKeyword(input, pos, 'USE') ? 'USE'
    : matchesKeyword(input, pos, 'SET') ? 'SET'
    : matchesKeyword(input, pos, 'WITH') ? 'WITH'
    : matchesKeyword(input, pos, 'EXPLAIN') ? 'EXPLAIN'
    : matchesKeyword(input, pos, 'REPLACE') ? 'REPLACE'
    : matchesKeyword(input, pos, 'ALTER') ? 'ALTER'
    : matchesKeyword(input, pos, 'OPTIMIZE') ? 'OPTIMIZE'
    : matchesKeyword(input, pos, 'DESCRIBE') ? 'DESCRIBE'
    : matchesKeyword(input, pos, 'DESC') ? 'DESC'
    : matchesKeyword(input, pos, 'START') ? 'START'
    : matchesKeyword(input, pos, 'BEGIN') ? 'BEGIN'
    : matchesKeyword(input, pos, 'COMMIT') ? 'COMMIT'
    : matchesKeyword(input, pos, 'ROLLBACK') ? 'ROLLBACK'
    : matchesKeyword(input, pos, 'SAVEPOINT') ? 'SAVEPOINT'
    : matchesKeyword(input, pos, 'RELEASE') ? 'RELEASE'
    : matchesKeyword(input, pos, 'CALL') ? 'CALL'
    : matchesKeyword(input, pos, 'TABLE') ? 'TABLE'
    : matchesKeyword(input, pos, 'VALUES') ? 'VALUES'
    : matchesKeyword(input, pos, 'VALUE') ? 'VALUE'
    : matchesKeyword(input, pos, 'LOAD') ? 'LOAD'
    : null
  if (kind === null) return null
  const after = pos + kind.length
  if (after === input.length) return kind
  const next = input.charCodeAt(after)
  if (isSpace(next)) return kind
  if (kind === 'SELECT' && next === 0x28) return kind // '('
  // `SELECT/*+ ... */` and the same for a write verb: the statement reader reads the hint comment.
  if (next === 0x2f && input.charCodeAt(after + 1) === 0x2a && input.charCodeAt(after + 2) === 0x2b && isHintLead(kind)) return kind
  return null
}

function isHintLead(kind: LeadKeyword): boolean {
  return kind === 'SELECT' || kind === 'INSERT' || kind === 'REPLACE' || kind === 'UPDATE' || kind === 'DELETE'
}

// Case-insensitive match of an uppercase ASCII word at pos, without building a substring.
function matchesKeyword(input: string, pos: number, word: string): boolean {
  if (input.length - pos < word.length) return false
  for (let index = 0; index < word.length; index += 1) {
    const code = input.charCodeAt(pos + index) & 0xdf
    if (code !== word.charCodeAt(index)) return false
  }
  return true
}

// (The leading-verb scan uses `isSpace` from the scanner: the same four codes, without the
// per-character Set lookup.)

// Records the first decline in diag. Later declines do not overwrite it.
function declineWith(diag: Diag | undefined, reason: string, pos: number | null, token: string | null): Unsupported {
  if (diag && !diag.reason) {
    diag.reason = reason
    diag.pos = pos
    diag.token = token
  }
  return UNSUPPORTED
}

export type ExplainFormat = 'JSON' | 'TREE' | 'TRADITIONAL'

// EXPLAIN [FORMAT=...] SELECT, UPDATE, DELETE, INSERT or REPLACE. Peggy's node has `format` only when the FORMAT clause is present.
export interface ExplainResult {
  tableList: string[]
  columnList: string[]
  ast: {
    type: 'explain'
    expr: SelectAst | UpdateParse['ast'] | DeleteParse['ast'] | InsertParse['ast']
    format?: ExplainFormat
  }
}

type FastResult = SelectResult | ExplainResult | DropResult | DropDatabaseResult | DropIndexResult | InsertResult | UpdateResult | DeleteResult | CreateResult | ShowResult | UseResult | SetResult | TransactionResult | CallResult | TableResult | ValuesResult | LoadDataResult | AlterTableParse | OptimizeParse | DescParse

// A statement ended by `;`. Peggy wraps its ast in a one-element array, so `ast` becomes A[].
type Wrap<T> = T extends { ast: infer A } ? Omit<T, 'ast'> & { ast: A[] } : never
type TerminatedResult = Wrap<FastResult>

// Client wrapping that the wrapper removes before the statement parsers run. `text` is the statement.
// `terminated` is true when the last non-whitespace character is a `;`. Whether that `;` actually
// ends the SQL is a lexical question decided after the parse (see `terminatedShape`): inside a line
// comment it does not. `start` is the offset of `text` in the stripped input.
interface Stripped {
  text: string
  terminated: boolean
  start: number
}

// Removes leading `/* ... */` comments and one `;` that is the last non-whitespace character.
// A leading `/*!` (version comment) survives expansion only when the expansion stopped early on an
// unterminated comment; it is left in place, so that statement still declines to the grammar. A
// leading `/*+` comes before the verb, outside any hint window, so it is an ordinary comment and is
// removed like one. A comment with no closing `*/` returns null. Nothing else is removed.
// `start` locates the kept text in the input so the window check keeps the input's coordinates.
function stripClientWrapping(input: string): Stripped | null {
  let start = 0
  const len = input.length
  for (;;) {
    let pos = start
    while (pos < len && isSpace(input.charCodeAt(pos))) pos += 1
    if (input.charCodeAt(pos) !== 47 || input.charCodeAt(pos + 1) !== 42) break // '/*'
    const next = input.charCodeAt(pos + 2)
    if (next === 33) break // '/*!' stays in the text and declines
    const close = input.indexOf('*/', pos + 2)
    if (close < 0) return null
    start = close + 2
  }
  let end = len
  while (end > start && isSpace(input.charCodeAt(end - 1))) end -= 1
  if (end > start && input.charCodeAt(end - 1) === 59) { // ';'
    return { text: input.slice(start, end - 1), terminated: true, start }
  }
  return { text: input.slice(start), terminated: false, start }
}

// What the removed trailing `;` turned out to be.
const SEMI_TERMINATES = 0   // a real statement separator: the ast becomes a one-element array
const SEMI_IN_COMMENT = 1   // inside a line comment: one statement, no array
const SEMI_UNDECIDED = 2    // could not decide from the lex tail: let Peggy parse the input

// Decide, with the real comment/whitespace skipper, whether the `;` at `semiPos` terminated the
// statement. `textBase` locates the parsed text in `expanded`; `tail` is where the parser's stream
// stopped scanning (-1: never reached the end). The skip runs once per statement.
// `skipSpaceComments` stops at the first significant character: landing exactly on the `;` makes it
// a terminator. Running to the end of input means a line comment opened before the `;` and swallowed
// it, so it is not a terminator. Anything else (a `/*!` marker or an unterminated block comment in
// the tail) cannot follow a successful parse; it declines for safety. When the tail is not recorded
// (a route that answered without reading the stream to the end), a `#` right before the `;` can only
// be an open line comment: a literal or block comment that would close it must end before the `;`,
// and the parse succeeding proves none does. Other unrecorded cases keep the previous treatment of
// the `;` as a terminator.
function terminatedShape(expanded: string, textBase: number, tail: number, semiPos: number): number {
  if (tail >= 0) {
    const next = skipSpaceComments(expanded, textBase + tail, SKIP_DECLINE)
    if (next === semiPos) return SEMI_TERMINATES
    if (next >= expanded.length) return SEMI_IN_COMMENT
    return SEMI_UNDECIDED
  }
  if (expanded.charCodeAt(semiPos - 1) === 35) return SEMI_IN_COMMENT // '#'
  return SEMI_TERMINATES
}

// Scratch decline position for the tail check; the return value is what matters here.
const SKIP_DECLINE = { pos: 0 }

// Top-level entries own a token-buffer pool scope: the streams built by this call (and by nested
// route calls inside it) lease pooled buffers that are released here, once no consumer can still
// hold a stream over them. Reentrant entries nest correctly through the mark save/restore.
export function tryFast(input: unknown, parseOptions?: unknown, diag?: Diag): FastResult | TerminatedResult | Unsupported {
  const mark = beginPoolScope()
  try { return tryFastRoute(input, parseOptions, diag, true) }
  finally { endPoolScope(mark) }
}

// Shared body of tryFast. With publicLists false, the top-level columnList keeps its internal
// QSEP form. Only astOnly passes false, and it reads the ast alone. Every other decision is the same.
function tryFastRoute(input: unknown, parseOptions: unknown, diag: Diag | undefined, publicLists: boolean): FastResult | TerminatedResult | Unsupported {
  if (typeof input !== 'string') return declineWith(diag, 'not-string', null, null)
  if (!isDefaultOptions(parseOptions)) return declineWith(diag, 'options', null, null)
  const prepared = prepareFastInput(input)
  if (prepared === null) return declineWith(diag, 'comment', null, null)
  return finishPrepared(prepared, diag, publicLists)
}

// The work every route entry shares: the version-comment expansion (the same length-preserving one
// the Peggy grammar applies in its initializer — shared module, inlined there by scripts/grammar.js;
// without `/*!` it returns the input unchanged, and every position in the result is a position in
// the original statement), the client wrapping strip, and the leading keyword. Null when a leading
// comment is unterminated. `astOnly` and `tryFastRoute` call this once and share the result.
function prepareFastInput(input: string): Prepared | null {
  const expanded = expandVersionComments(input)
  const stripped = stripClientWrapping(expanded)
  if (stripped === null) return null
  return { expanded, stripped, lead: leadingKeyword(stripped.text) }
}

// The prepared statement of one fast route. `stripped.text` is a slice of `expanded` (a leading
// comment may have been dropped), and readers may slice it again; the window base keeps every
// offset in expanded coordinates.
interface Prepared {
  expanded: string
  stripped: Stripped
  lead: LeadKeyword | null
}

// Runs the dispatch and the terminated wrap on prepared input. Exactly one route decision is
// made per call: a success (wrapped or not) or UNSUPPORTED.
function finishPrepared(prepared: Prepared, diag: Diag | undefined, publicLists: boolean): FastResult | TerminatedResult | Unsupported {
  const stripped = prepared.stripped
  resetStreamWindow(stripped.start)
  const result = tryFastStatement(stripped.text, prepared.lead, diag, publicLists)
  if (result === UNSUPPORTED) return result
  if (!stripped.terminated) return result
  // The last `;` was removed as a candidate terminator. Confirm with the lexer that it ended the
  // SQL: a `;` inside a trailing line comment (or on an undecidable boundary) does not.
  const shape = terminatedShape(prepared.expanded, currentStreamBase(), currentTailPos(), stripped.start + stripped.text.length)
  if (shape === SEMI_IN_COMMENT) return result
  if (shape === SEMI_UNDECIDED) return declineWith(diag, 'tail-semicolon', null, null)
  return { ...result, ast: [result.ast] } as TerminatedResult
}

// Every statement result leaves here. Internal columnList entries are QSEP-joined; the public
// result uses `::` and drops duplicates by that text.
function tryFastStatement(input: string, lead: LeadKeyword | null, diag: Diag | undefined, publicLists: boolean): FastResult | Unsupported {
  // publicLists is false only for astOnly/astify, which reads the ast alone: tableList work is off
  // that hot path (buildTableList gates only list construction, never a decline, so the AST and the
  // accept/decline set are unchanged). columnList work stays — finishColumnList's alias-conflict
  // decline depends on it, and that decline shapes routing.
  const result = tryFastStatementInner(input, lead, diag, publicLists)
  if (!publicLists || result === UNSUPPORTED || !('columnList' in result)) return result
  result.columnList = publicColumnList(result.columnList)
  return result
}

function tryFastStatementInner(input: string, lead: LeadKeyword | null, diag?: Diag, buildTableList = true): FastResult | Unsupported {
  if (lead === 'EXPLAIN') return tryExplain(input, diag)
  if (lead === 'DROP') return tryDrop(input, diag)
  if (lead === 'ALTER') return tryAlter(input, diag)
  if (lead === 'OPTIMIZE') return tryOptimize(input, diag)
  if (lead === 'DESC' || lead === 'DESCRIBE') return tryDesc(input, diag)
  if (lead === 'INSERT' || lead === 'REPLACE') return tryInsert(input, diag)
  if (lead === 'UPDATE') return tryUpdate(input, diag)
  if (lead === 'DELETE') return tryDelete(input, diag)
  if (lead === 'CREATE') return tryCreate(input, diag)
  if (lead === 'SHOW') return tryShow(input, diag)
  if (lead === 'USE') return tryUse(input, diag)
  if (lead === 'SET') return trySet(input, diag)
  if (lead === 'START' || lead === 'BEGIN' || lead === 'COMMIT' || lead === 'ROLLBACK' || lead === 'SAVEPOINT' || lead === 'RELEASE') return tryTransaction(input, diag)
  if (lead === 'CALL') return tryCall(input, diag)
  if (lead === 'TABLE') return tryTable(input, diag)
  if (lead === 'VALUES' || lead === 'VALUE') return tryValues(input, diag)
  if (lead === 'LOAD') return tryLoadData(input, diag)
  if (lead === null && startsWithParen(input)) {
    const paren = parseParenUnion(input, buildTableList)
    if ('decline' in paren) {
      // Wave 2i: the generalized chain engine accepts the paren-start shapes the two-branch
      // route declines. If it declines too, the original decline reason and position stand.
      const chain = parseSetOpChain(input, { buildTableList })
      if ('decline' in chain) {
        const { reason, pos, token } = paren.decline ?? { reason: 'unknown', pos: null, token: null }
        return declineWith(diag, reason, pos, token)
      }
      return { tableList: chain.tableList, columnList: chain.columnList, ast: chain.ast }
    }
    return { tableList: paren.tableList, columnList: paren.columnList, ast: paren.ast }
  }
  if (lead === 'WITH') return tryWithStatement(input, diag)
  if (lead !== 'SELECT') return declineWith(diag, 'not-select', null, null)
  const parsed: SelectParse | SelectDecline = parseSelectWithoutFrom(input, buildTableList)
  if ('decline' in parsed) {
    const chain = parseSetOpChain(input, { buildTableList })
    if ('decline' in chain) {
      const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
      return declineWith(diag, reason, pos, token)
    }
    return { tableList: chain.tableList, columnList: chain.columnList, ast: chain.ast }
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : selectAst(parsed),
  }
}

// `WITH ... <verb> ...`. The CTE list is read first, then the outer verb dispatches: DELETE and
// UPDATE run their DML routes with the seed, and anything else goes to the select route unchanged
// (its own `not-select` decline at the verb token reproduces the old behavior for the rest). The
// grammar's with_clause only precedes SELECT, DELETE and UPDATE — WITH plus INSERT or REPLACE is
// rejected by Peggy itself, so those verbs need no route here.
function tryWithStatement(input: string, diag?: Diag): FastResult | Unsupported {
  const seeded = parseWithSeed(input)
  if ('decline' in seeded) {
    const { reason, pos, token } = seeded.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  const verb = seeded.stream.at(seeded.index)
  if (verb !== undefined && verb.kind === 'word' && (verb.upper === 'DELETE' || verb.upper === 'UPDATE')) {
    const parsed = verb.upper === 'DELETE'
      ? parseDeleteWithSeed(seeded.stream, seeded.seed, seeded.index)
      : parseUpdateWithSeed(seeded.stream, seeded.seed, seeded.index)
    if ('decline' in parsed) {
      const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
      return declineWith(diag, reason, pos, token)
    }
    return parsed
  }
  const parsed: SelectParse | SelectDecline = parseSelectFromSeed(seeded.stream, seeded.seed, seeded.index)
  if ('decline' in parsed) {
    // Wave 2i: the engine reads the seed entries and CTE-body aliases like the select route.
    const chain = parseSetOpChainAt(seeded.stream, seeded.index, { seedEntries: seeded.seed.entries, aliases: seeded.seed.aliases })
    if ('decline' in chain) {
      const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
      return declineWith(diag, reason, pos, token)
    }
    const tableList = Array.from(new Set([...seeded.seed.tables, ...chain.tableList]))
    return {
      tableList  : tableList,
      columnList : chain.columnList,
      ast        : { ...chain.ast, with: seeded.seed.nodes },
    }
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : selectAst(parsed),
  }
}

// EXPLAIN [FORMAT=JSON|TREE|TRADITIONAL] of a select or write child. The SELECT readers parse the
// child, including a set-operation chain (`explain_child = t:set_op_stmt`; the grammar accepts it —
// an earlier comment here claimed the opposite, corrected in wave 2i). The `EXPLAIN <table>` desc
// form and any other shape decline, so Peggy parses the original statement once.
function tryExplain(input: string, diag?: Diag): ExplainResult | Unsupported {
  let pos = skipSpaceCodes(input, 'EXPLAIN'.length)
  let format: ExplainFormat | undefined
  if (matchesKeyword(input, pos, 'FORMAT') && !isIdentPartCode(input.charCodeAt(pos + 6))) {
    pos = skipSpaceCodes(input, pos + 6)
    if (input.charCodeAt(pos) !== 0x3d) return declineWith(diag, 'explain-format', pos, null) // '='
    pos = skipSpaceCodes(input, pos + 1)
    const quote = input.charCodeAt(pos)
    const quoted = quote === 0x27 || quote === 0x22 // ' or "
    if (quoted) pos += 1
    const name = readExplainFormat(input, pos)
    if (name === null) return declineWith(diag, 'explain-format', pos, null)
    pos += name.length
    if (quoted) {
      if (input.charCodeAt(pos) !== quote) return declineWith(diag, 'explain-format', pos, null)
      pos += 1
    } else if (isIdentPartCode(input.charCodeAt(pos))) {
      return declineWith(diag, 'explain-format', pos, null)
    }
    format = name
    pos = skipSpaceCodes(input, pos)
  }
  const rest = input.slice(pos)
  // The child readers get a front slice of the statement text: shift the window base so the
  // version-comment marks and the lex tail keep the expanded input's coordinates.
  noteStreamSlice(pos)
  const child = leadingKeyword(rest)
  if (child === 'UPDATE' || child === 'DELETE' || child === 'INSERT' || child === 'REPLACE') {
    // The write readers decline with their own reason. Their result already has Peggy's shape.
    const inner = child === 'UPDATE' ? tryUpdate(rest, diag)
      : child === 'DELETE' ? tryDelete(rest, diag)
      : tryInsert(rest, diag)
    if (inner === UNSUPPORTED) return UNSUPPORTED
    return {
      tableList  : inner.tableList,
      columnList : inner.columnList,
      ast        : format === undefined
        ? { type: 'explain', expr: inner.ast }
        : { type: 'explain', expr: inner.ast, format },
    }
  }
  // A select child of any kind the select route parses: a plain select, a set-operation chain, a
  // chain that starts with a parenthesized operand, or a WITH statement (explain_child is
  // set_op_stmt, whose head select_stmt_nake carries the with_clause). Wave 2i converted the chain
  // forms; an earlier decline here rested on a wrong belief about the grammar.
  if (child === 'WITH') {
    const seeded = tryWithStatement(rest, diag)
    if (seeded === UNSUPPORTED) return UNSUPPORTED
    const childAst = seeded.ast as unknown as ExplainResult['ast']['expr']
    return {
      tableList  : seeded.tableList,
      columnList : seeded.columnList,
      ast        : format === undefined
        ? { type: 'explain', expr: childAst }
        : { type: 'explain', expr: childAst, format },
    }
  }
  if (child === null && startsWithParen(rest)) {
    const paren = parseParenUnion(rest)
    if ('decline' in paren) {
      const chain = parseSetOpChain(rest)
      if ('decline' in chain) {
        const { reason, pos: declinePos, token } = paren.decline ?? { reason: 'unknown', pos: null, token: null }
        return declineWith(diag, reason, declinePos, token)
      }
      return {
        tableList  : chain.tableList,
        columnList : chain.columnList,
        ast        : format === undefined
          ? { type: 'explain', expr: chain.ast }
          : { type: 'explain', expr: chain.ast, format },
      }
    }
    return {
      tableList  : paren.tableList,
      columnList : paren.columnList,
      ast        : format === undefined
        ? { type: 'explain', expr: paren.ast }
        : { type: 'explain', expr: paren.ast, format },
    }
  }
  const parsed: SelectParse | SelectDecline = parseSelectWithoutFrom(rest)
  if ('decline' in parsed) {
    const chain = parseSetOpChain(rest)
    if ('decline' in chain) {
      const { reason, pos: declinePos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
      return declineWith(diag, reason, declinePos, token)
    }
    return {
      tableList  : chain.tableList,
      columnList : chain.columnList,
      ast        : format === undefined
        ? { type: 'explain', expr: chain.ast }
        : { type: 'explain', expr: chain.ast, format },
    }
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : format === undefined
      ? { type: 'explain', expr: selectAst(parsed) }
      : { type: 'explain', expr: selectAst(parsed), format },
  }
}

const EXPLAIN_FORMATS: readonly ExplainFormat[] = ['JSON', 'TREE', 'TRADITIONAL']

// The format name at pos, matched case-insensitively and returned uppercase. Null when no name matches.
function readExplainFormat(input: string, pos: number): ExplainFormat | null {
  for (const name of EXPLAIN_FORMATS) {
    if (matchesKeyword(input, pos, name)) return name
  }
  return null
}

function skipSpaceCodes(input: string, pos: number): number {
  let index = pos
  while (index < input.length && isSpace(input.charCodeAt(index))) index += 1
  return index
}

// Same character class as Peggy's ident_part: ASCII letters, digits, `_` and `$`, and any code from U+0080.
function isIdentPartCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code === 0x24 || code >= 0x80
}

// ALTER TABLE for the subset. Declines are handled in alter.ts.
function tryAlter(input: string, diag?: Diag): AlterTableParse | Unsupported {
  const parsed: AlterTableParse | SelectDecline = parseAlterTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// OPTIMIZE TABLE for the subset. Declines are handled in alter.ts.
function tryOptimize(input: string, diag?: Diag): OptimizeParse | Unsupported {
  const parsed: OptimizeParse | SelectDecline = parseOptimizeTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// DESC and DESCRIBE for the subset. Declines are handled in alter.ts.
function tryDesc(input: string, diag?: Diag): DescParse | Unsupported {
  const parsed: DescParse | SelectDecline = parseDescTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// DROP TABLE. Peggy returns the statement node itself. Its temporary and suffix keys are always
// present, holding undefined when the clause is absent.
function tryDrop(input: string, diag?: Diag): DropResult | DropDatabaseResult | DropIndexResult | Unsupported {
  const parsed: DropParse | DropDatabaseParse | DropIndexParse | SelectDecline = parseDropTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  if ('keyword' in parsed) {
    if (parsed.keyword === 'index') {
      // The grammar's DROP INDEX action writes type, keyword, name, table, options in this order.
      return {
        tableList: parsed.tableList,
        columnList: parsed.columnList,
        ast: { type: 'drop', keyword: 'index', name: parsed.name, table: parsed.table, options: parsed.options },
      }
    }
    return { tableList: parsed.tableList, columnList: parsed.columnList, ast: { type: 'drop', keyword: parsed.keyword, prefix: parsed.prefix, name: parsed.name } }
  }
  return {
    tableList  : parsed.tableList,
    columnList : parsed.columnList,
    ast        : {
      type      : 'drop',
      keyword   : 'table',
      prefix    : parsed.prefix,
      name      : parsed.name,
      temporary : parsed.temporary === 'temporary' ? 'temporary' : undefined,
      suffix    : parsed.suffix === null ? undefined : [{ type: 'origin', value: parsed.suffix }],
    },
  }
}

// INSERT ... VALUES. Peggy returns the statement node with the table, columns, values, partition,
// prefix and on_duplicate_update keys, in that order. Declines are handled in insert.ts.
function tryInsert(input: string, diag?: Diag): InsertResult | Unsupported {
  const parsed: InsertParse | SelectDecline = parseInsertTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// UPDATE for the subset. Declines are handled in update.ts.
function tryUpdate(input: string, diag?: Diag): UpdateResult | Unsupported {
  const parsed: UpdateParse | SelectDecline = parseUpdateTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// DELETE for the subset. Declines are handled in delete.ts.
function tryDelete(input: string, diag?: Diag): DeleteResult | Unsupported {
  const parsed: DeleteParse | SelectDecline = parseDeleteTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// CREATE TABLE ... AS SELECT. Declines are handled in create.ts.
function tryCreate(input: string, diag?: Diag): CreateResult | Unsupported {
  const parsed: CreateParse | SelectDecline = parseCreateTable(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// The SHOW forms listed in show.ts. Declines are handled there.
function tryShow(input: string, diag?: Diag): ShowResult | Unsupported {
  const parsed: ShowParse | SelectDecline = parseShow(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// USE db. Declines are handled in misc.ts.
function tryUse(input: string, diag?: Diag): UseResult | Unsupported {
  const parsed: UseParse | SelectDecline = parseUseText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// SET assignments. Declines are handled in misc.ts.
function trySet(input: string, diag?: Diag): SetResult | Unsupported {
  const parsed: SetParse | SelectDecline = parseSetText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// START TRANSACTION, BEGIN, COMMIT and ROLLBACK. Declines are handled in misc.ts.
function tryTransaction(input: string, diag?: Diag): TransactionResult | Unsupported {
  const parsed: TransactionParse | SelectDecline = parseTransactionText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// CALL. Declines are handled in other-dml.ts.
function tryCall(input: string, diag?: Diag): CallResult | Unsupported {
  const parsed: CallParse | SelectDecline = parseCallText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// TABLE name. Declines are handled in other-dml.ts.
function tryTable(input: string, diag?: Diag): TableResult | Unsupported {
  const parsed: TableParse | SelectDecline = parseTableText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// Standalone VALUES/VALUE rows. Declines are handled in other-dml.ts.
function tryValues(input: string, diag?: Diag): ValuesResult | Unsupported {
  const parsed: ValuesParse | SelectDecline = parseValuesText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// LOAD DATA. Declines are handled in other-dml.ts.
function tryLoadData(input: string, diag?: Diag): LoadDataResult | Unsupported {
  const parsed: LoadDataParse | SelectDecline = parseLoadDataText(input)
  if ('decline' in parsed) {
    const { reason, pos, token } = parsed.decline ?? { reason: 'unknown', pos: null, token: null }
    return declineWith(diag, reason, pos, token)
  }
  return parsed
}

// The AST of `parse(input, parseOptions)`, for `astify`. A flat top-level SELECT is parsed
// without building the column and table lists, which astify discards. Anything else, including
// every input the AST-only route cannot finish, goes through the full `parse` unchanged, so the
// result is always the `ast` that `parse` would return.
function astOnly(input: unknown, parseOptions: unknown, peggyParse: PeggyParser['parse']): unknown {
  // Top-level pool scope (see tryFast): streams built by this call, including the re-routed
  // finishPrepared, lease from it and release here. The scope lives in this thin wrapper because
  // bench and difftest scripts anchor on exact source text inside the astOnly body as it appears
  // in the built bundle; a try/finally around that body would shift every anchor by one indent.
  const mark = beginPoolScope()
  try {
    return astOnlyBody(input, parseOptions, peggyParse)
  } finally {
    endPoolScope(mark)
  }
}

function astOnlyBody(input: unknown, parseOptions: unknown, peggyParse: PeggyParser['parse']): unknown {
  if (typeof input === 'string' && isDefaultOptions(parseOptions)) {
    // The expansion, the client wrapping strip and the verb are computed once and shared by the
    // AST-only SELECT branch and the full route below. `tryFastRoute` keeps the untouched original
    // string for the Peggy fallback.
    const prepared = prepareFastInput(input)
    if (prepared !== null) {
      const stripped = prepared.stripped
      if (prepared.lead === 'SELECT') {
        resetStreamWindow(stripped.start)
        const ast = parseSelectAstOnly(stripped.text)
        if (ast !== RESTART) {
          // Experiment A: parseSelectAstOnly returns the FINAL SelectAst built once at its own
          // exit; the selectAst(body) conversion no longer runs on this path. The [ast] /
          // terminatedShape wrappers stay outside, exactly as before.
          if (!stripped.terminated) return ast
          const shape = terminatedShape(prepared.expanded, currentStreamBase(), currentTailPos(), stripped.start + stripped.text.length)
          if (shape === SEMI_TERMINATES) return [ast]
          if (shape === SEMI_IN_COMMENT) return ast
          // Undecidable lex tail: fall through to the full route, which declines the same way and
          // hands the statement to the grammar.
        }
      }
      // Writes and restarted SELECTs: the fast parser runs without the top-level column list,
      // which astify never reads. The ast is the same as the complete result.
      const fast = finishPrepared(prepared, undefined, false)
      if (fast !== UNSUPPORTED) return fast.ast
    }
  }
  const result = peggyParse(input as string, parseOptions) as { ast?: unknown } | null | undefined
  return result && result.ast
}
// Test-only fast-only trap. When this environment variable is non-empty, every entry into Peggy
// throws FastOnlyTrap instead of parsing. The check runs only inside the Peggy fallback, so the
// fast path never reads the environment. Nothing here is exported from the package types or docs.
const FAST_ONLY_ENV = 'MYSQL_FAST_ONLY_TRAP'

// The source project compiles without Node types, because the bundle also runs outside Node. The
// environment is read through globalThis, and only on the Peggy path.
interface ProcessLike { env?: Record<string, string | undefined> }
function fastOnlyTrapArmed(): boolean {
  const proc: ProcessLike | undefined = (globalThis as { process?: ProcessLike }).process
  return Boolean(proc?.env?.[FAST_ONLY_ENV])
}

export class FastOnlyTrap extends Error {
  readonly sql: string
  readonly reason: string
  readonly pos: number | null
  readonly token: string | null

  constructor(sql: string, diag: Diag) {
    super(`fast-only: Peggy entered (${diag.reason ?? 'unknown'})`)
    this.name = 'FastOnlyTrap'
    this.sql = sql
    this.reason = diag.reason ?? 'unknown'
    this.pos = diag.pos ?? null
    this.token = diag.token ?? null
  }
}

// Wraps the Peggy entry. Re-runs the fast route with a diagnostic to name the decline reason.
// If the re-run accepts the input, the reason is 'fast-accepted-on-recheck', which points at a
// route mismatch rather than a real decline.
function guardPeggy(peggy: PeggyParser['parse']): PeggyParser['parse'] {
  return function guardedPeggy(input: string, parseOptions?: unknown): unknown {
    if (fastOnlyTrapArmed()) {
      const diag: Diag = {}
      const again = tryFast(input, parseOptions, diag)
      if (again !== UNSUPPORTED && !diag.reason) diag.reason = 'fast-accepted-on-recheck'
      throw new FastOnlyTrap(input, diag)
    }
    return peggy(input, parseOptions)
  }
}

export interface MysqlParse {
  (input: string, parseOptions?: unknown): unknown
  // Internal: the AST-only entry used by Parser.astify. Not part of the public API.
  astOnly(input: string, parseOptions?: unknown): unknown
}

export default function wrapMysql(peggyParse: PeggyParser['parse']): MysqlParse {
  peggyParse = guardPeggy(peggyParse)
  const parse = function parse(input: string, parseOptions?: unknown): unknown {
    const result = tryFast(input, parseOptions)
    if (result === UNSUPPORTED) return peggyParse(input, parseOptions)
    return result
  } as MysqlParse
  parse.astOnly = (input: string, parseOptions?: unknown): unknown => astOnly(input, parseOptions, peggyParse)
  return parse
}
