// Type definitions for node-sql-parser 1.0
// Project: https://github.com/taozhi8833998/node-sql-parser#readme
// Definitions by: taozhi8833998 <https://github.com/taozhi8833998>
// Definitions: https://github.com/DefinitelyTyped/DefinitelyTyped
// TypeScript Version: 2.4

export interface With {
  name: { type: 'default'; value: string };
  /** A `WITH c AS (VALUES ROW(1))` body stores the bare value_clause node instead of `{ ast }`. */
  stmt: NestedQueryAst | Values;
  columns: ColumnRef[] | null;
  /** Set only on the first entry of a WITH RECURSIVE clause. Absent otherwise. */
  recursive?: true;
}
/** Position within the parsed source. */
export interface Location {
  /** Line in the parsed source (1-based). */
  readonly line: number;
  /** Column in the parsed source (1-based). */
  readonly column: number;
  /** Offset in the parsed source (0-based). */
  readonly offset: number;
}

/** Start and end positions of a parsed node. */
export interface LocationRange {
  /** Source passed to the parser, such as a file name. Omitted when no grammarSource is given. */
  readonly source?: string | { readonly toString: () => string };
  /** Position at the beginning of the node. */
  readonly start: Location;
  /** Position after the end of the node. */
  readonly end: Location;
}

export interface ParseOptions {
  includeLocations?: boolean;
}
export interface Option {
  database?: string;
  type?: string;
  trimQuery?: boolean;
  parseOptions?: ParseOptions;
}
export interface TableColumnAst {
  tableList: string[];
  columnList: string[];
  ast: AST[] | AST;
  parentheses?: boolean;
  escape?: LikeEscape;
  collate?: CollateExpr | null;
  loc?: LocationRange;
}
/**
 * A nested query wrapper, such as a subquery, derived table, CTE body, EXISTS operand or
 * INSERT ... SELECT source. It has no tableList or columnList. The outer statement result
 * carries the lists for the whole statement.
 */
export interface NestedQueryAst {
  ast: Select;
  _parentheses?: boolean;
  parentheses?: boolean;
  escape?: LikeEscape;
  collate?: CollateExpr | null;
  loc?: LocationRange;
}
/** One `USE | IGNORE | FORCE INDEX | KEY` hint after a table reference. */
export interface IndexHint {
  action: "USE" | "IGNORE" | "FORCE";
  type: "INDEX" | "KEY";
  /** Scope from `FOR JOIN`, `FOR ORDER BY` or `FOR GROUP BY`. `null` when no FOR clause is present. */
  for: "JOIN" | "ORDER BY" | "GROUP BY" | null;
  /** Index names in source order. Empty for `USE INDEX ()`. */
  indexes: string[];
}
export interface BaseFrom {
  db: string | null;
  table: string;
  as: string | null;
  schema?: string;
  addition?: boolean;
  /** Never present on a plain table. A joined table is a `Join`, which has a `join` keyword, so this keeps a malformed join from matching BaseFrom. */
  join?: never;
  /** Never present on a plain table. A `Dual` has `type: "dual"`, so this keeps the two apart when narrowing a `From` by `type`. */
  type?: never;
  /** `true` when the table name is wrapped in parentheses, such as `FROM (a)`. Absent otherwise. */
  parentheses?: true;
  /** Index hints after the table reference. Absent when there are none. */
  index_hints?: IndexHint[];
  /** Partition names from `PARTITION (p0, p1)`, in source order. Absent when there is no partition clause. */
  partition?: string[];
  loc?: LocationRange;
}
export interface Join extends Omit<BaseFrom, "join"> {
  join: "INNER JOIN" | "LEFT JOIN" | "RIGHT JOIN" | "CROSS JOIN" | "STRAIGHT_JOIN" | "NATURAL JOIN" | "NATURAL LEFT JOIN" | "NATURAL RIGHT JOIN";
  /** `USING (col, ...)` column names. Each item keeps the quote style of the source. */
  using?: { type: "default" | "backticks_quote_string" | "single_quote_string" | "double_quote_string"; value: string }[];
  /** `ON` condition. Same shapes as a WHERE clause (see `PredicateExpr`). `ON TRUE` gives a bool literal, `ON EXISTS (...)` gives a Function, `ON 1` gives a number literal, and `ON x` gives a column reference. */
  on?: PredicateExpr | null;
}
export interface Values {
  type: "values";
  /**
   * Row lists are ExprList[]. The unparenthesized `FROM VALUES ROW(1)` table source nests the
   * whole `value_clause` node here instead (the table_base action wraps it with `prefix: 'row'`).
   */
  values: ExprList[] | Values;
  prefix?: string;
  /** Set when the VALUES form is wrapped in parentheses, as in `FROM (VALUES ROW(1)) AS v`. */
  parentheses?: true;
}

export interface TableExpr {
  expr: (NestedQueryAst & { parentheses: boolean }) | Values | JsonTable;
  as: string | null;
  /** `LATERAL` keyword before a derived table, kept in the case the source used (`LATERAL`, `lateral`, `Lateral`). Absent otherwise. */
  prefix?: string;
  /** Derived table column list, `AS d(x, y)`. Only set when an alias is present. */
  column_aliases?: string[];
  /** Join keyword when the derived table is joined, such as `JOIN LATERAL (...) l ON ...`. Absent for a plain `FROM (...) AS d`. */
  join?: Join["join"];
  /** `ON` condition of a joined derived table. */
  on?: Join["on"];
  /** `USING (col, ...)` on a joined derived table. */
  using?: Join["using"];
}
/**
 * A parenthesized group of joins, such as `(b JOIN c ON ...)`, that appears
 * in a `from` array. `expr` holds the tables inside the group, in source order.
 * The outer join keyword and its ON or USING clause belong to the group itself.
 */
export interface JoinGroup {
  /** Tables inside the parentheses. Nested groups appear as JoinGroup items. */
  expr: From[];
  parentheses: { length: number };
  /** Always empty for a group parsed from a `from` array. */
  joins: From[];
  /** Join keyword on the group. Absent when the group is the first item in `from`. */
  join?: Join["join"];
  on?: Join["on"];
  using?: Join["using"];
}
/**
 * The leftmost parenthesized group, `(a JOIN b ON ...) JOIN c ON ...`. The
 * parser stores this as a bare object in `Select.from`, not as an array.
 * Tables joined after the group go in `joins`, in source order.
 */
export interface LeftmostJoinGroup {
  expr: From[];
  parentheses: { length: number };
  /** Joins after the group. A parenthesized right-side group is a JoinGroup, and a plain table after a comma is a BaseFrom. */
  joins: From[];
}
/**
 * An ODBC outer join escape, `{ OJ a LEFT JOIN b ON ... }`. `expr` holds the
 * tables inside the braces, in source order. Nested escapes appear as
 * OdbcOuterJoinGroup items. The outer join keyword and its ON or USING clause
 * belong to the escape itself, as they do for JoinGroup.
 */
export interface OdbcOuterJoinGroup {
  expr: From[];
  /** Always `true`. Marks the group as an ODBC escape, not a parenthesized group. */
  odbc_outer_join: true;
  /** Join keyword on the escape. Absent when the escape is the first item in `from`. */
  join?: Join["join"];
  on?: Join["on"];
  using?: Join["using"];
}
export interface Dual {
  type: "dual";
  loc?: LocationRange;
}
export type From = BaseFrom | Join | TableExpr | Dual | JoinGroup | OdbcOuterJoinGroup;
/** One LIMIT or OFFSET operand: a numeric literal, or the `?` placeholder of a prepared statement. */
export type LimitValue =
  | { type: "number"; value: number; loc?: LocationRange }
  /** A LIMIT or OFFSET value whose number is not a safe JavaScript integer. `value` is the source digits as written, leading zeros included, so no precision is lost. The grammar accepts at most 18446744073709551615. */
  | { type: "bigint"; value: string; loc?: LocationRange }
  | { type: "origin"; value: "?"; loc?: LocationRange };
export interface Limit {
  /** `","` for `LIMIT offset, count`, `"offset"` for `LIMIT count OFFSET offset`, and `""` for a bare `LIMIT count`. */
  seperator: "" | "," | "offset";
  value: LimitValue[];
  loc?: LocationRange;
}
export interface OrderBy {
  type: "ASC" | "DESC" | null;
  expr: ExpressionValue;
  loc?: LocationRange;
}

/** `ESCAPE 'c'` or `ESCAPE NULL`, attached to the pattern node of a `LIKE` expression. */
export type LikeEscape = {
  type: "ESCAPE";
  value: StringValue | { type: "null"; value: null };
};

/** Fields shared by every literal and keyword value node. */
interface ValueExprCommon {
  suffix?: { collate?: CollateExpr } | string;
  escape?: LikeEscape;
}

/** Value nodes whose payload is always a string. */
export interface StringValueExpr extends ValueExprCommon {
  type:
    | "single_quote_string"
    | "double_quote_string"
    | "bigint"
    | "hex_string"
    | "full_hex_string"
    | "bit_string"
    | "natural_string"
    | "date"
    | "time"
    | "timestamp"
    | "star"
    | "origin"
    | "default";
  value: string;
}

/**
 * Numeric literal. The parser emits a JS number for most literals, and a string for
 * literals whose spelling must be kept (`0.50`, `0.5E1`).
 */
export interface NumberValueExpr extends ValueExprCommon {
  type: "number";
  value: number | string;
}

export interface BoolValueExpr extends ValueExprCommon {
  type: "bool";
  value: boolean;
}

export interface NullValueExpr extends ValueExprCommon {
  type: "null";
  value: null;
}

export type ValueExpr = StringValueExpr | NumberValueExpr | BoolValueExpr | NullValueExpr;

export type StringValue = {
  type: "single_quote_string" | "double_quote_string";
  value: string;
};

export type OriginValue = {
  type: "origin";
  value: string;
};

export type DefaultValue = {
  type: "default";
  value: string;
};

/** A backtick-quoted identifier, e.g. `` `a` ``. The value is the text between the backticks, with doubled backticks still doubled. */
export type QuotedName = {
  type: "backticks_quote_string";
  value: string;
};

/** One identifier part of a schema or database name. Unquoted names are `default`; backtick names are `backticks_quote_string`. */
export type NamePart = DefaultValue | QuotedName;

export type NumberValue = {
  type: "number";
  value: number;
};

/** The amount in `INTERVAL expr unit`: a literal, a column, a function call, NULL, or an arithmetic expression. */
export type IntervalExprValue = ExpressionValue;

export type SeparatorValue = {
  type: "single_quote_string" | "double_quote_string";
  value: string;
};

export type SortDirection = 'ASC' | 'DESC' | 'asc' | 'desc';

