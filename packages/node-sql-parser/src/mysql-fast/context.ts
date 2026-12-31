import type { ColumnListEntry, ExprResult, NoMatch } from './ast'
import { NO_MATCH } from './ast'
import type { DeclineInfo, Token } from './scanner'
import type { TokenStream } from './tokens'

// Column lists with at least this many entries get the O(1) membership mirror in addColumnEntry
// (see the field doc). Below it, the linear `includes` scan is as fast as Set bookkeeping.
const WIDE_COLUMN_LIST = 12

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
  private _subqueryAliases: Map<string, string> | null = null
  // Materialized on first use: a statement with no subquery operand never reads or writes it.
  get subqueryAliases(): Map<string, string> {
    return this._subqueryAliases ?? (this._subqueryAliases = new Map())
  }
  // Names registered before the current statement's own refs: the CTE bodies of a WITH clause and
  // the operands merged by earlier branches of a UNION chain. These registrations always come
  // first, so the statement's own names simply win over them (Peggy's later tableAlias assignment
  // overwrites; entries already rewritten by an earlier refresh keep their new text).
  private _bodyAliases: Map<string, string> | null = null
  // Materialized on first use: only a WITH clause or a set-operation chain seeds it.
  get bodyAliases(): Map<string, string> {
    return this._bodyAliases ?? (this._bodyAliases = new Map())
  }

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
    return this.stream.at(this.index)
  }

  peekAt(offset: number): Token | undefined {
    return this.stream.at(this.index + offset)
  }

  // v2 code reads (design token-stream-v1.md §Stream/parser API). Ported lookahead sites compare
  // these against the codes.ts constants instead of materialized tokens: C_EOF past the end,
  // C_FAIL past a scan failure, a dedicated code or C_WORD otherwise. `code()` is the code at the
  // current index, `peekCode(n)` at the current index plus n.
  codeAt(index: number): number {
    return this.stream.codeAt(index)
  }

  code(): number {
    return this.stream.codeAt(this.index)
  }

  peekCode(offset: number): number {
    return this.stream.codeAt(this.index + offset)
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

  // fail() for ported grammar sites: the decline info of the token ordinal at `index`, extracted
  // exactly like the old fail(token) did — tokenAt materializes only while this is the first
  // decline, and an EOF/failed ordinal behaves like the old `undefined` token (scan failure wins,
  // else null pos/text). Replaces `p.fail(reason, p.current())` / `p.fail(reason, p.peekAt(n))`
  // without materializing the token on the (hot) non-declining path.
  failAt(reason: string, index: number): NoMatch {
    if (!this.decline) {
      const token = this.stream.at(index)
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

  // First-seen membership mirror of columnList, created once a list grows past the linear-scan
  // range so wide projections and CREATE column lists deduplicate in O(1) instead of O(n²).
  // columnList must only be mutated through addColumnEntry, replaceColumnList or
  // truncateColumnList, which keep this mirror consistent.
  columnSet: Set<string> | null = null

  // Replaces the whole columnList (the update/delete alias rewrites and the subquery-merge
  // resets). Mirrors the list into the membership set above.
  replaceColumnList(entries: string[]): void {
    const list = this.columnList
    list.length = 0
    if (entries.length > 0) list.push(...entries)
    this.columnSet = list.length >= WIDE_COLUMN_LIST ? new Set(list) : null
  }

  // Drops columnList entries from `size` on (a speculative-attempt rollback). The list holds no
  // duplicates, so every removed entry leaves the mirror too: discard it and let the next wide
  // append rebuild.
  truncateColumnList(size: number): void {
    this.columnList.length = size
    if (this.columnSet !== null) this.columnSet = null
  }

  // columnList behaves as a set: a repeated entry is kept once, at its first position.
  addColumnEntry(entry: string): void {
    if (!this.collectMeta) return
    if (!this.mergingSubquery) this.outerColumnEntries += 1
    const mirror = this.columnSet
    if (mirror === null) {
      if (this.columnList.includes(entry)) return
      this.columnList.push(entry)
      if (this.columnList.length >= WIDE_COLUMN_LIST) this.columnSet = new Set(this.columnList)
      return
    }
    if (mirror.has(entry)) return
    mirror.add(entry)
    this.columnList.push(entry)
  }
}
