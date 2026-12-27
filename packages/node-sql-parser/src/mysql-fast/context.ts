import type { ColumnListEntry, ExprResult, NoMatch } from './ast'
import { NO_MATCH } from './ast'
import type { DeclineInfo, Token } from './scanner'
import type { TokenStream } from './tokens'

// Per-call parser state, shared by the grammar modules. One instance is created for each
// parse call, so no state is shared between calls. The grammar functions take this object
// as their first argument. The recursive entry point parseExpr is implemented by the
// subclass in select.ts, which keeps the grammar modules free of import cycles.
export abstract class ParseContext {
  readonly stream: TokenStream
  index: number
  readonly columnList: ColumnListEntry[]
  decline: DeclineInfo | null
  // True only while an ODKU or INSERT ... SET value is parsed. It lets VALUES(col) parse as a
  // function call there. Everywhere else VALUES is a reserved word and declines.
  allowValuesCall: boolean
  // Table aliases (FROM items, including subqueries) in parse order. INSERT ... SELECT reads
  // them to decline when an alias equals the insert target, since the baseline rewrites that
  // insert entry's qualifier to the aliased table.
  tableAliases: string[]
  // False only in the AST-only route (see parseSelectAstOnly). The grammar then skips building
  // columnList and tableList strings, because the AST-only route never reads them.
  collectMeta: boolean
  // Scalar, IN and EXISTS subqueries of a DML statement (see parseDmlSubquery in select.ts). The
  // plain-table names of the subqueries, in parse order, and whether any subquery was parsed.
  dmlSubqueryTables: string[]
  dmlSawSubquery: boolean
  // Count of columnList entries that come from the statement's own references, not from a subquery.
  outerColumnEntries: number
  // Count of the statement's own qualified column references (table.col). Peggy rewrites these
  // by table alias, so a VALUES list with one of them declines. Unqualified references are kept.
  outerQualifiedEntries: number
  // True while a subquery's columnList entries are merged into this one.
  mergingSubquery: boolean
  // Alias names the subquery operands registered (name or alias to real table). Peggy's
  // tableAlias map is global: a name registered inside a `( SELECT ... )` operand rewrites the
  // qualifier of every entry the statement reads later. A name that would map to two different
  // tables declines at the merge (see parseSubqueryOperand in select.ts).
  subqueryAliases: Map<string, string>
  // Names registered before the current statement's own refs: the CTE bodies of a WITH clause and
  // the operands merged by earlier branches of a UNION chain. These registrations always come
  // first, so the statement's own names simply win over them (Peggy's later tableAlias assignment
  // overwrites; entries already rewritten by an earlier refresh keep their new text).
  bodyAliases: Map<string, string>

  constructor(stream: TokenStream) {
    this.stream = stream
    this.index = 0
    this.columnList = []
    this.decline = null
    this.allowValuesCall = false
    this.tableAliases = []
    this.collectMeta = true
    this.dmlSubqueryTables = []
    this.dmlSawSubquery = false
    this.outerColumnEntries = 0
    this.outerQualifiedEntries = 0
    this.mergingSubquery = false
    this.subqueryAliases = new Map()
    this.bodyAliases = new Map()
  }

  abstract parseExpr(): ExprResult

  // Parses a `( SELECT ... )` operand, such as the right side of IN. Only the select parser
  // handles it. Every other statement declines.
  parseSubquery(): ExprResult {
    return this.fail('subquery', this.current())
  }

  // Parses an additive_expr, the first argument of POSITION. Only the select parser handles it.
  // Every other statement declines POSITION.
  parseAdditiveExpr(): ExprResult {
    return this.fail('position', this.current())
  }

  tokenAt(index: number): Token | undefined {
    return this.stream.at(index)
  }

  current(): Token | undefined {
    return this.tokenAt(this.index)
  }

  peekAt(offset: number): Token | undefined {
    return this.tokenAt(this.index + offset)
  }

  // Records the first decline. Later declines keep the first reason. When no token is available
  // because the scanner stopped on bad input, the scan failure is the real reason, so it is recorded
  // instead of `unexpected-end`.
  fail(reason: string, token: Token | undefined | null): NoMatch {
    if (!this.decline) {
      if (!token && this.stream.failed) {
        this.decline = this.stream.failed
        return NO_MATCH
      }
      this.decline = {
        reason,
        pos   : token ? token.pos : null,
        token : token ? token.text : null,
      }
    }
    return NO_MATCH
  }

  atEnd(): boolean {
    return this.tokenAt(this.index) === undefined
  }

  // columnList behaves as a set: a repeated entry is kept once, at its first position.
  addColumnEntry(entry: string): void {
    if (!this.collectMeta) return
    if (!this.mergingSubquery) this.outerColumnEntries += 1
    if (!this.columnList.includes(entry)) this.columnList.push(entry)
  }
}