export interface ColumnRefItem {
  type: "column_ref";
  escape?: LikeEscape;
  /** Set for a schema-qualified reference such as `db.t.*` or `db.t.col`. */
  /** A quoted qualifier such as `` `a` `` in `` `a`.b `` is a `QuotedName` object. An unquoted one is a string. */
  db?: string | QuotedName | null;
  /** A quoted qualifier is a `QuotedName` object. An unquoted one is a string. */
  table?: string | QuotedName | null;
  column: string;
  options?: ExprList;
  loc?: LocationRange;
  collate?: CollateExpr | null;
  order_by?: SortDirection | null;
  /** Index key prefix length as written, e.g. `"(10)"` in `INDEX (col(10))`. */
  suffix?: string;
  /** Set only when `column` is `*` from a backtick-quoted name, such as `` `*` `` or `` t.`*` ``. An unquoted wildcard has no flag. */
  quoted_star?: true;
}
export type ColumnRef = ColumnRefItem;

/**
 * One part of an index, primary key or unique key column list.
 * A column part is a `ColumnRefItem`, optionally with a `suffix` prefix length.
 * A functional part is the expression itself, with `parentheses: true` because MySQL
 * requires its own parentheses (`INDEX ((a + b))`; a bare `INDEX (a + b)` is rejected).
 */
export type IndexKeyPart = ColumnRefItem | (ExpressionValue & { order_by?: SortDirection | null });
export interface SetList {
  column: string;
  value: ExpressionValue | ExtractFunc;
  table: string | null;
  /** The database part of a `db.tbl.col` SET target. Present only for that form. */
  db?: string | null;
  loc?: LocationRange;
}
export interface InsertReplaceValue {
  type: "expr_list";
  value: ExpressionValue[];
  prefix: string | null;
  loc?: LocationRange;
}

export interface Star {
  type: "star";
  value: "*" | "";
  loc?: LocationRange;
}
export interface Case {
  type: "case";
  escape?: LikeEscape;
  expr: ExpressionValue | null;
  args: Array<
    | {
        cond: ExpressionValue | ExprList;
        result: ExpressionValue;
        type: "when";
      }
    | {
        result: ExpressionValue;
        type: "else";
      }
  >;
  collate?: CollateExpr | null;
}
/** One CAST(... AS type) target. Only the forms MySQL 8.4 accepts are emitted. */
export type CastTarget =
  | {
      /**
       * A CHAR with a charset clause. When a length is given, the grammar joins it into the text,
       * so `CHAR(10) CHARACTER SET x` yields "CHAR(10)". The text is not a closed union because the
       * length is a number. Specs assert the exact value.
       */
      dataType: "CHAR" | string;
      length?: undefined;
      scale?: undefined;
      parentheses?: undefined;
      suffix: CastCharsetSuffix[];
      /** Set when the target ends with ARRAY (a multi-valued index cast). Absent otherwise. */
      array_suffix?: true;
    }
  | {
      dataType: "BINARY" | "NCHAR" | "DATETIME" | "TIME" | "DECIMAL" | "FLOAT" | "DEC" | "FLOAT4" | "FLOAT8" | "REAL" | "DOUBLE" | "CHAR" | "DATE" | "YEAR" | "JSON" | "SIGNED" | "UNSIGNED" | "POINT" | "LINESTRING" | "POLYGON" | "MULTIPOINT" | "MULTILINESTRING" | "MULTIPOLYGON" | "GEOMETRYCOLLECTION";
      length?: number;
      scale?: number | null;
      parentheses?: true;
      suffix?: CastCharsetSuffix[] | null;
      /** Set when the target ends with ARRAY (a multi-valued index cast). Absent otherwise. */
      array_suffix?: true;
    };

/** Charset clause on a CAST target: an origin keyword, then the charset name or ASCII/UNICODE/BINARY. */
export type CastCharsetSuffix =
  | { type: "origin"; value: "CHARACTER SET" | "CHARSET" | "ASCII" | "UNICODE" | "BINARY" }
  | DefaultValue
  | StringValue;

export interface Cast {
  type: "cast";
  escape?: LikeEscape;
  keyword: "cast";
  expr: ExpressionValue;
  symbol: "as";
  target: CastTarget[];
  collate?: CollateExpr | null;
}
export interface AggrFunc {
  type: "aggr_func";
  escape?: LikeEscape;
  name: string;
  args: {
    expr: ExpressionValue | Star | ExprList | ExtractFunc;
    distinct?: "DISTINCT" | null;
    orderby?: OrderBy[] | null;
    parentheses?: boolean;
    separator?: { keyword: string; value: SeparatorValue } | string | null;
  };
  loc?: LocationRange;
  over: { type: 'window'; as_window_specification: AsWindowSpec } | null;
}

export type FunctionNameValue = {
  type: "origin" | "default" | "backticks_quote_string";
  value: string;
};

export type FunctionName = {
  schema?: { value: string; type: string };
  name: FunctionNameValue[];
};
export interface Function {
  type: "function";
  escape?: LikeEscape;
  name: FunctionName;
  args?: ExprList | DateIntervalArgs | null;
  over?: { type: 'window'; as_window_specification: AsWindowSpec } | null;
  collate?: CollateExpr | null;
  /** POSITION: the keyword between the two arguments, `' IN '`. SUBSTRING FROM/FOR: `[FROM, FOR]` origin nodes. */
  separator?: string | OriginValue[];
  /** JSON_VALUE only: the RETURNING type. */
  returning?: ConvertDataType | null;
  /** JSON_VALUE only: the ON EMPTY behavior. */
  on_empty?: JsonOnClause | null;
  /** JSON_VALUE only: the ON ERROR behavior. */
  on_error?: JsonOnClause | null;
  loc?: LocationRange;
}

/** ON EMPTY or ON ERROR behavior of JSON_VALUE and JSON_TABLE columns. */
export type JsonOnClause = {
  type: "on empty" | "on error";
  behavior: "ERROR" | "NULL" | "DEFAULT";
  /** Literal or negated number after DEFAULT. Null for ERROR and NULL. */
  value: ExpressionValue | null;
};

/** JSON_TABLE(json, path COLUMNS (...)) in a FROM clause. */
export interface JsonTable {
  type: "json_table";
  json: ExpressionValue;
  path: StringValue;
  columns: JsonTableColumn[];
  parentheses?: undefined;
}

export type JsonTableColumn =
  | { type: "ordinality"; name: string }
  | { type: "nested"; path: StringValue; columns: JsonTableColumn[] }
  | {
      type: "column";
      name: string;
      datatype: DataType;
      /** True for `name type EXISTS PATH path`. */
      exists: boolean;
      path: StringValue;
      on_empty: JsonOnClause | null;
      on_error: JsonOnClause | null;
    };
export interface FulltextSearch {
  type: "fulltext_search";
  match: "match";
  columns: ColumnRef[];
  against: "against";
  expr: ExpressionValue;
  mode: { type: "origin"; value: string } | null;
  as?: string | null;
}
export interface Column {
  expr: ExpressionValue | ExtractFunc | Star | FulltextSearch | Assign;
  as: string | null;
  type?: string;
  loc?: LocationRange;
}

export interface Interval {
  type: "interval";
  unit: string;
  expr: IntervalExprValue;
  collate?: CollateExpr | null;
  suffix?: OriginValue;
}

/**
 * prefix is "@" for a user variable, "@@" for a system variable, or null for a bare SET name. MySQL has no $ variables.
 * name is the source text. A digit-leading name such as `@01` or `@1.5` keeps its spelling as a string.
 * quoted is the delimiter of a quoted user variable (`@`x``, `@'x'`, `@"x"`), or null when unquoted.
 */
export type Var = { type: "var"; name: string; members: string[]; prefix: "@" | "@@" | null; quoted?: "`" | "'" | "\"" | null; loc?: LocationRange; escape?: LikeEscape };

export type Assign = {
  type: "assign";
  left: Var;
  symbol: ":=";
  right: ExpressionValue;
  /** True when the assignment is written inside parentheses, as in `(@x := ?)`. */
  parentheses?: true;
  loc?: LocationRange;
};

export type Binary = {
  type: "binary_expr";
  escape?: LikeEscape;
  operator: string;
  op?: undefined;
  /** A bare Interval is produced only as an operand of binary + or -. */
  left: ExpressionValue | ExprList | ExtractFunc | Interval;
  right: ExpressionValue | ExprList | ExtractFunc | Interval;
  loc?: LocationRange;
  parentheses?: boolean;
};

export type Unary = {
  type: "unary_expr";
  escape?: LikeEscape;
  operator: string;
  /** A bare Interval is produced only under a unary operator that leads a `+` chain (`-INTERVAL 1 DAY + NOW()`). */
  expr: ExpressionValue | Interval;
  loc?: LocationRange;
  parentheses?: boolean;
};

export type Expr = Binary | Unary;

export interface ExtractFunc {
  type: "extract";
  args: {
    field: string;
    source: ExpressionValue;
  };
  loc?: LocationRange;
}

/** A `?` placeholder in a prepared statement. The parser emits it as an origin node. */
export type ParamMarker = { type: "origin"; value: "?"; loc?: LocationRange };

export type ExpressionValue =
  | ColumnRef
  | Var
  | Function
  | Case
  | AggrFunc
  | ValueExpr
  | Binary
  | Unary
  | Cast
  | NestedQueryAst
  | ExtractFunc
  | Assign
  | FulltextSearch
  | ParamMarker;

/** Expression used as a WHERE, ON, or join condition. The parser emits the same shapes in all three positions. */
export type PredicateExpr = ExpressionValue;

export type ExprList = {
  type: "expr_list";
  value: (ExpressionValue | ConvertDataType | ExprList | Interval | ExtractFunc | Values)[] | null;
  loc?: LocationRange;
  parentheses?: boolean;
  separator?: string;
};

/** Arguments of DATE_ADD, DATE_SUB, ADDDATE and SUBDATE when the second argument is INTERVAL expr unit. */
export type DateIntervalArgs = {
  type: "expr_list";
  value: [ExpressionValue, Interval];
  loc?: LocationRange;
};

export type PartitionBy = Column[];

export type WindowSpec = {
  name: string | null;
  partitionby: PartitionBy | null;
  orderby: OrderBy[] | null;
  window_frame_clause: WindowFrameClause | null;
};

export type WindowFrameBound = OriginValue | { type: "number"; value: string } | Interval;

/** ROWS/RANGE BETWEEN start AND end. The bounds may be Interval nodes. */
export type WindowFrameBetween = {
  type: "binary_expr";
  operator: "BETWEEN";
  left: OriginValue;
  right: { type: "expr_list"; value: WindowFrameBound[]; loc?: LocationRange };
  loc?: LocationRange;
};

export type WindowFrameClause = WindowFrameBetween | Binary | { type: "rows" | "range"; expr: WindowFrameBound };

export type AsWindowSpec = string | { window_specification: WindowSpec; parentheses: boolean };

export type NamedWindowExpr = {
  name: string;
  as_window_specification: AsWindowSpec;
};

export type WindowExpr = {
  keyword: 'window';
  type: 'window',
  expr: NamedWindowExpr[];
};

/** A table in a hint argument, with the query block it is scoped to when written as `t@qb`. */
export interface OptimizerHintTable {
  table: string;
  /** Query block name from a `t@qb` suffix. Absent when not written. */
  queryBlock?: string;
}

/**
 * A value in SET_VAR. Numbers that fit in a safe JavaScript integer are `number`. Larger integers
 * stay exact in `large_number`. A decimal literal such as `0.5` is `decimal`. Quoted text is
 * `string`, and a bare or backtick-quoted word is `identifier`.
 */
export type OptimizerHintValue =
  | { type: "number"; value: number; scale?: "K" | "M" | "G" }
  | { type: "large_number"; value: string; scale?: "K" | "M" | "G" }
  | { type: "decimal"; value: string }
  | { type: "string"; value: string }
  | { type: "identifier"; value: string };

/**
 * One optimizer hint, keyed on the uppercase `name`. Narrowing on `name` gives the fields for that
 * hint. Hints in a `/*+ ... *\/` comment keep their source order. A name without a structured
 * reader is an `OptimizerGenericHint` instead.
 */
export type OptimizerHint =
  /** JOIN_PREFIX, JOIN_ORDER, JOIN_SUFFIX and the table-level hints (BKA, MERGE, etc.). */
  | {
      name: "JOIN_PREFIX" | "JOIN_ORDER" | "JOIN_SUFFIX" | "BKA" | "NO_BKA" | "BNL" | "NO_BNL" | "HASH_JOIN" | "NO_HASH_JOIN" | "MERGE" | "NO_MERGE" | "DERIVED_CONDITION_PUSHDOWN" | "NO_DERIVED_CONDITION_PUSHDOWN";
      queryBlock?: string;
      tables: OptimizerHintTable[];
    }
  /** Index hints: one table and its ordered index names. The list may be empty. */
  | {
      name: "INDEX" | "NO_INDEX" | "INDEX_MERGE" | "NO_INDEX_MERGE" | "MRR" | "NO_MRR" | "SKIP_SCAN" | "NO_SKIP_SCAN" | "JOIN_INDEX" | "NO_JOIN_INDEX" | "GROUP_INDEX" | "NO_GROUP_INDEX" | "ORDER_INDEX" | "NO_ORDER_INDEX" | "NO_ICP" | "NO_RANGE_OPTIMIZATION";
      queryBlock?: string;
      table: OptimizerHintTable;
      indexes: string[];
    }
  /** JOIN_FIXED_ORDER. The parentheses may be empty. */
  | { name: "JOIN_FIXED_ORDER"; queryBlock?: string }
  /** SEMIJOIN or NO_SEMIJOIN. The list may be empty and each strategy is one keyword. */
  | {
      name: "SEMIJOIN" | "NO_SEMIJOIN";
      queryBlock?: string;
      strategies: ("FIRSTMATCH" | "LOOSESCAN" | "MATERIALIZATION" | "DUPSWEEDOUT")[];
    }
  /** SUBQUERY with one strategy keyword. */
  | { name: "SUBQUERY"; queryBlock?: string; strategy: "INTOEXISTS" | "MATERIALIZATION" }
  /** QB_NAME. The query block name is required. */
  | { name: "QB_NAME"; queryBlock: string }
  /** RESOURCE_GROUP. The group name is required. */
  | { name: "RESOURCE_GROUP"; group: string }
  /** MAX_EXECUTION_TIME in milliseconds. An integer no larger than 4294967295. */
  | { name: "MAX_EXECUTION_TIME"; value: number }
  /** SET_VAR. `variable` is the system variable name and `value` is its typed value. */
  | { name: "SET_VAR"; variable: string; value: OptimizerHintValue };

/**
 * A hint whose name has no structured reader, uppercased. `raw` is the text between the outer
 * parentheses, or null when there are none.
 */
export interface OptimizerGenericHint {
  name: string;
  raw: string | null;
}

export interface Select {
  with: With[] | null;
  type: "select";
  /** Uppercased query options and select modifiers between SELECT and the columns, in source order. */
  options: ("SQL_CALC_FOUND_ROWS" | "SQL_NO_CACHE" | "SQL_SMALL_RESULT" | "SQL_BIG_RESULT" | "SQL_BUFFER_RESULT" | "HIGH_PRIORITY" | "STRAIGHT_JOIN")[] | null;
  /** Set quantifier as written in uppercase. `ALL` and `DISTINCTROW` are emitted as their own values. */
  distinct: "DISTINCT" | "DISTINCTROW" | "ALL" | null;
  /** Structured hints from the `/*+ ... *\/` comment right after this SELECT. Each entry has structured fields or generic `raw` arguments. Absent when there is none. */
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  columns: Column[];
  into: {
    /** `INTO @var` writes "var"; OUTFILE/DUMPFILE writes the keyword as typed; bare `INTO x` has null. */
    keyword?: string | null;
    type?: string;
    /** OUTFILE/DUMPFILE with a bare/quoted ident path is the ident's text string (`INTO OUTFILE f`). */
    expr?: Var[] | StringValue | string;
    position: 'column' | 'from' | 'end' | null;
  };
  from: From[] | TableExpr | LeftmostJoinGroup | null;
  where: PredicateExpr | FulltextSearch | null;
  groupby: { columns: ExpressionValue[] | null, modifiers: (OriginValue | null)[] } | null;
  having: ExpressionValue | null;
  orderby: OrderBy[] | null;
  limit: Limit | null;
  window: WindowExpr | null;
  _orderby?: OrderBy[] | null;
  _limit?: Limit | null;
  /** Locking clause that follows a set operation or a parenthesized query expression. */
  _locking_read?: string | null;
  parentheses_symbol?: boolean;
  _parentheses?: boolean;
  loc?: LocationRange;
  _next?: Select;
  set_op?: string;
  collate: CollateExpr | null;
  locking_read: string | null;
}
export interface Insert_Replace {
  type: "replace" | "insert";
  /** Hints from the `/*+ ... *\/` comment right after INSERT or REPLACE. Absent when there is none. */
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  table: From[] | From;
  columns: string[] | null;
  values?: {
    type: 'values',
    values: InsertReplaceValue[]
  } | Select;
  set?: SetList[];
  partition: string[] | null;
  /**
   * Modifiers between the verb and the table, in the order priority, IGNORE, INTO, joined by a space.
   * At most one priority keyword. The union covers all INSERT forms; REPLACE only emits the
   * subset without `ignore` and `high_priority`.
   */
  prefix:
    | ""
    | "ignore" | "into" | "ignore into"
    | "low_priority" | "low_priority ignore" | "low_priority into" | "low_priority ignore into"
    | "delayed" | "delayed ignore" | "delayed into" | "delayed ignore into"
    | "high_priority" | "high_priority ignore" | "high_priority into" | "high_priority ignore into";
  /** Always null for REPLACE. */
  on_duplicate_update: {
    keyword: "on duplicate key update",
    /** `AS alias [(col, ...)]` row alias before ON DUPLICATE KEY UPDATE. `columns` is null when no column list is given. */
    row_alias: { name: string; columns: string[] | null } | null;
    set: SetList[];
  } | null;
  loc?: LocationRange;
}
export interface Update {
  with: With[] | null;
  type: "update";
  /** Lowercased modifiers: `["low_priority"]` for `UPDATE LOW_PRIORITY`, otherwise empty. */
  priority?: "low_priority"[];
  /** Set when the statement is `UPDATE IGNORE`. */
  ignore?: "ignore" | null;
  /** Hints from the `/*+ ... *\/` comment right after UPDATE. Absent when there is none. */
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  table: From[] | LeftmostJoinGroup | null;
  set: SetList[];
  where: PredicateExpr | FulltextSearch | null;
  orderby: OrderBy[] | null;
  limit: Limit | null;
  loc?: LocationRange;
}
/**
 * A table reference in a DELETE `from` or `using` list. `dual` is left out because the parser
 * rejects `DELETE ... FROM dual` (MySQL 8.4 also rejects it).
 */
export type DeleteTableRef = BaseFrom | Join | TableExpr | JoinGroup | OdbcOuterJoinGroup;

/**
 * Non-empty DELETE lists. Each is written as `T[] & { 0: T }` rather than a rest tuple, because
 * the installed ts-auto-guard checks each position of `[T, ...T[]]` separately (it would reject a
 * one-element list) and cannot generate a guard for a generic alias.
 */
export type DeleteTableRefList = DeleteTableRef[] & { 0: DeleteTableRef };
export type DeleteTargetNameList = DeleteTargetName[] & { 0: DeleteTargetName };
/**
 * Exactly one entry, for DeleteSingleTable. Written with `length: 1` rather than a one-element
 * tuple, because the generated guard for `[T]` checks index 0 but not the length.
 */
export type DeleteImplicitTargetList = DeleteImplicitTarget[] & { 0: DeleteImplicitTarget; length: 1 };
/**
 * The one table of a single-table DELETE without USING that has an alias or a PARTITION clause.
 * A bare name (no alias, no partition) is a DeleteTargetName, so the two never overlap.
 */
export interface DeleteSingleFrom {
  db: string | null;
  table: string;
  /** The alias, or null when only PARTITION is present. */
  as: string | null;
  /** Partition names in source order. Absent when there is no PARTITION clause; then `as` is set. */
  partition?: string[];
  /** Never present. Only the implicit target is marked with `addition: true`. */
  addition?: never;
  /** Never present. A single-table DELETE source is never a join. */
  join?: never;
  /** Never present. MySQL does not take index hints on a single-table DELETE. */
  index_hints?: never;
  /** Never present. A parenthesized single table is not a valid DELETE target. */
  parentheses?: never;
  loc?: LocationRange;
}
/** An aliased source, with an optional PARTITION clause. */
export interface DeleteSingleFromAliased extends DeleteSingleFrom {
  as: string;
}
/** An unaliased source with a PARTITION clause. */
export interface DeleteSingleFromPartitioned extends DeleteSingleFrom {
  as: null;
  partition: string[];
}
/** The one source of a single-table DELETE with an alias or partition. */
export type DeleteSingleFromList =
  | (DeleteSingleFromAliased[] & { 0: DeleteSingleFromAliased; length: 1 })
  | (DeleteSingleFromPartitioned[] & { 0: DeleteSingleFromPartitioned; length: 1 });
/** The one plain table name after USING, as in `DELETE FROM t USING ...`. */
export type DeleteUsingFromList = DeleteTargetName[] & { 0: DeleteTargetName; length: 1 };
/** Exactly one row count for DELETE LIMIT. */
export type DeleteLimitValueList = LimitValue[] & { 0: LimitValue; length: 1 };
/** Two or more targets, for `DELETE FROM a, b USING ...`. One target with USING is a DeleteSingleTable. */
export type DeleteTargetNamePairList = DeleteTargetName[] & { 0: DeleteTargetName; 1: DeleteTargetName };

/** Lowercased DELETE modifiers in source order. MySQL 8.4 DELETE takes only LOW_PRIORITY and QUICK. */
export type DeletePriority = "low_priority" | "quick";

/**
 * A name in a multi-table DELETE target list: `t`, `db.t` or an alias, with an optional `.*`
 * suffix that is not kept. A target is a name, so it never has an alias, partition or join.
 */
export interface DeleteTargetName {
  db: string | null;
  table: string;
  as: null;
  /** Never present. Only the implicit single-table target is marked with `addition: true`. */
  addition?: never;
  /** Never present. A join belongs to `from`, not to a target name. */
  join?: never;
  /** Never present. A partition belongs to the source table, not to a target name. */
  partition?: never;
  /** Never present. Index hints are not allowed on a DELETE target. */
  index_hints?: never;
  /** Never present. A parenthesized target is not a valid DELETE target. */
  parentheses?: never;
  loc?: LocationRange;
}

/** The implicit target of a DELETE without a target list. It copies `from[0]` without partition. */
export interface DeleteImplicitTarget {
  db: string | null;
  table: string;
  as: string | null;
  addition: true;
}

/** DELETE with one plain-named target, no target list before FROM, and no USING clause. */
export interface DeleteSingleTableNoUsing {
  with: With[] | null;
  type: "delete";
  priority?: DeletePriority[];
  /** Always null. The parser reads QUICK as a priority modifier, so it lands in `priority`. */
  quick?: null;
  ignore?: "ignore" | null;
  /** Hints from the `/*+ ... *\/` comment right after DELETE. Absent when there is none. */
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  /** The implicit target, which copies `from[0]` without partition. */
  table: DeleteImplicitTargetList;
  /** The table after FROM, a plain name with no alias or partition. */
  from: DeleteUsingFromList;
  /** Always null. Without USING, the table is the one after FROM. */
  using: null;
  where: PredicateExpr | FulltextSearch | null;
  orderby: OrderBy[] | null;
  limit: DeleteLimit | null;
  loc?: LocationRange;
}

/** DELETE with one target, no USING clause, and an alias or PARTITION on the table after FROM. */
export interface DeleteSingleTableAliased {
  with: With[] | null;
  type: "delete";
  priority?: DeletePriority[];
  quick?: null;
  ignore?: "ignore" | null;
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  /** The implicit target, which copies `from[0]` without partition. */
  table: DeleteImplicitTargetList;
  /** The table after FROM, with an alias, a PARTITION clause, or both. */
  from: DeleteSingleFromList;
  /** Always null. Without USING, the table is the one after FROM. */
  using: null;
  where: PredicateExpr | FulltextSearch | null;
  orderby: OrderBy[] | null;
  limit: DeleteLimit | null;
  loc?: LocationRange;
}

/**
 * DELETE with one target and a USING clause: `DELETE FROM t[.*] USING table_references [WHERE]`.
 * `from[0]` is a plain table name with no alias or partition, and ORDER BY and LIMIT are null.
 */
export interface DeleteSingleTableUsing {
  with: With[] | null;
  type: "delete";
  priority?: DeletePriority[];
  quick?: null;
  ignore?: "ignore" | null;
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  table: DeleteImplicitTargetList;
  from: DeleteUsingFromList;
  /** Tables listed after USING. A parenthesized join after USING is a LeftmostJoinGroup. */
  using: DeleteTableRefList | LeftmostJoinGroup;
  where: PredicateExpr | FulltextSearch | null;
  orderby: null;
  limit: null;
  loc?: LocationRange;
}

/** One target with no target list before FROM. `using` selects the form. */
export type DeleteSingleTable = DeleteSingleTableNoUsing | DeleteSingleTableAliased | DeleteSingleTableUsing;

/**
 * DELETE LIMIT. MySQL allows only a bare row count, so `seperator` is always empty and `value`
 * holds exactly one LimitValue.
 */
export interface DeleteLimit {
  seperator: "";
  value: DeleteLimitValueList;
  loc?: LocationRange;
}

/**
 * DELETE with a target list before FROM: `DELETE a[.*], b[.*] FROM table_references [WHERE]`.
 * `table` lists the deleted names in source order. `from` is the join or table list. MySQL allows
 * no DELETE-level USING, ORDER BY or LIMIT in this form.
 */
export interface DeleteTargets {
  with: With[] | null;
  type: "delete";
  priority?: DeletePriority[];
  quick?: null;
  ignore?: "ignore" | null;
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  table: DeleteTargetNameList;
  /** The table or join list. A parenthesized leftmost group, such as `FROM (a JOIN b ON ...)`, is a LeftmostJoinGroup. */
  from: DeleteTableRefList | LeftmostJoinGroup;
  using: null;
  where: PredicateExpr | FulltextSearch | null;
  orderby: null;
  limit: null;
  loc?: LocationRange;
}

/**
 * Multi-table DELETE with a USING clause and two or more targets:
 * `DELETE FROM a[.*], b[.*] USING table_references [WHERE]`. The names before USING are the
 * targets, so they are in `from`. `table` is null. One target with USING is a DeleteSingleTable.
 */
export interface DeleteFromTargets {
  with: With[] | null;
  type: "delete";
  priority?: DeletePriority[];
  quick?: null;
  ignore?: "ignore" | null;
  optimizer_hints?: (OptimizerHint | OptimizerGenericHint)[];
  table: null;
  from: DeleteTargetNamePairList;
  /** Tables listed after USING. A parenthesized join is a LeftmostJoinGroup. */
  using: DeleteTableRefList | LeftmostJoinGroup;
  where: PredicateExpr | FulltextSearch | null;
  orderby: null;
  limit: null;
  loc?: LocationRange;
}

/**
 * Any DELETE statement. Narrow on `table`: `table === null` is DeleteFromTargets, where the
 * targets are in `from`. Otherwise `table` holds the targets, and `addition: true` on the
 * first one selects DeleteSingleTable.
 */
export type Delete = DeleteSingleTable | DeleteTargets | DeleteFromTargets;

export interface Alter {
  type: "alter";
  keyword: "table";
  table: Array<{ db: string | null; table: string }>;
  expr: AlterExpr[];
  loc?: LocationRange;
}

/** ALTER TABLE t ALTER INDEX i VISIBLE | INVISIBLE */
export interface AlterIndexVisibility {
  type: "alter";
  action: "alter index";
  keyword: "index";
  resource: "index";
  index: string;
  visibility: "VISIBLE" | "INVISIBLE";
}

export type AlterExpr = 
  | AlterAddColumn
  | AlterDropColumn
  | AlterModifyColumn
  | AlterChangeColumn
  | AlterRenameTable
  | AlterRenameColumn
  | AlterRenameIndex
  | AlterColumnVisibility
  | AlterSetColumnDefault
  | AlterDropColumnDefault
  | AlterAddIndex
  | AlterDropIndex
  | AlterDropKey
  | AlterAddConstraint
  | AlterDropConstraint
  | AlterEnforcedConstraint
  | AlterAddPartition
  | AlterAddPartitionCount
  | AlterPartitionBy
  | AlterRemovePartitioning
  | AlterReorganizePartition
  | AlterExchangePartition
  | AlterIndexVisibility
  | AlterDropPartition
  | AlterOperatePartition
  | AlterCoalescePartition
  | AlterAlgorithm
  | AlterLock
  | AlterTableOption
  | AlterTablespace
  | AlterSetColumnDefault
  | AlterDropColumnDefault
  | AlterAddColumnList
  | AlterKeysSwitch
  | AlterOrderBy
  | AlterForce;

/** ALTER [COLUMN] col SET DEFAULT expr. The grammar accepts a bare literal or a parenthesized expression. */
export type AlterSetColumnDefault = {
  type: 'alter';
  resource: 'column';
  action: 'set default';
  keyword: 'column';
  column: ColumnRef;
  default: ExpressionValue;
};

/** Alias for AlterSetColumnDefault so both parents' imports resolve. */
export type AlterSetDefault = AlterSetColumnDefault;

/** ALTER [COLUMN] col DROP DEFAULT */
export type AlterDropColumnDefault = {
  type: 'alter';
  resource: 'column';
  action: 'drop default';
  keyword: 'column';
  column: ColumnRef;
};

/** Alias for AlterDropColumnDefault so both parents' imports resolve. */
export type AlterDropDefault = AlterDropColumnDefault;

/** ALTER TABLE t ADD [COLUMN] (col_def, ...) */
export type AlterAddColumnList = {
  type: 'alter';
  resource: 'column';
  action: 'add';
  keyword?: 'column';
  columns: CreateColumnDefinition[];
};

/** ALTER TABLE t DISABLE KEYS | ENABLE KEYS */
export type AlterKeysSwitch = {
  type: 'alter';
  resource: 'keys';
  action: 'disable' | 'enable';
};

/** ALTER TABLE t ORDER BY col [ASC | DESC], ... */
export type AlterOrderBy = {
  type: 'alter';
  resource: 'order';
  action: 'order by';
  orderby: OrderBy[];
};

/** ALTER TABLE t FORCE */
export type AlterForce = {
  type: 'alter';
  resource: 'force';
  action: 'force';
};

/** ALTER TABLE t DISCARD TABLESPACE | IMPORT TABLESPACE */
export type AlterTablespace = {
  type: 'alter';
  resource: 'tablespace';
  action: 'discard' | 'import';
  keyword: 'tablespace';
};

export type AlterColumnPosition = { keyword: string; expr?: undefined } | { keyword: string; expr: ColumnRef };

export type AlterAddColumn = {
  type: 'alter';
  resource: 'column';
  action: 'add';
  keyword?: 'COLUMN';
  column: ColumnRef;
  definition: DataType;
  suffix: AlterColumnPosition | null;
  /** Set only for `ADD COLUMN ..., WITH|WITHOUT VALIDATION`. */
  validation?: 'WITH VALIDATION' | 'WITHOUT VALIDATION';
} & Partial<ColumnDefinitionOptList>;

export type AlterDropColumn = {
  type: 'alter';
  resource: 'column';
  action: 'drop';
  keyword?: 'COLUMN';
  column: ColumnRef;
};

export type AlterModifyColumn = {
  type: 'alter';
  resource: 'column';
  action: 'modify';
  keyword: 'COLUMN' | null;
  column: ColumnRef;
  definition: DataType;
  suffix: AlterColumnPosition | null;
} & Partial<ColumnDefinitionOptList>;

export type AlterChangeColumn = {
  type: 'alter';
  resource: 'column';
  action: 'change';
  keyword: 'COLUMN' | null;
  old_column: ColumnRef;
  column: ColumnRef;
  definition: DataType;
  suffix: AlterColumnPosition | null;
} & Partial<ColumnDefinitionOptList>;

export type AlterRenameTable = {
  type: 'alter';
  resource: 'table';
  action: 'rename';
  keyword: 'to' | 'as' | null;
  table: string;
  /** Target database when the new name is qualified, e.g. `db.t2`. */
  database?: string;
};

/** ALTER TABLE t RENAME {INDEX | KEY} old TO new */
export type AlterRenameIndex = {
  type: 'alter';
  resource: 'index';
  action: 'rename';
  keyword: 'index' | 'key';
  old_index: string;
  prefix: 'to';
  index: string;
};

/** ALTER TABLE t ALTER COLUMN c SET VISIBLE | INVISIBLE */
export type AlterColumnVisibility = {
  type: 'alter';
  resource: 'column';
  action: 'set visibility';
  keyword: 'column';
  column: ColumnRef;
  visibility: 'VISIBLE' | 'INVISIBLE';
};

export type AlterRenameColumn = {
  type: 'alter';
  resource: 'column';
  action: 'rename';
  keyword: 'column';
  old_column: ColumnRef;
  prefix: 'to';
  column: ColumnRef;
};

export type AlterAddIndex = {
  type: 'alter';
  resource: 'index';
  action: 'add';
  keyword: "index" | "key" | "fulltext" | "spatial" | "fulltext key" | "spatial key" | "fulltext index" | "spatial index";
  index?: string | null;
  definition: IndexKeyPart[];
  index_type?: IndexType | null;
  index_options: (IndexOption | FulltextSpatialIndexOption)[] | null;
};

export type AlterDropIndex = {
  type: 'alter';
  resource: 'index';
  action: 'drop';
  keyword: 'index' | 'key';
  index: string;
};

export type AlterDropKey = {
  type: 'alter';
  resource: 'key';
  action: 'drop';
  keyword: 'primary key' | 'foreign key' | 'key';
  key: string;
};

export type AlterAddConstraint = {
  type: 'alter';
  resource: 'constraint';
  action: 'add';
  create_definitions: CreateConstraintDefinition;
};

export type AlterDropConstraint = {
  type: 'alter';
  resource: 'constraint';
  action: 'drop';
  keyword: 'constraint' | 'check';
  constraint: string;
};

/** MySQL 8.4 ALTER {CHECK | CONSTRAINT} name [NOT] ENFORCED. */
export type AlterEnforcedConstraint = {
  type: 'alter';
  resource: 'constraint';
  action: 'alter';
  keyword: 'check' | 'constraint';
  constraint: string;
  enforced: 'enforced' | 'not enforced';
};

export type AlterAddPartition = {
  type: 'alter';
  resource: 'partition';
  action: 'add';
  keyword: 'PARTITION';
  partitions: Array<{
    name: DefaultValue;
    value: {
      type: 'less than';
      expr: NumberValue | OriginValue | ValueExpr | ExprList;
      parentheses: boolean;
    };
  }>;
};

export type AlterDropPartition = {
  type: 'alter';
  resource: 'partition';
  action: 'drop';
  keyword: 'PARTITION';
  partitions: PartitionItem[];
};

/** ALL, the whole-table form of ANALYZE, CHECK, TRUNCATE, DISCARD and IMPORT PARTITION. */
export type PartitionAll = {
  type: 'all';
  value: 'ALL';
};

/** One entry of an ALTER PARTITION name list: a partition name, or ALL. */
export type PartitionItem = DefaultValue | PartitionAll;

/** ALTER TABLE t ANALYZE | CHECK | TRUNCATE | OPTIMIZE | REBUILD | REPAIR PARTITION names-or-ALL. ALTER TABLE t DISCARD | IMPORT PARTITION names-or-ALL TABLESPACE. */
export type AlterOperatePartition = {
  type: 'alter';
  resource: 'partition';
  action: 'analyze' | 'check' | 'truncate' | 'discard' | 'import' | 'optimize' | 'rebuild' | 'repair';
  keyword: 'PARTITION';
  partitions: PartitionItem[];
  /** Present only on DISCARD and IMPORT, which MySQL requires to end with TABLESPACE. */
  suffix?: { keyword: 'TABLESPACE' };
};

/** ALTER TABLE t COALESCE PARTITION n (HASH tables). */
export type AlterCoalescePartition = {
  type: 'alter';
  resource: 'partition';
  action: 'coalesce';
  keyword: 'PARTITION';
  count: number;
};

/** Table-level `PARTITION BY HASH (cols) [PARTITIONS n]` or `PARTITION BY RANGE (cols) (definitions)`. */
export type TablePartitionBy =
  | TablePartitionByHash
  | TablePartitionByKey
  | TablePartitionByRange
  | TablePartitionByList;

/** `PARTITION BY [LINEAR] HASH` and `PARTITION BY [LINEAR] KEY` share the count field. */
export type TablePartitionByHash = {
  type: 'partition by';
  method: 'hash' | 'linear hash';
  columns: ColumnRefItem[];
  /** Number of partitions from `PARTITIONS n`, or null when the count is omitted. */
  count: number | null;
};

export type TablePartitionByKey = {
  type: 'partition by';
  method: 'key' | 'linear key';
  columns: ColumnRefItem[];
  /** Number of partitions from `PARTITIONS n`, or null when the count is omitted. */
  count: number | null;
};

export type TablePartitionByRange = {
  type: 'partition by';
  method: 'range';
  /** True for `RANGE COLUMNS (...)`, false for plain `RANGE (...)`. */
  columns_keyword: boolean;
  columns: ColumnRefItem[];
  definitions: PartitionDefinition[];
};

export type TablePartitionByList = {
  type: 'partition by';
  method: 'list';
  /** True for `LIST COLUMNS (...)`, false for plain `LIST (...)`. */
  columns_keyword: boolean;
  columns: ColumnRefItem[];
  definitions: PartitionInDefinition[];
};

/** `PARTITION name VALUES IN (v, ...)` for PARTITION BY LIST. `LIST COLUMNS` allows tuples and non-numeric literals. */
export type PartitionInDefinition = {
  name: string;
  value: {
    type: 'in';
    expr: {
      type: 'expr_list';
      value: Array<NumberValue | StringValue | ValueExpr | ExprList>;
      parentheses: true;
    };
  };
};

/**
 * `PARTITION name VALUES LESS THAN (n)` or `PARTITION name VALUES LESS THAN MAXVALUE`.
 * For `RANGE COLUMNS` the bound may be a quoted string or date/time literal, or a tuple
 * (`ExprList`) with one value per column. Plain `RANGE` only produces `NumberValue` or `OriginValue`.
 */
export type PartitionDefinition = {
  name: string;
  value: {
    type: 'less than';
    expr: NumberValue | OriginValue | ValueExpr | ExprList;
    parentheses: boolean;
  };
};

/** ALTER TABLE t PARTITION BY HASH (cols) [PARTITIONS n] | RANGE (cols) (definitions). */
export type AlterPartitionBy = {
  type: 'alter';
  resource: 'partition';
  action: 'partition by';
  keyword: 'PARTITION';
  partition_by: TablePartitionBy;
};

/** ALTER TABLE t REMOVE PARTITIONING. */
export type AlterRemovePartitioning = {
  type: 'alter';
  resource: 'partition';
  action: 'remove partitioning';
  keyword: 'PARTITIONING';
};

/** ALTER TABLE t REORGANIZE PARTITION p1, p2 INTO (definitions). */
export type AlterReorganizePartition = {
  type: 'alter';
  resource: 'partition';
  action: 'reorganize';
  keyword: 'PARTITION';
  names: string[];
  partitions: PartitionDefinition[];
};

/** ALTER TABLE t EXCHANGE PARTITION p WITH TABLE t2 [WITH | WITHOUT VALIDATION]. */
export type AlterExchangePartition = {
  type: 'alter';
  resource: 'partition';
  action: 'exchange';
  keyword: 'PARTITION';
  names: [string];
  table: { db: string | null; table: string };
  /** Present only when the statement has a VALIDATION clause. */
  validation?: 'WITH VALIDATION' | 'WITHOUT VALIDATION';
};

/** ALTER TABLE t ADD PARTITION PARTITIONS n (HASH tables). */
export type AlterAddPartitionCount = {
  type: 'alter';
  resource: 'partition';
  action: 'add';
  keyword: 'PARTITION';
  count: number;
};

export type AlterAlgorithm = {
  type: 'alter';
  resource: 'algorithm';
  keyword: 'algorithm';
  symbol: '=' | null;
  algorithm: string;
};

export type AlterLock = {
  type: 'alter';
  resource: 'lock';
  keyword: 'lock';
  symbol: '=' | null;
  lock: string;
};

/** A charset or collation value in ALTER TABLE: a bare name, or a quoted name (`'x'`, `"x"`, `` `x` ``). */
export type AlterCharsetValue =
  | DefaultValue
  | { type: "single_quote_string" | "double_quote_string" | "backticks_quote_string"; value: string };

/** ALTER TABLE t CONVERT TO {CHARACTER SET | CHARSET} x [COLLATE y]. `charset` is a plain name, or DEFAULT. */
export type AlterConvertCharset = {
  type: 'alter';
  action: 'convert';
  resource: 'charset';
  keyword: 'charset';
  symbol?: undefined;
  charset: string;
  collate?: string;
};

export type AlterTableOption = 
  | { type: 'alter'; resource: 'engine'; keyword: 'engine'; symbol: '=' | null; engine: string }
  | { type: 'alter'; resource: 'auto_increment'; keyword: 'auto_increment'; symbol: '=' | null; auto_increment: number }
  | { type: 'alter'; resource: 'avg_row_length'; keyword: 'avg_row_length'; symbol: '=' | null; avg_row_length: number }
  | { type: 'alter'; resource: 'key_block_size'; keyword: 'key_block_size'; symbol: '=' | null; key_block_size: number }
  | { type: 'alter'; resource: 'max_rows'; keyword: 'max_rows'; symbol: '=' | null; max_rows: number }
  | { type: 'alter'; resource: 'min_rows'; keyword: 'min_rows'; symbol: '=' | null; min_rows: number }
  | { type: 'alter'; resource: 'stats_sample_pages'; keyword: 'stats_sample_pages'; symbol: '=' | null; stats_sample_pages: number }
  | { type: 'alter'; resource: 'checksum'; keyword: 'checksum'; symbol: '=' | null; checksum: string }
  | { type: 'alter'; resource: 'delay_key_write'; keyword: 'delay_key_write'; symbol: '=' | null; delay_key_write: string }
  | { type: 'alter'; resource: 'comment'; keyword: 'comment'; symbol: '=' | null; comment: string }
  | { type: 'alter'; resource: 'compression'; keyword: 'compression'; symbol: '=' | null; compression: string }
  | { type: 'alter'; resource: 'connection'; keyword: 'connection'; symbol: '=' | null; connection: string }
  | { type: 'alter'; resource: 'data directory'; keyword: 'data directory'; symbol: '=' | null; 'data directory': string }
  | { type: 'alter'; resource: 'index directory'; keyword: 'index directory'; symbol: '=' | null; 'index directory': string }
  | { type: 'alter'; resource: 'engine_attribute'; keyword: 'engine_attribute'; symbol: '=' | null; engine_attribute: string }
  | { type: 'alter'; resource: 'secondary_engine_attribute'; keyword: 'secondary_engine_attribute'; symbol: '=' | null; secondary_engine_attribute: string }
  | { type: 'alter'; resource: 'row_format'; keyword: 'row_format'; symbol: '=' | null; row_format: string }
  | { type: 'alter'; resource: 'encryption'; keyword: 'encryption'; symbol: '=' | null; encryption: string }
  | { type: 'alter'; resource: 'charset'; keyword: 'charset'; symbol: '=' | null; charset: AlterCharsetValue }
  | { type: 'alter'; resource: 'character set'; keyword: 'character set'; symbol: '=' | null; 'character set': AlterCharsetValue }
  | { type: 'alter'; resource: 'default charset'; keyword: 'default charset'; symbol: '=' | null; 'default charset': AlterCharsetValue }
  | { type: 'alter'; resource: 'default character set'; keyword: 'default character set'; symbol: '=' | null; 'default character set': AlterCharsetValue }
  | { type: 'alter'; resource: 'collate'; keyword: 'collate'; symbol: '=' | null; collate: AlterCharsetValue }
  | { type: 'alter'; resource: 'default collate'; keyword: 'default collate'; symbol: '=' | null; 'default collate': AlterCharsetValue }
  | { type: 'alter'; resource: 'stats_persistent'; keyword: 'stats_persistent'; symbol: '=' | null; stats_persistent: StatsPersistentValue }
  | { type: 'alter'; resource: 'stats_auto_recalc'; keyword: 'stats_auto_recalc'; symbol: '=' | null; stats_auto_recalc: StatsAutoRecalcValue }
  | { type: 'alter'; resource: 'pack_keys'; keyword: 'pack_keys'; symbol: '=' | null; pack_keys: PackKeysValue }
  | AlterConvertCharset;

/** Value of STATS_PERSISTENT. MySQL accepts DEFAULT, 0 and 1 only. */
export type StatsPersistentValue = 'default' | '0' | '1';

/** Value of STATS_AUTO_RECALC. MySQL accepts DEFAULT, 0 and 1 only. */
export type StatsAutoRecalcValue = 'default' | '0' | '1';

/** Value of PACK_KEYS. MySQL accepts DEFAULT, 0 and 1 only. */
export type PackKeysValue = 'default' | '0' | '1';

export interface Use {
  type: "use";
  db: string;
  loc?: LocationRange;
}

export type KeywordComment = {
  type: "comment";
  keyword: "comment";
  symbol?: "=" | null;
  value: StringValue | string;
};

export type CollateExpr = {
  type: "collate";
  keyword?: "collate";
  symbol?: "=" | null;
  value?: string;
  collate?: {
    name: string;
    symbol: "=" | null;
  };
  name?: string;
};

export type MysqlType =
  | "CHAR" | "VARCHAR" | "NCHAR" | "NVARCHAR" | "CHARACTER VARYING"
  | "BINARY" | "VARBINARY"
  | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT"
  | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB"
  | "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" | "SERIAL"
  | "FLOAT" | "REAL" | "DOUBLE" | "DOUBLE PRECISION" | "DECIMAL" | "DEC" | "NUMERIC"
  | "BIT"
  | "DATE" | "TIME" | "DATETIME" | "TIMESTAMP" | "YEAR"
  | "BOOLEAN" | "BOOL"
  | "JSON"
  | "ENUM" | "SET"
  | "GEOMETRY" | "POINT" | "LINESTRING" | "POLYGON"
  | "MULTIPOINT" | "MULTILINESTRING" | "MULTIPOLYGON" | "GEOMETRYCOLLECTION";

export type ConvertDataType = {
  type: "datatype";
  dataType: MysqlType | "SIGNED" | "UNSIGNED" | "SIGNED INTEGER" | "UNSIGNED INTEGER";
  length?: number | null;
  parentheses?: true;
  scale?: number | null;
  suffix?: ("UNSIGNED" | "ZEROFILL" | "SIGNED")[] | null;
  charset?: string;
};

export type DataType = {
  dataType: MysqlType;
  length?: number | null;
  parentheses?: true;
  scale?: number | null;
  suffix?: ("UNSIGNED" | "ZEROFILL" | "SIGNED")[] | null;
  expr?: Expr | ExprList;
};

export type OnUpdateCurrentTimestamp = {
  type: 'on update';
  keyword: string;
  parentheses: boolean;
  expr?: ExprList | null;
};

export type LiteralNotNull = {
  type: "not null";
  value: "not null";
};

export type LiteralNull = { type: "null"; value: null | "null" };

export type ColumnConstraint = {
  default_val: {
    type: "default";
    value: ExpressionValue;
  };
  nullable: LiteralNotNull | LiteralNull;
};

export type ColumnDefinitionOptList = {
  nullable?: ColumnConstraint["nullable"];
  default_val?: ColumnConstraint["default_val"];
  /** Column-level ON UPDATE, valid only in a column definition. */
  on_update?: OnUpdateCurrentTimestamp;
  auto_increment?: "auto_increment";
  unique?: "unique" | "unique key";
  primary_key?: "key" | "primary key";
  comment?: KeywordComment;
  collate?: CollateExpr;
  /** Spatial column SRID, e.g. `GEOMETRY SRID 4326`. */
  srid?: number;
  column_format?: { type: string; value: string };
  storage?: { type: string; value: string };
  reference_definition?: ReferenceDefinition;
  character_set?: { type: "CHARACTER SET"; value: DefaultValue; symbol: null };
  check?: {
    constraint_type: 'check';
    keyword: 'constraint' | null;
    constraint: string | null;
    definition: Binary[];
    enforced: 'enforced' | 'not enforced' | '';
    resource: 'constraint';
  };
  generated?: {
    type: 'generated';
    expr: ExpressionValue;
    value: string;
    storage_type?: 'stored' | 'virtual';
  };
};

export type ReferenceDefinition = {
  definition?: ColumnRef[];
  table?: From[];
  keyword?: "references";
  match?: "match full" | "match partial" | "match simple" | null;
  on_action: OnReference[];
};

export type OnReference = {
  type: 'on update' | 'on delete';
  value: ReferenceOptionValue;
};

/** FK action, lowercased. The grammar accepts only these five values. */
export type ReferenceOptionValue = {
  type: 'origin';
  value: 'cascade' | 'restrict' | 'set null' | 'no action' | 'set default';
};

export type CreateColumnDefinition = {
  column: ColumnRef;
  definition: DataType;
  resource: "column";
} & ColumnDefinitionOptList;

export type IndexType = {
  keyword: "using";
  type: "btree" | "hash";
};

export type IndexOption = {
  type: "key_block_size";
  keyword?: undefined;
  symbol?: "=" | null;
  expr: NumberValue;
} | {
  keyword: "using";
  type: "btree" | "hash";
} | {
  type: "visible" | "invisible";
  keyword?: undefined;
  expr: string;
} | KeywordComment;

export type CreateIndexDefinition = {
  index: string | null;
  definition: IndexKeyPart[];
  keyword: "index" | "key";
  index_type: IndexType | null;
  resource: "index";
  index_options: (IndexOption | FulltextSpatialIndexOption)[] | null;
};

/**
 * Index options allowed on FULLTEXT and SPATIAL definitions. MySQL 8.4 rejects
 * USING (index_type) on these, so the `using` member of IndexOption is excluded.
 */
export type FulltextSpatialIndexOption =
  | {
      type: "key_block_size";
      symbol?: "=" | null;
      expr: NumberValue;
    }
  | {
      type: "with parser";
      expr: string;
    }
  | {
      type: "visible" | "invisible";
      expr: string;
    }
  | KeywordComment;

export type CreateFulltextSpatialIndexDefinition = {
  index?: string | null;
  definition: IndexKeyPart[];
  keyword?:
    | "fulltext"
    | "spatial"
    | "fulltext key"
    | "spatial key"
    | "fulltext index"
    | "spatial index";
  index_options?: FulltextSpatialIndexOption[] | null;
  resource: "index";
};

export type ConstraintName = { keyword: "constraint"; constraint: string };

export type CreateConstraintPrimary = {
  constraint?: ConstraintName["constraint"] | null;
  definition: IndexKeyPart[];
  constraint_type: "primary key";
  keyword?: ConstraintName["keyword"] | null;
  index_type?: IndexType | null;
  resource: "constraint";
  index_options?: IndexOption[] | null;
};

export type CreateConstraintUnique = {
  constraint?: ConstraintName["constraint"] | null;
  definition: IndexKeyPart[];
  constraint_type: "unique key" | "unique" | "unique index";
  keyword?: ConstraintName["keyword"] | null;
  index_type?: IndexType | null;
  index?: string | null;
  resource: "constraint";
  index_options?: IndexOption[] | null;
};

export type CreateConstraintForeign = {
  constraint?: ConstraintName["constraint"] | null;
  definition: ColumnRef[];
  constraint_type: "foreign key" | "FOREIGN KEY";
  keyword?: ConstraintName["keyword"] | null;
  index?: string | null;
  resource: "constraint";
  reference_definition?: ReferenceDefinition;
};

export type CreateConstraintCheck = {
  constraint?: ConstraintName["constraint"] | null;
  definition: Binary[];
  constraint_type: "check";
  keyword?: ConstraintName["keyword"] | null;
  resource: "constraint";
  index_type?: IndexType | null;
  /** Set only on a CHECK with an ENFORCED clause, as in ALTER TABLE ... ADD CHECK (...) [NOT] ENFORCED. */
  enforced?: "enforced" | "not enforced";
};

export type CreateConstraintDefinition =
  | CreateConstraintPrimary
  | CreateConstraintUnique
  | CreateConstraintForeign
  | CreateConstraintCheck;

export type CreateDefinition =
  | CreateColumnDefinition
  | CreateIndexDefinition
  | CreateFulltextSpatialIndexDefinition
  | CreateConstraintDefinition;

export interface CreateTable {
  type: "create";
  keyword: "table";
  temporary: "temporary" | null;
  table: { db: string | null; table: string }[];
  if_not_exists: "IF NOT EXISTS" | null;
  like?: {
    type: "like";
    table: From[];
    parentheses?: boolean;
  } | null;
  ignore_replace?: "ignore" | "replace" | null;
  as?: string | null;
  query_expr?: Select | null;
  create_definitions?: CreateDefinition[] | null;
  table_options?: TableOption[] | null;
  /** Table-level `PARTITION BY` clause, when present. */
  partition_by?: TablePartitionBy;
  loc?: LocationRange;
}

export type DatabaseOption = {
  keyword: "character set" | "collate" | "default character set" | "default collate" | "charset" | "default charset";
  symbol?: "=" | null;
  value: DefaultValue;
};

export interface CreateDatabase {
  type: "create";
  keyword: "database";
  if_not_exists?: "IF NOT EXISTS" | null;
  database?: string | { schema: NamePart[] };
  create_definitions?: DatabaseOption[] | null;
  loc?: LocationRange;
}

export interface CreateSchema {
  type: "create";
  keyword: "schema";
  if_not_exists?: "IF NOT EXISTS" | null;
  schema?: { schema: NamePart[] };
  create_definitions?: DatabaseOption[] | null;
  loc?: LocationRange;
}

export interface CreateIndex {
  type: "create";
  keyword: "index";
  index_using?: {
    keyword: "using";
    type: "btree" | "hash";
  } | null;
  index: string;
  on_kw?: "on" | null;
  table?: { db: string | null; table: string };
  index_columns?: IndexKeyPart[] | null;
  index_type?: "unique" | "fulltext" | "spatial" | null;
  index_options?: (IndexOption | FulltextSpatialIndexOption)[] | null;
  algorithm_option?: {
    type: "alter";
    keyword: "algorithm";
    resource: "algorithm";
    symbol: "=" | null;
    algorithm: string;
  } | null;
  lock_option?: {
    type: "alter";
    keyword: "lock";
    resource: "lock";
    symbol: "=" | null;
    lock: string;
  } | null;
  loc?: LocationRange;
}

export interface CreateView {
  type: "create";
  keyword: "view";
  replace: "or replace" | null;
  algorithm: "UNDEFINED" | "MERGE" | "TEMPTABLE" | null;
  definer: Binary | null;
  sql_security: "DEFINER" | "INVOKER" | null;
  view: { db: string | null; view: string };
  columns: string[] | null;
  select: Select;
  with: "with check option" | "with cascaded check option" | "with local check option" | null;
  loc?: LocationRange;
}

export interface CreateTrigger {
  type: "create";
  keyword: "trigger";
  definer: Binary | null;
  trigger: { db: string | null; table: string };
  time: string;
  events: TriggerEvent[];
  table: { db: string | null; table: string };
  for_each: { keyword: "for each"; args: "row" };
  order: {
    keyword: 'FOLLOWS' | 'PRECEDES';
    trigger: string;
  } | null;
  execute: { type: "set"; expr: SetList[] };
  if_not_exists: string | null;
  loc?: LocationRange;
}

/** ALTER USER ... (MySQL 8.4). Same tail as CreateUser, with REPLACE and RETAIN CURRENT PASSWORD on the BY clause. */
export interface AlterUser {
  type: "alter";
  keyword: "user";
  if_exists?: "if exists" | null;
  user: AlterUserAuthOption[];
  default_role?: CreateUser["default_role"];
  require?: RequireOption | null;
  resource_options?: ResourceOption | null;
  password_options?: PasswordOption[] | null;
  lock_option?: { type: "origin"; value: "lock" | "unlock"; prefix: "account" } | null;
  comment?: KeywordComment | null;
  attribute?: StringValue & { prefix?: string } | null;
  loc?: LocationRange;
}

export type AlterUserAuthOption = {
  user: {
    name: StringValue;
    host: StringValue;
  };
  auth_option?: AlterUserAuth | null;
};

export type AlterUserAuth = {
  keyword: string;
  auth_plugin?: string | null;
  value: (StringValue | OriginValue) & { prefix?: string };
  /** The old password from `BY 'new' REPLACE 'old'`. */
  replace?: StringValue | null;
  retain_current_password?: { type: "origin"; value: "retain current password" } | null;
};

export interface CreateUser {
  type: "create";
  keyword: "user";
  if_not_exists?: "IF NOT EXISTS" | null;
  user?: UserAuthOption[] | null;
  default_role?: {
    keyword: string;
    value: Array<{
      name: StringValue;
      host: StringValue | null;
    }>;
  } | null;
  require?: RequireOption | null;
  resource_options?: ResourceOption | null;
  password_options?: PasswordOption[] | null;
  lock_option_user?: 'account lock' | 'account unlock' | null;
  comment_user?: string | null;
  attribute?: StringValue & { prefix?: string } | null;
  loc?: LocationRange;
}

export type Create = CreateTable | CreateDatabase | CreateSchema | CreateIndex | CreateView | CreateTrigger | CreateUser;

export type TriggerEvent = {
  keyword: 'insert' | 'update' | 'delete';
  args?: ColumnRef[];
};

export type UserAuthOption = {
  user: {
    name: StringValue;
    host: StringValue;
  };
  auth_option?: {
    keyword: string;
    auth_plugin?: string | null;
    value: (StringValue | OriginValue) & { prefix?: string };
  } | null;
};

/** A CIPHER, ISSUER or SUBJECT string inside a REQUIRE list. */
export type RequireTlsString = StringValue & { prefix: 'cipher' | 'issuer' | 'subject' };

/**
 * A left-nested chain of RequireTlsString items joined by AND. AND is optional in the
 * source SQL; the parser always emits operator "AND".
 */
export type RequireTlsList =
  | RequireTlsString
  | { type: 'binary_expr'; operator: 'AND'; left: RequireTlsList; right: RequireTlsString; parentheses?: boolean };

/** REQUIRE NONE, REQUIRE SSL or REQUIRE X509. These stand alone and cannot be combined. */
export type RequireTlsOrigin = { type: 'origin'; value: 'NONE' | 'SSL' | 'X509' };

export type RequireOption = {
  keyword: 'require';
  value: RequireTlsOrigin | RequireTlsList;
};

export type ResourceOption = {
  keyword: 'with';
  value: Array<{
    type: string;
    value: number;
    prefix: string;
  }>;
};

export type PasswordOption = {
  keyword: 'password expire' | 'password history' | 'password reuse interval' | 'password reuse' | 'password require current' | 'failed_login_attempts' | 'password_lock_time';
  /** null for the bare `PASSWORD EXPIRE` form, which has no interval, DEFAULT or NEVER. */
  value: OriginValue | NumberValue | Interval | null;
};

export type TableOption =
  | { keyword: 'engine'; symbol?: '=' | null; value: string }
  | { keyword: 'auto_increment'; symbol?: '=' | null; value: number }
  | { keyword: 'avg_row_length'; symbol?: '=' | null; value: number }
  | { keyword: 'key_block_size'; symbol?: '=' | null; value: number }
  | { keyword: 'max_rows'; symbol?: '=' | null; value: number }
  | { keyword: 'min_rows'; symbol?: '=' | null; value: number }
  | { keyword: 'stats_sample_pages'; symbol?: '=' | null; value: number }
  | { keyword: 'stats_persistent'; symbol?: '=' | null; value: StatsPersistentValue }
  | { keyword: 'stats_auto_recalc'; symbol?: '=' | null; value: StatsAutoRecalcValue }
  | { keyword: 'pack_keys'; symbol?: '=' | null; value: PackKeysValue }
  | { keyword: 'checksum'; symbol?: '=' | null; value: string }
  | { keyword: 'delay_key_write'; symbol?: '=' | null; value: string }
  | { keyword: 'comment'; symbol?: '=' | null; value: string }
  | { keyword: 'compression'; symbol?: '=' | null; value: string }
  | { keyword: 'connection'; symbol?: '=' | null; value: string }
  | { keyword: 'data directory'; symbol?: '=' | null; value: string }
  | { keyword: 'index directory'; symbol?: '=' | null; value: string }
  | { keyword: 'engine_attribute'; symbol?: '=' | null; value: string }
  | { keyword: 'secondary_engine_attribute'; symbol?: '=' | null; value: string }
  | { keyword: 'row_format'; symbol?: '=' | null; value: string }
  | { keyword: 'encryption'; symbol?: '=' | null; value: string }
  | { keyword: 'charset' | 'character set' | 'default charset' | 'default character set'; symbol?: '=' | null; value: TableCharsetValue }
  | { keyword: 'collate' | 'default collate'; symbol?: '=' | null; value: TableCharsetValue };

/** A charset or collation value in CREATE TABLE options: a bare name (DEFAULT or a name), or a quoted name. */
export type TableCharsetValue =
  | DefaultValue
  | { type: "single_quote_string" | "double_quote_string" | "backticks_quote_string"; value: string };

export interface DropTable {
  type: "drop";
  keyword: "table";
  name: (From | Var)[];
  prefix: 'if exists' | null;
  temporary?: "temporary" | null;
  suffix?: { type: 'origin'; value: 'restrict' | 'cascade' }[];
  loc?: LocationRange;
}

export interface DropDatabase {
  type: "drop";
  keyword: "database" | "schema";
  name: string;
  prefix: 'if exists' | null;
  loc?: LocationRange;
}

export interface DropView {
  type: "drop";
  keyword: "view";
  name: From[];
  prefix: 'if exists' | null;
  options: Array<{ type: 'origin'; value: 'restrict' | 'cascade' }> | null;
  loc?: LocationRange;
}

export interface DropIndex {
  type: "drop";
  keyword: "index";
  name: ColumnRef;
  table: { db: string | null; table: string };
  options: Array<
    | { type: 'origin'; value: 'restrict' | 'cascade' }
    | { type: 'alter'; keyword: 'algorithm'; resource: 'algorithm'; symbol: '='; algorithm: string }
    | { type: 'alter'; keyword: 'lock'; resource: 'lock'; symbol: '='; lock: string }
  > | null;
  loc?: LocationRange;
}

export interface DropTrigger {
  type: "drop";
  keyword: "trigger";
  name: Array<{ schema: string | null; trigger: string }>;
  prefix: 'if exists' | null;
  loc?: LocationRange;
}

export type Drop = DropTable | DropDatabase | DropView | DropIndex | DropTrigger;

export interface ShowLogs {
  type: "show";
  keyword: "binary";
  suffix: "logs";
  loc?: LocationRange;
}

/** `SHOW BINARY LOG STATUS` or `SHOW REPLICA STATUS`. */
export interface ShowStatus {
  type: "show";
  keyword: "binary" | "replica";
  suffix: "status";
  loc?: LocationRange;
}

/** SHOW accepts the same WHERE predicates as SELECT, or a LIKE pattern without a left operand. */
export type ShowFilter = ShowLike | PredicateExpr;

export interface ShowLike {
  op: "LIKE" | "NOT LIKE";
  right: ExpressionValue;
}

/** `SHOW [FULL] TABLES` or `SHOW TABLE STATUS`. */
export interface ShowTables {
  type: "show";
  keyword: "tables" | "table status";
  /** `SHOW FULL TABLES`. */
  full?: "full";
  /** `FROM db` or `IN db`. */
  from?: string;
  /** `LIKE 'p'` or `WHERE expr`. */
  expr?: ShowFilter | null;
  loc?: LocationRange;
}

/** `SHOW [GLOBAL | SESSION] VARIABLES [LIKE 'p' | WHERE expr]`. */
export interface ShowVariables {
  type: "show";
  keyword: "variables";
  scope?: "global" | "session";
  expr: ShowFilter | null;
  loc?: LocationRange;
}

export interface ShowSimple {
  type: "show";
  keyword: "triggers" | "status" | "processlist" | "profiles" | "replicas";
  loc?: LocationRange;
}

/** `SHOW PROFILE [type[, type] ...] [FOR QUERY n] [LIMIT ...]`. `types` is null when no type list is given. */
export interface ShowProfile {
  type: "show";
  keyword: "profile";
  types: ("all" | "block io" | "context switches" | "cpu" | "ipc" | "memory" | "page faults" | "source" | "swaps")[] | null;
  query: { keyword: "query"; value: number } | null;
  limit: Limit | null;
  loc?: LocationRange;
}

/** `SHOW WARNINGS [LIMIT ...]` or `SHOW ERRORS [LIMIT ...]`. `limit` is null when no LIMIT is given. */
export interface ShowWarningsErrors {
  type: "show";
  keyword: "warnings" | "errors";
  limit: Limit | null;
  loc?: LocationRange;
}

export interface ShowProcedureFunctionStatus {
  type: "show";
  keyword: "procedure" | "function";
  suffix: "status";
  loc?: LocationRange;
}

export interface ShowBinlogEvents {
  type: "show";
  keyword: "binlog";
  suffix: "events";
  /** `IN 'log_name'`. MySQL 8.4 has no `NOT IN` form. */
  in: { op: "IN"; right: ExpressionValue } | null;
  /** `FROM pos`, a literal log position. */
  from: NumberValue | { type: "bigint"; value: string } | null;
  limit: Limit | null;
  loc?: LocationRange;
}

export interface ShowCharacterSet {
  type: "show";
  keyword: "character" | "charset";
  /** "set" for `SHOW CHARACTER SET`, absent for the `SHOW CHARSET` synonym. */
  suffix?: "set";
  expr: ShowFilter | null;
  loc?: LocationRange;
}

export interface ShowCollationDatabases {
  type: "show";
  keyword: "collation" | "databases" | "schemas";
  expr: ShowFilter | null;
  loc?: LocationRange;
}

export interface ShowColumnsIndexes {
  type: "show";
  keyword: "columns" | "indexes" | "index";
  /** `SHOW FULL COLUMNS`. */
  full?: "full";
  from: From[];
  /** `SHOW COLUMNS ... LIKE 'p'` or `WHERE expr`. Only set for COLUMNS. */
  expr?: ShowFilter | null;
  loc?: LocationRange;
}

export interface ShowCreateTable {
  type: "show";
  keyword: "create";
  suffix: "table";
  table: { db: string | null; table: string };
  loc?: LocationRange;
}

export interface ShowCreateView {
  type: "show";
  keyword: "create";
  suffix: "view";
  view: { db: string | null; table: string };
  loc?: LocationRange;
}

export interface ShowCreateEvent {
  type: "show";
  keyword: "create";
  suffix: "event";
  event: { db: string | null; table: string };
  loc?: LocationRange;
}

export interface ShowCreateTrigger {
  type: "show";
  keyword: "create";
  suffix: "trigger";
  trigger: { db: string | null; table: string };
  loc?: LocationRange;
}

export interface ShowCreateProcedure {
  type: "show";
  keyword: "create";
  suffix: "procedure";
  procedure: { db: string | null; table: string };
  loc?: LocationRange;
}

/** `SHOW CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name`. */
export interface ShowCreateDatabase {
  type: "show";
  keyword: "create";
  suffix: "database" | "schema";
  if_not_exists?: "IF NOT EXISTS";
  database: string;
  loc?: LocationRange;
}

export interface ShowGrants {
  type: "show";
  keyword: "grants";
  for: {
    user: string | null;
    host: string | null;
    role_list: string[] | null;
    /** True for `FOR CURRENT_USER` / `FOR CURRENT_USER()`. `user` is null in that case. */
    current_user?: boolean;
    /** Whether the `CURRENT_USER` form had `()`. Only set when `current_user` is true. */
    current_user_parentheses?: boolean;
  } | null;
  loc?: LocationRange;
}

export type Show = ShowLogs | ShowStatus | ShowProfile | ShowTables | ShowVariables | ShowSimple | ShowWarningsErrors | ShowProcedureFunctionStatus | ShowBinlogEvents | ShowCharacterSet | ShowCollationDatabases | ShowColumnsIndexes | ShowCreateTable | ShowCreateView | ShowCreateEvent | ShowCreateTrigger | ShowCreateProcedure | ShowCreateDatabase | ShowGrants;

export interface Desc {
  type: "desc";
  keyword?: "explain";
  table: string;
  column?: ColumnRef | StringValue | string | null;
  loc?: LocationRange;
}

export interface Explain {
  type: "explain";
  expr: Select | Update | Delete | Insert_Replace;
  /** Present only when FORMAT= was given. Absent on plain EXPLAIN. */
  format?: "JSON" | "TREE" | "TRADITIONAL";
  loc?: LocationRange;
}

export interface Call {
  type: "call";
  expr: Function;
  loc?: LocationRange;
}

export interface SetAssign {
  type: "assign";
  left: {
    type: "var";
    /** The name as source text. A digit-led name such as `01` in `@01` stays the string "01". */
    name: string;
    members: string[];
    prefix: string | null;
  };
  symbol: string;
  right: ExpressionValue | ExtractFunc | FulltextSearch;
}

export interface SetStatement {
  type: "set";
  keyword?: string | null;
  expr: SetAssign[];
  loc?: LocationRange;
}

/** `SET NAMES charset [COLLATE collation]`. Quotes are stripped from both names. */
export interface SetNames {
  type: "set";
  keyword: "names";
  charset: string;
  collate: string | null;
  loc?: LocationRange;
}

/** `SET CHARSET name` or `SET CHARACTER SET name`. The keyword is always the lowercase literal "charset". */
export interface SetCharset {
  type: "set";
  keyword: "charset";
  charset: string;
  loc?: LocationRange;
}

/** `SET [GLOBAL | SESSION] TRANSACTION mode [, mode]`. Modes are lowercase origin values such as "isolation level read committed". */
export interface SetTransaction {
  type: "set";
  keyword: "transaction";
  scope: "GLOBAL" | "SESSION" | null;
  modes: OriginValue[];
  loc?: LocationRange;
}

/** `SET PASSWORD [FOR user] = 'x' [REPLACE 'y'] [RETAIN CURRENT PASSWORD]` or `SET PASSWORD [FOR user] TO RANDOM`. */
export interface SetPassword {
  type: "set";
  keyword: "password";
  user: { name: StringValue | OriginValue; host: StringValue | null } | null;
  value: SetPasswordValue;
  retain_current_password: { type: "origin"; value: "retain current password" } | null;
  loc?: LocationRange;
}

export type SetPasswordValue =
  | { type: "by"; value: StringValue; replace: StringValue | null }
  | { type: "random"; value: null; replace: null };

export interface Lock {
  type: "lock";
  keyword: "tables";
  tables: LockTable[];
  loc?: LocationRange;
}

export type LockTable = {
  table: From;
  lock_type: {
    type: 'read' | 'write';
    suffix?: null;
    prefix?: null;
  };
};

export interface Unlock {
  type: "unlock";
  keyword: "tables";
  loc?: LocationRange;
}

/**
 * A GRANT target. `name` is a quoted user or role name, or an origin value for
 * the unquoted CURRENT_USER (no host) and CURRENT_USER() forms.
 */
export interface GrantUser {
  name: StringValue | { type: "origin"; value: "current_user" | "current_user()" };
  host: StringValue | null;
  object_type?: undefined;
  priv_level?: undefined;
}

export interface Grant {
  type: "grant";
  keyword: "priv" | "proxy" | "role";
  objects: Array<{
    priv: OriginValue | StringValue | { type: "string"; value: string } | { type: "origin"; value: [string, undefined] };
    columns?: ColumnRef[] | null;
  }>;
  on?: {
    object_type: 'table' | 'function' | 'procedure' | OriginValue | null;
    priv_level: Array<{
      prefix: string | null;
      name: string;
    }>;
  } | GrantUser;
  to_from: "TO" | "FROM";
  user_or_roles: GrantUser[];
  with?: OriginValue | null;
  loc?: LocationRange;
}

/** A name or string read by the grammar's `ident_without_kw_type`: a bare name, a single- or
 * double-quoted string, or a backtick-quoted name. The value is source text; quoted values keep
 * backslashes as typed and are never decoded or filesystem-resolved. */
export type BareOrQuotedName = DefaultValue | StringValue | QuotedName;

export interface LoadData {
  type: "load_data";
  /** The mode keyword `LOW_PRIORITY` or `CONCURRENT`, as typed. */
  mode?: string | null;
  /** The `LOCAL` keyword, as typed. */
  local?: string | null;
  file: BareOrQuotedName;
  /** `insert` or `replace`, lowercased. The grammar takes no IGNORE here (it rejects it). */
  replace_ignore?: "insert" | "replace" | null;
  table: { db: string | null; table: string };
  partition?: string[] | null;
  character_set?: [string, string[], BareOrQuotedName] | null;
  fields?: LoadDataField | null;
  lines?: LoadDataLine | null;
  ignore?: { count: NumberValue | { type: "bigint"; value: string }; suffix: string } | null;
  column?: Array<{ expr: ExpressionValue | Star | ExprList; as: string | null }> | null;
  set?: SetList[] | null;
  loc?: LocationRange;
}

export type LoadDataField = {
  /** `FIELDS` or `COLUMNS`, as typed. */
  keyword: string;
  terminated: BareOrQuotedName & { prefix: string } | null;
  enclosed: BareOrQuotedName & { prefix: string } | null;
  escaped: BareOrQuotedName & { prefix: string } | null;
};

export type LoadDataLine = {
  /** `LINES`, as typed. */
  keyword: string;
  starting?: BareOrQuotedName & { prefix: string };
  terminated?: BareOrQuotedName & { prefix: string };
};

export interface Truncate {
  type: "truncate";
  keyword: "table";
  name: From[];
  loc?: LocationRange;
}

export interface Optimize {
  type: "optimize";
  modifier: "no_write_to_binlog" | "local" | null;
  tables: Array<{ db: string | null; table: string }>;
  loc?: LocationRange;
}

export interface Rename {
  type: "rename";
  table: Array<[{ db: string | null; table: string }, { db: string | null; table: string }]>;
  loc?: LocationRange;
}

export interface Transaction {
  type: "transaction";
  expr: {
    // START TRANSACTION (action "start", keyword "TRANSACTION"), or BEGIN / BEGIN WORK (action "begin").
    // BEGIN has no keyword or modes. BEGIN WORK has keyword "WORK". MySQL rejects BEGIN TRANSACTION and BEGIN with a mode.
    action: OriginValue;
    keyword?: "TRANSACTION" | "WORK" | null;
    modes?: OriginValue[] | null;
    /** Set for SAVEPOINT, ROLLBACK TO SAVEPOINT and RELEASE SAVEPOINT. */
    savepoint?: string | null;
  };
  loc?: LocationRange;
}

export type AST =
  | Use
  | Select
  | Values
  | Insert_Replace
  | Update
  | Delete
  | Alter
  | AlterUser
  | Create
  | Drop
  | Show
  | Desc
  | Explain
  | Call
  | SetStatement
  | SetNames
  | SetCharset
  | SetTransaction
  | SetPassword
  | Lock
  | Unlock
  | Grant
  | LoadData
  | Truncate
  | Optimize
  | Rename
  | Transaction;

export class Parser {
  constructor();

  parse(sql: string, opt?: Option): TableColumnAst;

  astify(sql: string, opt?: Option): AST[] | AST;

  sqlify(ast: AST[] | AST, opt?: Option): string;

  exprToSQL(ast: ExpressionValue | ExprList | OrderBy | ColumnRef, opt?: Option): string;

  whiteListCheck(
    sql: string,
    whiteList: string[],
    opt?: Option
  ): Error | undefined;

  tableList(sql: string, opt?: Option): string[];

  columnList(sql: string, opt?: Option): string[];
}
