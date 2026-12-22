{
  // MySQL executable comments `/*!NNNNN ... */` are expanded before parsing. The parser models
  // MySQL 8.4.11, so a comment with no version, or a version <= 80411, runs its contents, and a
  // larger version is skipped as an ordinary comment. The expanded text is the same length as the
  // input and every replaced character becomes a space (newlines are kept), so offsets and line
  // numbers still point into the original SQL. Strings, backtick identifiers, line comments and
  // ordinary comments inside the contents are honoured. An unterminated version comment stops the
  // expansion and is left as-is, so the usual syntax error still applies.
  // Start offsets of the blanked version-comment delimiters and skipped comments. Each one is a token
  // to MySQL, so it closes an optimizer hint window even though the parser now sees spaces there.
  const versionCommentMarks = [];
  input = expandVersionComments(input);

  // True when a blanked version-comment delimiter starts in [from, to): the hint window was closed there.
  function versionMarkBetween(from, to) {
    for (const mark of versionCommentMarks) if (mark >= from && mark < to) return true
    return false
  }

  function expandVersionComments(sql) {
    if (sql.indexOf('/*!') < 0) return sql;
    const n = sql.length;
    const isDigit = (c) => c >= '0' && c <= '9';
    const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
    // Returns the index just past a quoted string, backtick identifier, line comment or ordinary
    // block comment that starts at i, or -1 when none starts there.
    const skipLiteralOrComment = (i) => {
      const c = sql[i];
      if (c === "'" || c === '"' || c === '`') {
        let j = i + 1;
        while (j < n) {
          const d = sql[j];
          if (d === '\\' && c !== '`') {
            j += 2;
          } else if (d === c) {
            if (sql[j + 1] === c) j += 2;
            else return j + 1;
          } else {
            j++;
          }
        }
        return n;
      }
      if (c === '#' || (c === '-' && sql[i + 1] === '-' && (i + 2 >= n || isSpace(sql[i + 2])))) {
        let j = i;
        while (j < n && sql[j] !== '\n' && sql[j] !== '\r') j++;
        return j;
      }
      if (c === '/' && sql[i + 1] === '*') {
        const close = sql.indexOf('*/', i + 2);
        return close < 0 ? n : close + 2;
      }
      return -1;
    };
    // Finds the first `*/` at the top level of a comment body that starts at `from`, or -1.
    const findClose = (from) => {
      let j = from;
      while (j < n) {
        if (sql[j] === '*' && sql[j + 1] === '/') return j;
        const k = skipLiteralOrComment(j);
        j = k > j ? k : j + 1;
      }
      return -1;
    };
    const out = sql.split('');
    const blank = (a, b) => {
      for (let k = a; k < b; k++) {
        if (sql[k] !== '\n' && sql[k] !== '\r') out[k] = ' ';
      }
    };
    let i = 0;
    while (i < n) {
      if (sql[i] === '/' && sql[i + 1] === '*' && sql[i + 2] === '!') {
        const p = i + 3;
        let digits = 0;
        while (isDigit(sql[p + digits])) digits++;
        // Six digits followed by whitespace form the version. Otherwise five digits do. Fewer than
        // five digits mean there is no version.
        let start = p;
        let version = null;
        if (digits >= 6 && isSpace(sql[p + 6])) {
          version = Number(sql.slice(p, p + 6));
          start = p + 6;
        } else if (digits >= 5) {
          version = Number(sql.slice(p, p + 5));
          start = p + 5;
        }
        const executed = version === null || version <= 80411;
        const close = findClose(start);
        if (close < 0) break;
        if (executed) {
          blank(i, start);
          blank(close, close + 2);
          versionCommentMarks.push(i, close);
        } else {
          blank(i, close + 2);
          versionCommentMarks.push(i);
        }
        i = close + 2;
        continue;
      }
      const k = skipLiteralOrComment(i);
      i = k > i ? k : i + 1;
    }
    return out.join('');
  }

  const reservedMap = {
    'ALTER': true,
    'ALL': true,
    'ADD': true,
    'AND': true,
    'AS': true,
    'ASC': true,
    'ANALYZE': true,
    'ACCESSIBLE': true,

    'BEFORE': true,
    'BETWEEN': true,
    'BIGINT': true,
    'BLOB': true,
    'BOTH': true,
    'BY': true,

    'CALL': true,
    'CASCADE': true,
    'CASE': true,
    'CHAR': true,
    'CHECK': true,
    'COLLATE': true,
    // 'COLUMN': true,
    'CONDITION': true,
    'CONSTRAINT': true,
    'CONTINUE': true,
    'CONVERT': true,
    'CREATE': true,
    'CROSS': true,
    'CURRENT_DATE': true,
    'CURRENT_TIME': true,
    'CURRENT_TIMESTAMP': true,
    'CURRENT_USER': true,
    'CURSOR': true,

    'DATABASE': true,
    'DATABASES': true,
    'DAY_HOUR': true,
    'DAY_MICROSECOND': true,
    'DAY_MINUTE': true,
    'DAY_SECOND': true,
    'DEC': true,
    'DECIMAL': true,
    'DECLARE': true,
    'DEFAULT': true,
    'DELAYED': true,
    'DELETE': true,
    'DESC': true,
    'DESCRIBE': true,
    'DETERMINISTIC': true,
    'DISTINCT': true,
    'DISTINCTROW': true,
    'DIV': true,
    'DROP': true,
    'DOUBLE': true,
    'DUAL': true,

    'ELSE': true,
    'EACH': true,
    'ELSEIF': true,
    'ENCLOSED': true,
    'ESCAPED': true,
    'EXCEPT': true,
    'EXISTS': true,
    'EXIT': true,
    'EXPLAIN': true,

    'FALSE': true,
    'FROM': true,
    'FETCH': true,
    'FLOAT': true,
    'FLOAT4': true,
    'FLOAT8': true,
    'FOR': true,
    'FORCE': true,
    'FOREIGN': true,
    'FULLTEXT': true,
    'FUNCTION': true,

    'GENERATED': true,
    'GET': true,
    'GRANT': true,
    'GROUP': true,
    'GROUPING': true,
    'GROUPS': true,

    'HAVING': true,
    'HIGH_PRIORITY': true,
    'HOUR_MICROSECOND': true,
    'HOUR_MINUTE': true,
    'HOUR_SECOND': true,

    // 'IF': true,
    'IGNORE': true,
    'IN': true,
    'INNER': true,
    'INFILE': true,
    'INOUT': true,
    'INSENSITIVE': true,
    'INSERT': true,
    'INTERSECT': true,
    'INT': true,
    'INT1': true,
    'INT2': true,
    'INT3': true,
    'INT4': true,
    'INT8': true,
    'INTEGER': true,
    'INTERVAL': true,
    'INTO': true,
    'IO_AFTER_GTIDS': true,
    'IO_BEFORE_GTIDS': true,
    'IS': true,
    'ITERATE': true,

    'JOIN': true,
    'JSON_TABLE': true,

    'KEY': true,
    'KEYS': true,
    'KILL': true,

    'LAG': true, // added in 8.0.2 (reserved)
    'LAST_VALUE': true,
    'LATERAL': true,
    'LEAD': true,
    'LEADING': true,
    'LEAVE': true,
    'LEFT': true,
    'LIKE': true,
    'LIMIT': true,
    'LINEAR': true,
    'LINES': true,
    'LOAD': true,
    'LOCALTIME': true,
    'LOCALTIMESTAMP': true,
    'LOCK': true,
    'LONG': true,
    'LONGBLOB': true,
    'LONGTEXT': true,
    'LOOP': true,
    'LOW_PRIORITY': true, // for lock table

    'MATCH': true,
    'MAXVALUE': true,
    'MEDIUMBLOB': true,
    'MEDIUMINT': true,
    'MEDIUMTEXT': true,
    'MIDDLEINT': true,
    'MINUTE_MICROSECOND': true,
    'MINUTE_SECOND': true,
    'MOD': true,
    'MODIFIES': true,


    'NATURAL': true,
    'NOT': true,
    'NO_WRITE_TO_BINLOG': true,
    'NTH_VALUE': true, // added in 8.0.2 (reserved)
    'NTILE': true, // added in 8.0.2 (reserved)
    'NULL': true,
    'NUMERIC': true,

    'OF': true, // added in 8.0.1 (reserved)
    'ON': true,
    'OPTIMIZE': true,
    'OPTIMIZER_COSTS': true,
    'OPTION': true,
    'OPTIONALLY': true,
    'OR': true,
    'ORDER': true,
    'OUT': true,
    'OUTER': true,
    'OUTFILE': true,
    'OVER': true, // added in 8.0.2 (reserved)

    'PARTITION': true,
    'PERCENT_RANK': true, // added in 8.0.2 (reserved)
    'PRECISION': true,
    'PRIMARY': true,
    'PROCEDURE': true,
    'PURGE': true,

    'RANGE': true,
    'RANK': true, // added in 8.0.2 (reserved)
    'READ': true, // for lock table
    'READS': true, // for lock table
    'READ_WRITE': true, // for lock table
    'REAL': true, // for lock table
    'RECURSIVE': true,
    'REFERENCES': true,
    'REGEXP': true,
    'RELEASE': true,
    'RENAME': true,
    'REPEAT': true,
    'REPLACE': true,
    'REQUIRE': true,
    'RESIGNAL': true,
    'RESTRICT': true,
    'RETURN': true,
    'REVOKE': true,
    'RIGHT': true,
    'RLIKE': true,
    'ROW': true, // // added in 8.0.2 (reserved)
    'ROWS': true, // // added in 8.0.2 (reserved)
    'ROW_NUMBER': true, // // added in 8.0.2 (reserved)

    'SCHEMA': true,
    'SCHEMAS': true,
    'SELECT': true,
    'SENSITIVE': true,
    'SEPARATOR': true,
    'SET': true,
    'SHOW': true,
    'SIGNAL': true,
    'SMALLINT': true,
    'SPATIAL': true,
    'SPECIFIC': true,
    'SQL': true,
    'SQLEXCEPTION': true,
    'SQLSTATE': true,
    'SQLWARNING': true,
    'SQL_BIG_RESULT': true,
    // 'SQL_CALC_FOUND_ROWS': true,
    // 'SQL_SMALL_RESULT': true,
    'SSL': true,
    'STARTING': true,
    'STORED': true,
    'STRAIGHT_JOIN': true,
    // 'SYSTEM': true,

    'TABLE': true,
    'TERMINATED': true,
    'THEN': true,
    'TINYBLOB': true,
    'TINYINT': true,
    'TINYTEXT': true,
    'TO': true,
    'TRAILING': true,
    'TRIGGER': true,
    'TRUE': true,

    'UNION': true,
    'UNIQUE': true,
    'UNLOCK': true,
    'UNSIGNED': true,
    'UPDATE': true,
    'USAGE': true,
    'USE': true,
    'USING': true,
    'UTC_DATE': true,
    'UTC_TIME': true,
    'UTC_TIMESTAMP': true,

    'VALUES': true,
    'VARBINARY': true,
    'VARCHAR': true,
    'VARCHARACTER': true,
    'VARYING': true,
    'VIRTUAL': true,

    'WHEN': true,
    'WHERE': true,
    'WHILE': true,
    'WINDOW': true, // added in 8.0.2 (reserved)
    'WITH': true,
    'WRITE': true, // for lock table

    'XOR': true,

    'YEAR_MONTH': true,

    'ZEROFILL': true,
    'INDEX': true,
    'CUBE': true,
    'CUME_DIST': true,
    'DENSE_RANK': true,
    'EMPTY': true,
    'FIRST_VALUE': true,
    'QUALIFY': true,
    'TABLESAMPLE': true,
    'UNDO': true,
    'ASENSITIVE': true,
    'BINARY': true,
    'CHANGE': true,
    'CHARACTER': true,
    'SECOND_MICROSECOND': true,
    'GO': true,
    'MINUS': true,
  };
  // Reserved words that MySQL rejects as bare index names in index hints.
  // PRIMARY is absent because MySQL accepts it bare. Quoted names skip this list.
  const indexHintReservedMap = {
    'ACCESSIBLE': true, 'ADD': true, 'ALL': true, 'ALTER': true, 'ANALYZE': true, 'AND': true,
    'AS': true, 'ASC': true, 'ASENSITIVE': true, 'BEFORE': true, 'BETWEEN': true, 'BIGINT': true,
    'BINARY': true, 'BLOB': true, 'BOTH': true, 'BY': true, 'CALL': true, 'CASCADE': true,
    'CASE': true, 'CHANGE': true, 'CHAR': true, 'CHARACTER': true, 'CHECK': true, 'COLLATE': true,
    'COLUMN': true, 'CONDITION': true, 'CONSTRAINT': true, 'CONTINUE': true, 'CONVERT': true,
    'CREATE': true, 'CROSS': true, 'CUBE': true, 'CUME_DIST': true, 'CURRENT_DATE': true,
    'CURRENT_TIME': true, 'CURRENT_TIMESTAMP': true, 'CURRENT_USER': true, 'CURSOR': true,
    'DATABASE': true, 'DATABASES': true, 'DAY_HOUR': true, 'DAY_MICROSECOND': true,
    'DAY_MINUTE': true, 'DAY_SECOND': true, 'DEC': true, 'DECIMAL': true, 'DECLARE': true,
    'DEFAULT': true, 'DELAYED': true, 'DELETE': true, 'DENSE_RANK': true, 'DESC': true,
    'DESCRIBE': true, 'DETERMINISTIC': true, 'DISTINCT': true, 'DISTINCTROW': true, 'DIV': true,
    'DOUBLE': true, 'DROP': true, 'DUAL': true, 'EACH': true, 'ELSE': true, 'ELSEIF': true,
    'EMPTY': true, 'ENCLOSED': true, 'ESCAPED': true, 'EXCEPT': true, 'EXISTS': true, 'EXIT': true,
    'EXPLAIN': true, 'FALSE': true, 'FETCH': true, 'FIRST_VALUE': true, 'FLOAT': true,
    'FLOAT4': true, 'FLOAT8': true, 'FOR': true, 'FORCE': true, 'FOREIGN': true, 'FROM': true,
    'FULLTEXT': true, 'FUNCTION': true, 'GENERATED': true, 'GET': true, 'GRANT': true,
    'GROUP': true, 'GROUPING': true, 'GROUPS': true, 'HAVING': true, 'HIGH_PRIORITY': true,
    'HOUR_MICROSECOND': true, 'HOUR_MINUTE': true, 'HOUR_SECOND': true, 'IF': true, 'IGNORE': true,
    'IN': true, 'INDEX': true, 'INFILE': true, 'INNER': true, 'INOUT': true, 'INSENSITIVE': true,
    'INSERT': true, 'INT': true, 'INT1': true, 'INT2': true, 'INT3': true, 'INT4': true,
    'INT8': true, 'INTEGER': true, 'INTERSECT': true, 'INTERVAL': true, 'INTO': true,
    'IO_AFTER_GTIDS': true, 'IO_BEFORE_GTIDS': true, 'IS': true, 'ITERATE': true, 'JOIN': true,
    'JSON_TABLE': true, 'KEY': true, 'KEYS': true, 'KILL': true, 'LAG': true, 'LAST_VALUE': true,
    'LATERAL': true, 'LEAD': true, 'LEADING': true, 'LEAVE': true, 'LEFT': true, 'LIKE': true,
    'LIMIT': true, 'LINEAR': true, 'LINES': true, 'LOAD': true, 'LOCALTIME': true,
    'LOCALTIMESTAMP': true, 'LOCK': true, 'LONG': true, 'LONGBLOB': true, 'LONGTEXT': true,
    'LOOP': true, 'LOW_PRIORITY': true, 'MATCH': true, 'MAXVALUE': true, 'MEDIUMBLOB': true,
    'MEDIUMINT': true, 'MEDIUMTEXT': true, 'MIDDLEINT': true, 'MINUTE_MICROSECOND': true,
    'MINUTE_SECOND': true, 'MOD': true, 'MODIFIES': true, 'NATURAL': true, 'NOT': true,
    'NO_WRITE_TO_BINLOG': true, 'NTH_VALUE': true, 'NTILE': true, 'NULL': true, 'NUMERIC': true,
    'OF': true, 'ON': true, 'OPTIMIZE': true, 'OPTIMIZER_COSTS': true, 'OPTION': true,
    'OPTIONALLY': true, 'OR': true, 'ORDER': true, 'OUT': true, 'OUTER': true, 'OUTFILE': true,
    'OVER': true, 'PARTITION': true, 'PERCENT_RANK': true, 'PRECISION': true, 'PROCEDURE': true,
    'PURGE': true, 'QUALIFY': true, 'RANGE': true, 'RANK': true, 'READ': true, 'READS': true,
    'READ_WRITE': true, 'REAL': true, 'RECURSIVE': true, 'REFERENCES': true, 'REGEXP': true,
    'RELEASE': true, 'RENAME': true, 'REPEAT': true, 'REPLACE': true, 'REQUIRE': true,
    'RESIGNAL': true, 'RESTRICT': true, 'RETURN': true, 'REVOKE': true, 'RIGHT': true,
    'RLIKE': true, 'ROW': true, 'ROWS': true, 'ROW_NUMBER': true, 'SCHEMA': true, 'SCHEMAS': true,
    'SECOND_MICROSECOND': true, 'SELECT': true, 'SENSITIVE': true, 'SEPARATOR': true, 'SET': true,
    'SHOW': true, 'SIGNAL': true, 'SMALLINT': true, 'SPATIAL': true, 'SPECIFIC': true, 'SQL': true,
    'SQLEXCEPTION': true, 'SQLSTATE': true, 'SQLWARNING': true, 'SQL_BIG_RESULT': true,
    'SQL_CALC_FOUND_ROWS': true, 'SQL_SMALL_RESULT': true, 'SSL': true, 'STARTING': true,
    'STORED': true, 'STRAIGHT_JOIN': true, 'SYSTEM': true, 'TABLE': true, 'TABLESAMPLE': true,
    'TERMINATED': true, 'THEN': true, 'TINYBLOB': true, 'TINYINT': true, 'TINYTEXT': true,
    'TO': true, 'TRAILING': true, 'TRIGGER': true, 'TRUE': true, 'UNDO': true, 'UNION': true,
    'UNIQUE': true, 'UNLOCK': true, 'UNSIGNED': true, 'UPDATE': true, 'USAGE': true, 'USE': true,
    'USING': true, 'UTC_DATE': true, 'UTC_TIME': true, 'UTC_TIMESTAMP': true, 'VALUES': true,
    'VARBINARY': true, 'VARCHAR': true, 'VARCHARACTER': true, 'VARYING': true, 'VIRTUAL': true,
    'WHEN': true, 'WHERE': true, 'WHILE': true, 'WINDOW': true, 'WITH': true, 'WRITE': true,
    'XOR': true, 'YEAR_MONTH': true, 'ZEROFILL': true,
  };

  // ALL, ANY and SOME after a comparison operator. The generic function rule parses them as a
  // function named with the keyword. MySQL takes one subquery as the argument, rejects <=> with
  // them, and rejects any of them after LIKE.
  function isBadQuantifiedOperand(node, op) {
    if (!node || node.type !== 'function' || !node.name || !Array.isArray(node.name.name) || node.name.name.length !== 1) return false
    const quantifier = String(node.name.name[0].value).toUpperCase()
    if (quantifier !== 'ALL' && quantifier !== 'ANY' && quantifier !== 'SOME') return false
    const args = node.args && node.args.value
    const singleSubquery = Array.isArray(args) && args.length === 1 && args[0] && args[0].ast !== undefined
    return op === '<=>' || op === 'LIKE' || !singleSubquery
  }

  // ANALYZE, CHECK, COALESCE, DISCARD, DROP, IMPORT and TRUNCATE PARTITION take no comma-joined
  // partner in MySQL 8.4, so a list that holds one of them must have a single item.
  function hasPartitionOperation(alters) {
    const operations = ['analyze', 'check', 'coalesce', 'discard', 'drop', 'import', 'truncate']
    return alters.some(a => a && a.resource === 'partition' && operations.includes(a.action))
  }

  const reservedFunctionName = {
    avg: true,
    sum: true,
    count: true,
    convert: true,
    json_arrayagg: true,
    json_objectagg: true,
    max: true,
    min: true,
    group_concat: true,
    std: true,
    variance: true,
    current_date: true,
    current_time: true,
    current_timestamp: true,
    current_user: true,
    user: true,
    session_user: true,
    system_user: true,
    // MySQL 8.4 has no PASSWORD() function. The name stays valid as a column
    // and in account statements (SET PASSWORD, ALTER USER ... PASSWORD EXPIRE).
    password: true,
  }

  // INTERVAL placement helpers. MySQL reads a bare INTERVAL expr unit only in
  // specific places (see additive_expr and date_interval_func_call).
  function isDateAddFuncName(name) {
    const base = name.name[name.name.length - 1].value
    return /^(DATE_ADD|DATE_SUB)$/i.test(base)
  }
  // A bare, unquoted CAST with no schema is the CAST keyword. It must take AS, so it is not a
  // generic function call. `cast`(...) and schema.cast(...) stay ordinary function names.
  function isBareCastName(name) {
    return !name.schema && name.name.length === 1 && name.name[0].type === 'default' && name.name[0].value.toUpperCase() === 'CAST'
  }
  function isDateArithFuncName(name) {
    const base = name.name[name.name.length - 1].value
    return /^(ADDDATE|SUBDATE)$/i.test(base)
  }
  // True when the expression's leftmost leaf is a bare INTERVAL.
  function startsWithInterval(e) {
    if (!e) return false
    if (e.type === 'interval') return true
    if (e.type === 'unary_expr') return startsWithInterval(e.expr)
    if (e.type === 'binary_expr' && !e.parentheses) return startsWithInterval(e.left)
    return false
  }
  // MySQL accepts a leading bare INTERVAL only as a run of `INTERVAL ... +`
  // operands that ends in a non-INTERVAL operand: `INTERVAL 1 DAY + INTERVAL 1 HOUR + NOW()`.
  // Every operator up to and including that operand must be `+`.
  function leadingIntervalChainValid(head, tail) {
    if (!startsWithInterval(head)) return true
    for (const item of tail) {
      if (item[1] !== '+') return false
      if (!startsWithInterval(item[3])) return true
    }
    return false
  }

  // Import common initializer functions (with location tracking) and variables
  @import 'common/initializer/functions-location.pegjs'
  @import 'common/initializer/variables.pegjs'

  // Add the tables inside an ODBC { OJ ... } escape to tableList, recursing into nested escapes
  // Add every table in a from-list to tableList. Parenthesized join groups
  // (`expr` array plus `joins` array) and ODBC escapes are walked recursively,
  // so tables in right-side, leftmost, and nested groups are included.
  // Items that are joined (have `join`) are read as `select`. Everything else uses `action`.
  function collectFromTables(items, set, action = 'select') {
    items.forEach(info => {
      const act = info.join ? 'select' : action
      if (Array.isArray(info.expr)) collectFromTables(info.expr, set, act)
      else if (info.table) set.add(`${act}::${info.db}::${info.table}`)
      if (Array.isArray(info.joins)) collectFromTables(info.joins, set, act)
    })
  }

  // Flatten a from-list or a bare leftmost group into its table entries
  function flattenFromItems(items, out = []) {
    items.forEach(info => {
      if (Array.isArray(info.expr)) flattenFromItems(info.expr, out)
      else out.push(info)
      if (Array.isArray(info.joins)) flattenFromItems(info.joins, out)
    })
    return out
  }

  // True when a table-reference item is a variable, or a grouped list or derived table holds one.
  function isVarTableItem(item) {
    if (item === null || typeof item !== 'object') return false
    if (item.type === 'var') return true
    if (Array.isArray(item.expr) && item.expr.some(isVarTableItem)) return true
    if (Array.isArray(item.joins) && item.joins.some(isVarTableItem)) return true
    return false
  }

  // True when a table-reference list anywhere in the tree (`from` or `joins`) holds a variable,
  // which MySQL rejects in a table-name slot. Variables in expressions are not table refs.
  function hasVarTableSlot(node) {
    if (node === null || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(hasVarTableSlot)
    for (const key of Object.keys(node)) {
      const value = node[key]
      if ((key === 'from' || key === 'joins') && Array.isArray(value) && value.some(isVarTableItem)) {
        return true
      }
      if (hasVarTableSlot(value)) return true
    }
    return false
  }

  // Record the table names and aliases of from-list items for column alias resolution
  function registerFromAliases(items) {
    items.forEach(tableInfo => {
      const { table, as } = tableInfo
      if (table) tableAlias[table] = table
      if (as) tableAlias[as] = table
      refreshColumnList(columnList)
    })
  }

  // Spatial data types, which may carry an SRID. Matches the dataType names from geometry_type.
  const SPATIAL_DATA_TYPES = {
    GEOMETRY: true, POINT: true, LINESTRING: true, POLYGON: true, MULTIPOINT: true,
    MULTILINESTRING: true, MULTIPOLYGON: true, GEOMETRYCOLLECTION: true,
  }
  function isSpatialDataType(d) {
    return !!d && typeof d.dataType === 'string' && SPATIAL_DATA_TYPES[d.dataType.toUpperCase()] === true
  }

  // Words MySQL 8.4 reserves (information_schema.KEYWORDS, RESERVED=1). MySQL rejects
  // one as the first qualifier before a backquoted part (`mod.`a``, 1064). GO and MINUS
  // are not in this set: MySQL accepts them there.
  const RESERVED_QUALIFIER_WORDS = new Set([
    'ACCESSIBLE', 'ADD', 'ALL', 'ALTER', 'ANALYZE', 'AND', 'AS', 'ASC',
    'ASENSITIVE', 'BEFORE', 'BETWEEN', 'BIGINT', 'BINARY', 'BLOB', 'BOTH', 'BY',
    'CALL', 'CASCADE', 'CASE', 'CHANGE', 'CHAR', 'CHARACTER', 'CHECK', 'COLLATE',
    'COLUMN', 'CONDITION', 'CONSTRAINT', 'CONTINUE', 'CONVERT', 'CREATE', 'CROSS', 'CUBE',
    'CUME_DIST', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'CURSOR', 'DATABASE', 'DATABASES',
    'DAY_HOUR', 'DAY_MICROSECOND', 'DAY_MINUTE', 'DAY_SECOND', 'DEC', 'DECIMAL', 'DECLARE', 'DEFAULT',
    'DELAYED', 'DELETE', 'DENSE_RANK', 'DESC', 'DESCRIBE', 'DETERMINISTIC', 'DISTINCT', 'DISTINCTROW',
    'DIV', 'DOUBLE', 'DROP', 'DUAL', 'EACH', 'ELSE', 'ELSEIF', 'EMPTY',
    'ENCLOSED', 'ESCAPED', 'EXCEPT', 'EXISTS', 'EXIT', 'EXPLAIN', 'FALSE', 'FETCH',
    'FIRST_VALUE', 'FLOAT', 'FLOAT4', 'FLOAT8', 'FOR', 'FORCE', 'FOREIGN', 'FROM',
    'FULLTEXT', 'FUNCTION', 'GENERATED', 'GET', 'GRANT', 'GROUP', 'GROUPING', 'GROUPS',
    'HAVING', 'HIGH_PRIORITY', 'HOUR_MICROSECOND', 'HOUR_MINUTE', 'HOUR_SECOND', 'IF', 'IGNORE', 'IN',
    'INDEX', 'INFILE', 'INNER', 'INOUT', 'INSENSITIVE', 'INSERT', 'INT', 'INT1',
    'INT2', 'INT3', 'INT4', 'INT8', 'INTEGER', 'INTERSECT', 'INTERVAL', 'INTO',
    'IO_AFTER_GTIDS', 'IO_BEFORE_GTIDS', 'IS', 'ITERATE', 'JOIN', 'JSON_TABLE', 'KEY', 'KEYS',
    'KILL', 'LAG', 'LAST_VALUE', 'LATERAL', 'LEAD', 'LEADING', 'LEAVE', 'LEFT',
    'LIKE', 'LIMIT', 'LINEAR', 'LINES', 'LOAD', 'LOCALTIME', 'LOCALTIMESTAMP', 'LOCK',
    'LONG', 'LONGBLOB', 'LONGTEXT', 'LOOP', 'LOW_PRIORITY', 'MATCH', 'MAXVALUE', 'MEDIUMBLOB',
    'MEDIUMINT', 'MEDIUMTEXT', 'MIDDLEINT', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'MOD', 'MODIFIES', 'NATURAL',
    'NO_WRITE_TO_BINLOG', 'NOT', 'NTH_VALUE', 'NTILE', 'NULL', 'NUMERIC', 'OF', 'ON',
    'OPTIMIZE', 'OPTIMIZER_COSTS', 'OPTION', 'OPTIONALLY', 'OR', 'ORDER', 'OUT', 'OUTER',
    'OUTFILE', 'OVER', 'PARTITION', 'PERCENT_RANK', 'PRECISION', 'PRIMARY', 'PROCEDURE', 'PURGE',
    'QUALIFY', 'RANGE', 'RANK', 'READ', 'READ_WRITE', 'READS', 'REAL', 'RECURSIVE',
    'REFERENCES', 'REGEXP', 'RELEASE', 'RENAME', 'REPEAT', 'REPLACE', 'REQUIRE', 'RESIGNAL',
    'RESTRICT', 'RETURN', 'REVOKE', 'RIGHT', 'RLIKE', 'ROW', 'ROW_NUMBER', 'ROWS',
    'SCHEMA', 'SCHEMAS', 'SECOND_MICROSECOND', 'SELECT', 'SENSITIVE', 'SEPARATOR', 'SET', 'SHOW',
    'SIGNAL', 'SMALLINT', 'SPATIAL', 'SPECIFIC', 'SQL', 'SQL_BIG_RESULT', 'SQL_CALC_FOUND_ROWS', 'SQL_SMALL_RESULT',
    'SQLEXCEPTION', 'SQLSTATE', 'SQLWARNING', 'SSL', 'STARTING', 'STORED', 'STRAIGHT_JOIN', 'SYSTEM',
    'TABLE', 'TABLESAMPLE', 'TERMINATED', 'THEN', 'TINYBLOB', 'TINYINT', 'TINYTEXT', 'TO',
    'TRAILING', 'TRIGGER', 'TRUE', 'UNDO', 'UNION', 'UNIQUE', 'UNLOCK', 'UNSIGNED',
    'UPDATE', 'USAGE', 'USE', 'USING', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP', 'VALUES',
    'VARBINARY', 'VARCHAR', 'VARCHARACTER', 'VARYING', 'VIRTUAL', 'WHEN', 'WHERE', 'WHILE',
    'WINDOW', 'WITH', 'WRITE', 'XOR', 'YEAR_MONTH', 'ZEROFILL',
  ])

  // A column named `*` can only come from a backtick-quoted name, because an unquoted * is never
  // a column_name. Column refs built here get quoted_star: true for that case so sqlify can write
  // it back with backticks. The wildcard column_ref nodes from column_list_item do not set it.
  function quotedStarFlag(col) {
    return col === '*' ? { quoted_star: true } : {}
  }

  // Shared optimizer hint reader, inlined from src/optimizer-hints.js by scripts/grammar.js.
  @inline 'src/optimizer-hints.js';

}

// MySQL has no GO statement separator (1064). GO stays available as an alias, as in
// `SELECT 1 GO`, so it is not handled here.
start
  = head:start_item __ {
    return head
  }

start_item
  = __ n:multiple_stmt {
    return n
  }

cmd_stmt
  = drop_stmt
  / create_stmt
  / truncate_stmt
  / optimize_stmt
  / rename_stmt
  / call_stmt
  / use_stmt
  / alter_stmt
  / set_stmt
  / lock_stmt
  / unlock_stmt
  / show_stmt
  / desc_stmt
  / grant_stmt
  / explain_stmt
  / transaction_stmt
  / load_data_stmt

create_stmt
  = create_table_stmt
  / create_trigger_stmt
  / create_index_stmt
  / create_db_stmt
  / create_view_stmt
  / create_user_stmt

alter_stmt
  = alter_table_stmt
  / alter_user_stmt

// ALTER USER: same tail as CREATE USER, but the BY auth clause also takes REPLACE and RETAIN CURRENT PASSWORD.
alter_user_auth_option
  = 'IDENTIFIED'i __ ap:('WITH'i __ ident)? __ 'BY'i __ 'RANDOM'i __ 'PASSWORD'i {
    return {
      keyword: ['identified', ap && ap[0].toLowerCase()].filter(v => v).join(' '),
      auth_plugin: ap && ap[2],
      value: { prefix: 'by', type: 'origin', value: 'random password' },
      replace: null,
      retain_current_password: null
    }
  }
  / 'IDENTIFIED'i __ ap:('WITH'i __ ident)? __ 'BY'i __ v:literal_string __ rep:('REPLACE'i __ literal_string)? __ r:retain_current_password? {
    v.prefix = 'by'
    return {
      keyword: ['identified', ap && ap[0].toLowerCase()].filter(v => v).join(' '),
      auth_plugin: ap && ap[2],
      value: v,
      replace: rep ? rep[2] : null,
      retain_current_password: r
    }
  }
  / auth_option
alter_user_auth_option_list
  = head:alter_user_auth_option_item tail:(__ COMMA __ alter_user_auth_option_item)* {
      return createList(head, tail)
    }
alter_user_auth_option_item
  = u:user_or_role __ ap:(alter_user_auth_option)? {
    return {
      user: u,
      auth_option: ap
    }
  }
alter_user_stmt
  = a:KW_ALTER __ k:KW_USER __ ife:if_exists? __ t:alter_user_auth_option_list __
  d:default_role? __ r:require_options? __ wr:with_resource_option? __ p:password_option_list? __
  l:user_lock_option? __ ca:user_comment_or_attribute? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: a.toLowerCase(),
        keyword: 'user',
        if_exists: ife,
        user: t,
        default_role: d,
        require: r,
        resource_options: wr,
        password_options: p,
        lock_option: l,
        comment: ca ? ca.comment : null,
        attribute: ca ? ca.attribute : null
      }
    }
  }

crud_stmt
  = set_op_stmt
  / table_stmt
  / values_stmt
  / update_stmt
  / replace_stmt
  / replace_insert_stmt
  / insert_no_columns_stmt
  / insert_into_set
  / delete_stmt
  / cmd_stmt
  / proc_stmts

// TABLE t is shorthand for SELECT * FROM t
// `ANY (TABLE t)`, `SOME (TABLE t)` and `ALL (TABLE t)` after a comparison operator. Built as the
// same function node that `ANY (SELECT ...)` gives, so the operand keeps the select shape.
quantified_table_func
  = q:('ANY'i / 'SOME'i / 'ALL'i) !ident_part __ LPAREN __ t:table_stmt __ RPAREN {
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: q.toUpperCase() }] },
      args: { type: 'expr_list', value: [{ ast: t.ast }] },
      over: null,
    };
  }

table_stmt
  = KW_TABLE __ t:table_name {
    if (t) tableList.add(`select::${t.db}::${t.table}`);
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        with: null,
        type: 'select',
        options: null,
        distinct: null,
        columns: [{ expr: { type: 'star', value: '*' }, as: null }],
        from: [{ db: t.db, table: t.table, as: null }],
        where: null,
        groupby: null,
        having: null,
        orderby: null,
        limit: null,
        into: { position: null },
        window: null,
        collate: null,
        locking_read: null,
      }
    };
  }

// VALUES ROW(...) as a standalone statement
values_stmt
  = v:value_clause {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: v,
    };
  }

multiple_stmt
  = head:crud_stmt tail:(__ SEMICOLON __ crud_stmt)* {
      const headAst = head && head.ast || head
      const cur = tail && tail.length && tail[0].length >= 4 ? [headAst] : headAst;
      for (let i = 0; i < tail.length; i++) {
        if(!tail[i][3] || tail[i][3].length === 0) continue;
        cur.push(tail[i][3] && tail[i][3].ast || tail[i][3]);
      }
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: cur
      }
    }

set_op
  = KW_UNION __ s:(KW_ALL / KW_DISTINCT)? {
    return s ? `union ${s.toLowerCase()}` : 'union'
  }
  / KW_MINUS { return 'minus' }
  / KW_INTERSECT { return 'intersect' }
  / KW_EXCEPT { return 'except' }

set_op_stmt
  = head:set_op_chain __ ob: order_by_clause? __ l:limit_clause? __ lr:locking_read? {
      // An unparenthesized last operand takes a trailing ORDER BY and LIMIT in select_stmt before this
      // rule runs. When the first operand is parenthesized, MySQL applies those clauses to the whole
      // union, so they move to the first node. The last operand keeps none of them.
      const last = head.last
      let orderby = ob
      let limit = l
      if (head.head.parentheses_symbol && last !== head.head && !last.parentheses_symbol && !last._close_parens) {
        orderby = last.orderby || orderby
        limit = last.limit || limit
        last.orderby = null
        last.limit = null
      }
      if(orderby) head.head._orderby = orderby
      if(limit) head.head._limit = limit
      if(lr) head.head._locking_read = lr
      // Nested query wrapper. The outer statement (multiple_stmt, start) supplies the table and column lists.
      return {
        ast: head.head
      }
    }

// A chain of set operations. Each operand is a select or a parenthesized chain.
// Group parentheses are recorded on the first and last node of the group, so the
// flat _next list keeps its shape and the stringifier can print the grouping.
set_op_chain
  = head:set_op_operand tail:(__ set_op __ set_op_rhs)* {
      // MySQL rejects an unparenthesized locking clause on an operand that is
      // followed by UNION/INTERSECT/EXCEPT. Only the last select of each operand
      // can hold one, and a parenthesized operand may.
      const operands = [head, ...tail.map(t => t[3])]
      for (let i = 0; i < operands.length - 1; i++) {
        const last = operands[i].last
        if (last.locking_read && !last.parentheses_symbol && !last._close_parens) {
          throw new Error('A locking clause cannot be used with a set operation operand')
        }
      }
      let cur = head.last
      for (let i = 0; i < tail.length; i++) {
        cur._next = tail[i][3].head
        cur.set_op = tail[i][1]
        cur = tail[i][3].last
      }
      return { head: head.head, last: cur }
    }

// A plain select keeps the select_stmt rule, which owns its own trailing clauses.
// A parenthesized chain is only tried when the select alternative does not match.
set_op_operand
  = LPAREN __ c:set_op_chain __ RPAREN &{ return c.head !== c.last } {
      c.head._open_parens = (c.head._open_parens || 0) + 1
      c.last._close_parens = (c.last._close_parens || 0) + 1
      return c
    }
  / s:select_stmt { return { head: s, last: s } }

set_op_rhs
  = LPAREN __ s:select_stmt __ RPAREN {
      s._open_parens = (s._open_parens || 0) + 1
      s._close_parens = (s._close_parens || 0) + 1
      return { head: s, last: s }
    }
  / set_op_operand

create_db_definition
  = head:create_option_character_set tail:(__ create_option_character_set)* {
    return createList(head, tail, 1)
  }

if_not_exists_stmt
  = 'IF'i __ KW_NOT __ KW_EXISTS {
    return 'IF NOT EXISTS'
  }

create_db_stmt
  = a:KW_CREATE __
    k:(KW_DATABASE / KW_SCHEMA) __
    ife:if_not_exists_stmt? __
    t:proc_func_name __
    c:create_db_definition? {
      const keyword = k.toLowerCase()
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a[0].toLowerCase(),
          keyword,
          if_not_exists:ife,
          [keyword]: { db: t.schema, schema: t.name },
          create_definitions: c,
        }
      }
    }

auth_option
  = 'IDENTIFIED' __ ap:('WITH'i __ ident)? __ 'BY'i __ 'RANDOM'i __ 'PASSWORD'i {
    const value = {
      prefix: 'by',
      type: 'origin',
      value: 'random password',
    }
    return {
      keyword: ['identified', ap && ap[0].toLowerCase()].filter(v => v).join(' '),
      auth_plugin: ap && ap[2],
      value
    }
  }
  / 'IDENTIFIED' __ ap:('WITH'i __ ident)? __ 'BY'i __ v:literal_string {
    v.prefix = 'by'
    return {
      keyword: ['identified', ap && ap[0].toLowerCase()].filter(v => v).join(' '),
      auth_plugin: ap && ap[2],
      value: v
    }
  }
  / 'IDENTIFIED' __ 'WITH'i __ ap:ident __ 'AS'i __ v:literal_string {
    v.prefix = 'as'
    return {
      keyword: 'identified with',
      auth_plugin: ap,
      value: v
    }
  }
user_auth_option
  = u:user_or_role __ ap:(auth_option)? {
    return {
      user: u,
      auth_option: ap
    }
  }
user_auth_option_list
  = head:user_auth_option tail:(__ COMMA __ user_auth_option)* {
      return createList(head, tail)
    }
default_role
  = KW_DEFAULT __ 'role'i __ r:user_or_role_list {
    return {
      keyword: 'default role',
      value: r
    }
  }
tls_origin
  = v:('NONE'i / 'SSL'i / 'X509'i) {
    return {
        type: 'origin',
        value: v.toUpperCase()
    }
  }
tls_option
  = k:('CIPHER'i  / 'ISSUER'i / 'SUBJECT'i) __ v:literal_string {
    v.prefix = k.toLowerCase()
    return v
  }
tls_option_list
  = head:tls_option tail:(__ MY_KW_AND? __ tls_option)* {
    let result = head
    for (const item of tail) {
      result = createBinaryExpr('AND', result, item[3])
    }
    return result
  }
require_options
  = 'REQUIRE'i __ t:(tls_origin / tls_option_list) {
    return {
      keyword: 'require',
      value: t
    }
  }

resource_option
  = k:('MAX_QUERIES_PER_HOUR'i / 'MAX_UPDATES_PER_HOUR'i / 'MAX_CONNECTIONS_PER_HOUR'i / 'MAX_USER_CONNECTIONS'i) __ v:literal_numeric {
    v.prefix = k.toLowerCase()
    return v
  }
with_resource_option
  = KW_WITH __ r:resource_option t:(__ resource_option)* {
    const resourceOptions = [r]
    if (t) {
      for (const item of t) {
        resourceOptions.push(item[1])
      }
    }
    return {
      keyword: 'with',
      value: resourceOptions
    }
  }
password_option
  = 'PASSWORD'i __ 'EXPIRE'i __ v:('DEFAULT'i / 'NEVER'i / password_interval_days) {
    return {
      keyword: 'password expire',
      value: typeof v === 'string' ? { type: 'origin', value: v } : v
    }
  }
  / 'PASSWORD'i __ 'EXPIRE'i !(__ ('DEFAULT'i / 'NEVER'i / 'INTERVAL'i)) {
    return {
      keyword: 'password expire',
      value: null
    }
  }
  / 'PASSWORD'i __ 'HISTORY'i __ v:('DEFAULT'i / literal_numeric) {
    return {
      keyword: 'password history',
      value:  typeof v === 'string' ? { type: 'origin', value: v } : v
    }
  }
  / 'PASSWORD'i __ 'REUSE' __ v:password_interval_days {
    return {
      keyword: 'password reuse',
      value: v
    }
  }
  / 'PASSWORD'i __ 'REQUIRE'i __ 'CURRENT'i __ v:('DEFAULT'i / 'OPTIONAL'i) {
    return {
      keyword: 'password require current',
      value: { type: 'origin', value: v }
    }
  }
  / 'FAILED_LOGIN_ATTEMPTS'i __ v:literal_numeric {
    return {
      keyword: 'failed_login_attempts',
      value: v
    }
  }
  / 'PASSWORD_LOCK_TIME'i __ v:(literal_numeric / 'UNBOUNDED'i) {
    return {
      keyword: 'password_lock_time',
      value: typeof v === 'string' ? { type: 'origin', value: v } : v
    }
  }

password_option_list
  = head:password_option tail:(__ password_option)* {
      return createList(head, tail, 1)
    }
user_lock_option
  = 'ACCOUNT'i __ v:('LOCK'i / 'UNLOCK'i) {
    const value = {
      type: 'origin',
      value: v.toLowerCase()
    }
    value.prefix = 'account'
    return value
  }
attribute
  = 'ATTRIBUTE'i __ v:literal_string {
    v.prefix = 'attribute'
    return v
  }
// MySQL accepts COMMENT or ATTRIBUTE in CREATE USER, but not both in either order
user_comment_or_attribute
  = c:keyword_comment {
    return { comment: c, attribute: null }
  }
  / a:attribute {
    return { comment: null, attribute: a }
  }
create_user_stmt
  = a:KW_CREATE __ k:KW_USER __ ife:if_not_exists_stmt? __ t:user_auth_option_list __
  d:default_role? __ r:require_options? __ wr:with_resource_option? __ p:password_option_list? __
  l:user_lock_option? __ ca:user_comment_or_attribute? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: a[0].toLowerCase(),
        keyword: 'user',
        if_not_exists: ife,
        user: t,
        default_role: d,
        require: r,
        resource_options: wr,
        password_options: p,
        lock_option: l,
        comment: ca ? ca.comment : null,
        attribute: ca ? ca.attribute : null
      }
    }
  }

view_with
  = KW_WITH __ c:("CASCADED"i / "LOCAL"i) __ "CHECK"i __ "OPTION" {
    return `with ${c.toLowerCase()} check option`
  }
  / KW_WITH __ "CHECK"i __ "OPTION" {
    return 'with check option'
  }

create_view_stmt
  = a:KW_CREATE __
  or:(MY_KW_OR __ KW_REPLACE)? __
  al:("ALGORITHM"i __ KW_ASSIGIN_EQUAL __ ("UNDEFINED"i / "MERGE"i / "TEMPTABLE"i))? __
  df:trigger_definer? __
  ss:("SQL"i __ "SECURITY"i __ ("DEFINER"i / "INVOKER"i))? __
  KW_VIEW __ v:table_name __ c:(LPAREN __ column_list __ RPAREN)? __
  KW_AS __ s:select_stmt_nake __
  w:view_with? {
    v.view = v.table
    delete v.table
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: a[0].toLowerCase(),
        keyword: 'view',
        replace: or && 'or replace',
        algorithm: al && al[4],
        definer: df,
        sql_security: ss && ss[4],
        columns: c && c[2],
        select: s,
        view: v,
        with: w,
      }
    }
  }

create_index_stmt
  = a:KW_CREATE __
  kw:(KW_UNIQUE / KW_FULLTEXT / KW_SPATIAL)? __
  t:KW_INDEX __
  n:ident __
  um:index_type? __
  on:KW_ON __
  ta:table_name __
  LPAREN __ cols:create_index_key_part_list __ RPAREN __
  io:(&{ return !(kw && kw.toUpperCase() === 'FULLTEXT') } o:index_options { return o } / &{ return kw && kw.toUpperCase() === 'FULLTEXT' } o:fulltext_index_options { return o })? __
  al:ALTER_ALGORITHM? __
  lo:ALTER_LOCK? __ {
    // MySQL 8.4 rejects USING on CREATE FULLTEXT INDEX and CREATE SPATIAL INDEX (1064).
    const fulltextOrSpatial = kw && (kw.toUpperCase() === 'FULLTEXT' || kw.toUpperCase() === 'SPATIAL')
    const trailingUsing = io && io.find(o => o.keyword === 'using')
    if (fulltextOrSpatial && (um || trailingUsing)) {
      error('USING is not allowed on ' + kw.toUpperCase() + ' indexes')
    }
    // MySQL accepts USING before ON or after the column list. Both positions set index_using.
    // A USING before ON takes precedence. The other one stays in index_options.
    let indexUsing = um
    let indexOptions = io
    if (trailingUsing && !um) {
      indexUsing = trailingUsing
      indexOptions = io.filter(o => o !== trailingUsing)
      if (indexOptions.length === 0) indexOptions = null
    }
    return {
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a[0].toLowerCase(),
          index_type: kw && kw.toLowerCase(),
          keyword: t.toLowerCase(),
          index: n,
          on_kw: on[0].toLowerCase(),
          table: ta,
          index_columns: cols,
          index_using: indexUsing,
          index_options: indexOptions,
          algorithm_option: al,
          lock_option: lo,
        }
    }
  }

create_table_stmt
  = a:KW_CREATE __
    tp:KW_TEMPORARY? __
    KW_TABLE __
    ife:if_not_exists_stmt? __
    t:table_name __
    lt:create_like_table {
      if(t) tableList.add(`create::${t.db}::${t.table}`)
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a[0].toLowerCase(),
          keyword: 'table',
          temporary: tp && tp[0].toLowerCase(),
          if_not_exists: ife,
          table: [t],
          like: lt
        }
      }
    }
  / a:KW_CREATE __
    tp:KW_TEMPORARY? __
    KW_TABLE __
    ife:if_not_exists_stmt? __
    t:table_name __
    c:create_table_definition? __
    to:table_options? __
    pb:table_partition_by? __
    ir:(KW_IGNORE / KW_REPLACE)? __
    as:KW_AS? __
    qe:set_op_stmt?
    &{ return qe || (!ir && !as) } {
      if(t) tableList.add(`create::${t.db}::${t.table}`)
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a[0].toLowerCase(),
          keyword: 'table',
          temporary: tp && tp[0].toLowerCase(),
          if_not_exists: ife,
          table: [t],
          ignore_replace: ir && ir[0].toLowerCase(),
          as: as && as[0].toLowerCase(),
          query_expr: qe && qe.ast,
          create_definitions: c,
          table_options: to,
          ...(pb ? { partition_by: pb } : {}),
        }
      }
    }


create_like_table_simple
  = MY_KW_LIKE __ t: table_ref_list {
    return {
      type: 'like',
      table: t
    }
  }

create_like_table
  = create_like_table_simple
  / LPAREN __ e:create_like_table  __ RPAREN {
      e.parentheses = true;
      return e;
  }

create_table_definition
  = LPAREN __ head:create_definition tail:(__ COMMA __ create_definition)* __ RPAREN {
      return createList(head, tail);
    }

create_definition
  = create_constraint_definition
  / create_column_definition
  / create_index_definition
  / create_fulltext_spatial_index_definition

column_definition_opt
  = n:(literal_not_null / literal_null) {
    if (n && !n.value) n.value = 'null'
    return { nullable: n }
  }
  / d:default_expr {
    return { default_val: d }
  }
  / u:on_update_current_timestamp {
    return { on_update: u }
  }
  / a:('AUTO_INCREMENT'i) {
    return { auto_increment: a.toLowerCase() }
  }
  / v:('VISIBLE'i / 'INVISIBLE'i) {
    return { visibility: v.toUpperCase() }
  }
  / 'UNIQUE'i __ k:('KEY'i)? {
    const sql = ['unique']
    if (k) sql.push(k)
    return { unique: sql.join(' ').toLowerCase('') }
  }
  / p:('PRIMARY'i)? __ 'KEY'i {
    const sql = []
    if (p) sql.push('primary')
    sql.push('key')
    return { primary_key: sql.join(' ').toLowerCase('') }
  }
  / co:keyword_comment {
    return { comment: co }
  }
  / ca:column_collate_expr {
    return { collate: ca }
  }
  / cf:column_format {
    return { column_format: cf }
  }
  / s:storage {
    return { storage: s }
  }
  / re:reference_definition {
    return { reference_definition: re }
  }
  / ck:check_constraint_definition {
    return { check: ck }
  }
  / t:create_option_character_set_kw __ v:ident_without_kw_type {
    // MySQL 8.4 rejects CHARACTER SET = x inside a column definition (1064).
    return { character_set: { type: t, value: v, symbol: null }}
  }
  / g:generated {
    return { generated: g }
  }
  / s:column_srid {
    return { srid: s }
  }

// MySQL specific: SRID is valid only on a spatial column. create_column_definition rejects it on
// other types (MySQL error 1221), so the spatial check is done there.
column_srid
  = 'SRID'i __ n:[0-9]+ !ident_part {
    return parseInt(n.join(''), 10)
  }

column_definition_opt_list
  = head:column_definition_opt __ tail:(__ column_definition_opt)* {
    let opt = head
    let afterReference = !!head.reference_definition
    for (let i = 0; i < tail.length; i++) {
      const next = tail[i][1]
      // MySQL 8.4 accepts no column option after an inline REFERENCES clause (1064). Its ON
      // DELETE and ON UPDATE actions belong to reference_definition, so nothing else may follow.
      if (afterReference) error('column option is not allowed after REFERENCES')
      if (next.reference_definition) afterReference = true
      opt = { ...opt, ...next }
    }
    return opt
  }

create_column_definition_list
  = head:create_column_definition tail:(__ COMMA __ create_column_definition)* {
    return createList(head, tail)
  }

create_column_definition
  = c:column_ref __
    d:data_type __
    cdo:column_definition_opt_list? &{
      // MySQL rejects SRID on a non-spatial column (error 1221).
      return !(cdo && cdo.srid !== undefined) || isSpatialDataType(d)
    } {
      columnList.add(`create::${c.table}::${c.column}`)
      return {
        column: c,
        definition: d,
        resource: 'column',
        ...(cdo || {})
      }
    }

trigger_definer
  =  'DEFINER'i __ KW_ASSIGIN_EQUAL __ u:(backticks_quoted_ident / literal_string) __ '@' __ h:(backticks_quoted_ident / literal_string) {
    const left = { type: 'origin', value: 'definer' }
    const operator = '='
    const right = createBinaryExpr('@', u, h)
    return createBinaryExpr(operator, left, right)
  }
  / 'DEFINER'i __ KW_ASSIGIN_EQUAL __ KW_CURRENT_USER __ LPAREN __ RPAREN {
    const left = { type: 'origin', value: 'definer' }
    const operator = '='
    const right = {
      type: 'function',
      name: { name: [{ type: 'default', value: 'current_user' }] },
      args:{ type: 'expr_list', value: [] },
    }
    return createBinaryExpr(operator, left, right)
  }
  / 'DEFINER'i __ KW_ASSIGIN_EQUAL __ KW_CURRENT_USER  {
    const left = { type: 'origin', value: 'definer' }
    const operator = '='
    const right = {
      type: 'function',
      name: { name: [{ type: 'default', value: 'current_user' }] },
      args:{ type: 'expr_list', value: [] },
    }
    return createBinaryExpr(operator, left, right)
  }
trigger_time
  = 'BEFORE'i /  'AFTER'i
trigger_event
  = kw:(KW_INSERT / KW_UPDATE / KW_DELETE) {
    return {
      keyword: kw[0].toLowerCase(),
    }
  }
trigger_for_row
  = kw:'FOR'i __ e:'EACH'i __ ob:'ROW'i {
    return {
      keyword: `${kw.toLowerCase()} ${e.toLowerCase()}`,
      args: ob.toLowerCase()
    }
  }
trigger_order
  = f:('FOLLOWS'i / 'PRECEDES'i) __ t:ident {
    return {
      keyword: f,
      trigger: t
    }
  }
trigger_body
  = KW_SET __ s:set_list {
    return {
      type: 'set',
      expr: s,
    }
  }

create_trigger_stmt
  = a:KW_CREATE __
    df:trigger_definer? __
    KW_TRIGGER __
    ife:if_not_exists_stmt? __
    t:table_name __
    tt:trigger_time __
    te:trigger_event __
    KW_ON __ tb:table_name __ fe:trigger_for_row __
    tr:trigger_order? __
    tbo:trigger_body {
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a[0].toLowerCase(),
          definer: df,
          keyword: 'trigger',
          for_each: fe,
          if_not_exists: ife,
          trigger: t,
          time: tt,
          events: [te],
          order: tr,
          table: tb,
          execute: tbo,
        }
      }
    }

collate_expr
  = KW_COLLATE __ ca:ident {
    return {
      type: 'collate',
      keyword: 'collate',
      collate: {
        name: ca,
        symbol: null,
      }
    }
  }

// Column-level COLLATE takes no "=" (MySQL 8.4 rejects COLLATE = x in a column definition).
// MySQL specific: binary is a reserved word, yet MySQL accepts it as a column collation.
column_collate_expr
  = KW_COLLATE __ ca:(ident / 'binary'i) {
    return {
      type: 'collate',
      keyword: 'collate',
      collate: {
        name: ca,
        symbol: null,
      }
    }
  }

column_format
  = k:'COLUMN_FORMAT'i __ f:('FIXED'i / 'DYNAMIC'i / 'DEFAULT'i) {
    return {
      type: 'column_format',
      value: f.toLowerCase()
    }
  }
storage
  = k:'STORAGE'i __ s:('DISK'i / 'MEMORY'i) {
    return {
      type: 'storage',
      value: s.toLowerCase()
    }
  }
default_expr
  = KW_DEFAULT __ ce:expr {
    return {
      type: 'default',
      value: ce
    }
  }

generated_always
  = ga:('GENERATED'i __ 'ALWAYS'i) {
    return ga.join('').toLowerCase()
  }

generated
  = gn:(generated_always? __ 'AS'i) __ LPAREN __ expr:(literal / expr) __ RPAREN __ st:('STORED'i / 'VIRTUAL'i)* {
      return {
        type: 'generated',
        expr: expr,
        value: gn.filter(s => typeof s === 'string').join(' ').toLowerCase(),
        storage_type: st && st[0] && st[0].toLowerCase()
      }
    }

drop_index_opt
  = head:(ALTER_ALGORITHM / ALTER_LOCK) tail:(__ (ALTER_ALGORITHM / ALTER_LOCK))* {
    return createList(head, tail, 1)
  }
if_exists
  = 'if'i __ 'exists'i {
    return 'if exists'
  }

drop_stmt
  = a:KW_DROP __
    tmp:(KW_TEMPORARY __)?
    r:KW_TABLE __
    ife: if_exists? __
    t:table_ref_list __
    rc:(KW_RESTRICT / KW_CASCADE)? {
      if(t) t.forEach(tt => tableList.add(`${a}::${tt.db}::${tt.table}`));
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: r.toLowerCase(),
          prefix: ife,
          name: t,
          temporary: tmp ? 'temporary' : undefined,
          suffix: rc ? [{ type: 'origin', value: rc.toLowerCase() }] : undefined,
        }
      };
    }
  / a:KW_DROP __
    r:KW_VIEW __
    ife:if_exists? __
    t:table_ref_list __
    op:view_options? {
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: r.toLowerCase(),
          prefix: ife,
          name: t,
          options: op && [{ type: 'origin', value: op }],
        }
      };
    }
  / a:KW_DROP __
    r:KW_INDEX __
    i:column_ref __
    KW_ON __
    t:table_name __
    op:drop_index_opt? __ {
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: r.toLowerCase(),
          name: i,
          table: t,
          options: op
        }
      };
    }
  / a:KW_DROP __
    r:(KW_DATABASE / KW_SCHEMA) __
    ife:if_exists? __
    t:(ident_name / quoted_ident) {
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: r.toLowerCase(),
          prefix: ife,
          name: t
        }
      };
    }
  / a:KW_DROP __
    r:KW_TRIGGER __
    ife:if_exists? __
    t:table_base {
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: r.toLowerCase(),
          prefix: ife,
          name: [{
            schema: t.db,
            trigger: t.table
          }]
        }
      };
    }

truncate_stmt
  = a:KW_TRUNCATE  __
    kw:KW_TABLE? __
    t:table_ref_list {
      if(t) t.forEach(tt => tableList.add(`${a}::${tt.db}::${tt.table}`));
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: a.toLowerCase(),
          keyword: kw && kw.toLowerCase() || 'table',
          name: t
        }
      };
    }

optimize_stmt
  = 'OPTIMIZE'i !ident_start __ m:(k:('NO_WRITE_TO_BINLOG'i / KW_LOCAL) !ident_start __ { return k.toLowerCase() })? KW_TABLE __ t:table_name_list {
      t.forEach(tt => tableList.add(`optimize::${tt.db}::${tt.table}`));
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'optimize',
          modifier: m,
          tables: t
        }
      };
    }

table_name_list
  = head:table_name tail:(__ COMMA __ table_name)* {
    return createList(head, tail);
  }

use_stmt
  = KW_USE  __
    d:(unquoted_ident / backticks_quoted_ident_value) {
      tableList.add(`use::${d}::null`);
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'use',
          db: d
        }
      };
    }

alter_table_stmt
  = KW_ALTER  __
    KW_TABLE __
    t:table_name __
    e:alter_action_list {
      tableList.add(`alter::${t.db}::${t.table}`)
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'alter',
          keyword: 'table',
          table: [t],
          expr: e
        }
      };
    }
alter_column_suffix
  = k:"first"i {
      return { keyword: k };
    }
  / k:"after"i __ i:column_ref {
      return { keyword: k, expr: i };
    }
// MySQL specific: a table option may follow the previous action with spaces only, e.g.
// ENGINE = InnoDB AUTO_INCREMENT = 10. Any other action needs a comma before it.
// MySQL specific: after any action, a comma may join another action. A space may join only a
// table option, and only when a table option is already the previous item. For example,
// ENGINE = InnoDB AUTO_INCREMENT = 10 is valid, but CONVERT TO CHARSET x ENGINE = InnoDB is not.
alter_action_list
  = head:alter_table_option tail:(___ o:alter_table_option { return [null, null, null, o] })* rest:(__ COMMA __ g:alter_action_group { return g })* &{ return rest.length === 0 || !hasPartitionOperation(rest.flat().map(i => i[3])) } {
      return createList(head, [...tail, ...rest.flat()]);
    }
  / head:alter_action tail:(__ COMMA __ g:alter_action_group { return g })* &{ return tail.length === 0 || !hasPartitionOperation([head, ...tail.flat().map(i => i[3])]) } {
      return createList(head, tail.flat());
    }

// One comma-joined item. A table option may be followed by more table options with spaces only,
// as in ENGINE=InnoDB CHARSET=utf8mb4 COLLATE utf8mb4_bin. Other actions take no such suffix.
alter_action_group
  = t:alter_table_option tail:(___ o:alter_table_option { return [null, null, null, o] })* { return [[null, null, null, t], ...tail] }
  / a:alter_action { return [[null, null, null, a]] }

alter_table_option
  = t:table_option {
    t.resource = t.keyword
    t[t.keyword] = t.value
    delete t.value
    return {
      type: 'alter',
      ...t,
    }
  }

alter_action
  = ALTER_ADD_CHECK_ENFORCED
  / ALTER_ADD_CONSTRAINT
  / ALTER_DROP_CONSTRAINT
  / ALTER_DROP_KEY_INDEX
  / ALTER_ENFORCED_CONSTRAINT
  / ALTER_ADD_COLUMN
  / ALTER_DROP_COLUMN
  / ALTER_MODIFY_COLUMN
  / ALTER_ADD_INDEX_OR_KEY
  / ALTER_ADD_FULLETXT_SPARITAL_INDEX
  / ALTER_RENAME_COLUMN
  / ALTER_RENAME_INDEX
  / ALTER_RENAME_TABLE
  / ALTER_ALGORITHM
  / ALTER_LOCK
  / ALTER_CHANGE_COLUMN
  / ALTER_TABLESPACE
  / ALTER_PARTITION_BY
  / ALTER_REMOVE_PARTITIONING
  / ALTER_REORGANIZE_PARTITION
  / ALTER_EXCHANGE_PARTITION
  / ALTER_ADD_PARTITION_COUNT
  / ALTER_COALESCE_PARTITION
  / ALTER_OPERATE_PARTITION
  / ALTER_COLUMN_VISIBILITY
  / ALTER_COLUMN_DEFAULT
  / ALTER_INDEX_VISIBILITY
  / ALTER_CONVERT_CHARSET
  / ALTER_ORDER_BY
  / ALTER_FORCE
  / ALTER_KEYS_SWITCH
  / t:table_option {
    t.resource = t.keyword
    t[t.keyword] = t.value
    delete t.value
    return {
      type: 'alter',
      ...t,
    }
  }

// ADD PARTITION names are always {type:'default', value}, quoted or not.
partition_add_name
  = n:ident_without_kw { return { type: 'default', value: n } }

// ADD PARTITION bound: same syntax as RANGE COLUMNS bounds, so tuples such as (20, 20)
// and ((20), (20)) parse here. Whether a tuple fits the table is left to MySQL.
alter_table_add_partition_bound
  = partition_columns_less_than_value

alter_table_add_partition
  = KW_PARTITION __ n:partition_add_name __ KW_VALUES __ 'LESS'i __ 'THAN'i __ v:alter_table_add_partition_bound {
    return { name: n, value: v }
  }

alter_table_add_partition_list
  = head:alter_table_add_partition tail:(__ COMMA __ alter_table_add_partition)* {
    return createList(head, tail)
  }

// MySQL: PARTITION BY HASH (cols) [PARTITIONS n] or PARTITION BY RANGE (cols) (definitions).
// Shared by CREATE TABLE and ALTER TABLE ... PARTITION BY.
table_partition_by
  = KW_PARTITION __ KW_BY __ 'LINEAR'i !ident_part __ 'HASH'i __ LPAREN __ c:column_ref_list __ RPAREN __ n:partitions_count? {
      return { type: 'partition by', method: 'linear hash', columns: c, count: n }
    }
  / KW_PARTITION __ KW_BY __ 'HASH'i __ LPAREN __ c:column_ref_list __ RPAREN __ n:partitions_count? {
      return { type: 'partition by', method: 'hash', columns: c, count: n }
    }
  / KW_PARTITION __ KW_BY __ 'LINEAR'i !ident_part __ 'KEY'i __ LPAREN __ c:column_ref_list __ RPAREN __ n:partitions_count? {
      return { type: 'partition by', method: 'linear key', columns: c, count: n }
    }
  / KW_PARTITION __ KW_BY __ 'KEY'i __ LPAREN __ c:column_ref_list __ RPAREN __ n:partitions_count? {
      return { type: 'partition by', method: 'key', columns: c, count: n }
    }
  / KW_PARTITION __ KW_BY __ 'RANGE'i __ 'COLUMNS'i !ident_part __ LPAREN __ c:column_ref_list __ RPAREN __ d:partition_columns_definition_group? {
      return { type: 'partition by', method: 'range', columns_keyword: true, columns: c, definitions: d || [] }
    }
  / KW_PARTITION __ KW_BY __ 'RANGE'i __ LPAREN __ c:column_ref_list __ RPAREN __ d:partition_columns_definition_group? {
      return { type: 'partition by', method: 'range', columns_keyword: false, columns: c, definitions: d || [] }
    }
  / KW_PARTITION __ KW_BY __ 'LIST'i __ 'COLUMNS'i !ident_part __ LPAREN __ c:column_ref_list __ RPAREN __ d:partition_columns_in_definition_group? {
      return { type: 'partition by', method: 'list', columns_keyword: true, columns: c, definitions: d || [] }
    }
  / KW_PARTITION __ KW_BY __ 'LIST'i __ LPAREN __ c:column_ref_list __ RPAREN __ d:partition_columns_in_definition_group? {
      return { type: 'partition by', method: 'list', columns_keyword: false, columns: c, definitions: d || [] }
    }

// The parenthesized partition list after PARTITION BY. MySQL reports a missing list as a
// semantic error (1492), so the list is optional here. An empty "()" is still a syntax error.
partition_columns_definition_group
  = LPAREN __ d:partition_columns_definition_list __ RPAREN { return d }

partition_columns_in_definition_group
  = LPAREN __ d:partition_columns_in_definition_list __ RPAREN { return d }

partitions_count
  = 'PARTITIONS'i !ident_part __ n:literal_numeric { return n.value }

// PARTITION name VALUES LESS THAN (n) or PARTITION name VALUES LESS THAN MAXVALUE
partition_definition
  = KW_PARTITION __ n:ident_without_kw __ KW_VALUES __ 'LESS'i __ 'THAN'i __ v:partition_less_than_value {
      return { name: n, value: v }
    }

partition_less_than_value
  = LPAREN __ 'MAXVALUE'i !ident_part __ RPAREN {
      return { type: 'less than', expr: { type: 'origin', value: 'MAXVALUE' }, parentheses: true }
    }
  / 'MAXVALUE'i !ident_part {
      return { type: 'less than', expr: { type: 'origin', value: 'MAXVALUE' }, parentheses: false }
    }
  / LPAREN __ v:literal_numeric __ RPAREN {
      return { type: 'less than', expr: v, parentheses: true }
    }

partition_definition_list
  = head:partition_definition tail:(__ COMMA __ partition_definition)* {
    return createList(head, tail)
  }

// Bound for RANGE COLUMNS: MAXVALUE, one value, or a tuple with one value per column.
// Values may be quoted strings or date/time literals, as well as numbers.
partition_columns_bound_item
  = 'MAXVALUE'i !ident_part { return { type: 'origin', value: 'MAXVALUE' } }
  / partition_columns_bound_value

// A non-MAXVALUE value, or a parenthesized group of them. Extra parentheses around one value
// unwrap to that value, e.g. ((10)) is 10. Groups nest, e.g. ((10), 10) or ((10, 10)), which MySQL
// reports as semantic errors, so they parse here and the engine decides. MAXVALUE is a syntax
// error inside parentheses (1064), so it is only handled by partition_columns_bound_item.
partition_columns_bound_value
  = LPAREN __ head:partition_columns_bound_value tail:(__ COMMA __ partition_columns_bound_value)* __ RPAREN {
      const items = createList(head, tail)
      return items.length === 1 ? items[0] : { type: 'expr_list', value: items, parentheses: true }
    }
  / literal_datetime
  / literal_string
  / literal_numeric

partition_columns_less_than_value
  = LPAREN __ l:partition_columns_bound_item tail:(__ COMMA __ partition_columns_bound_item)* __ RPAREN {
      const items = createList(l, tail)
      return { type: 'less than', expr: items.length === 1 ? items[0] : { type: 'expr_list', value: items, parentheses: true }, parentheses: true }
    }
  / 'MAXVALUE'i !ident_part {
      return { type: 'less than', expr: { type: 'origin', value: 'MAXVALUE' }, parentheses: false }
    }

partition_columns_definition
  = KW_PARTITION __ n:ident_without_kw __ KW_VALUES __ 'LESS'i __ 'THAN'i __ v:partition_columns_less_than_value {
      return { name: n, value: v }
    }

partition_columns_definition_list
  = head:partition_columns_definition tail:(__ COMMA __ partition_columns_definition)* {
    return createList(head, tail)
  }

// LIST COLUMNS values: each entry is a single literal or a parenthesized tuple. Tuples may nest,
// e.g. ((1)) or ((1, 2)), which MySQL reports as semantic errors, so they parse here.
partition_columns_in_value
  = LPAREN __ head:partition_columns_in_item tail:(__ COMMA __ partition_columns_in_item)* __ RPAREN {
      return { type: 'expr_list', value: createList(head, tail), parentheses: true }
    }
  / partition_columns_in_item

partition_columns_in_item
  = partition_columns_bound_value
  / literal

partition_columns_in_list
  = head:partition_columns_in_value tail:(__ COMMA __ partition_columns_in_value)* {
    return createList(head, tail)
  }

partition_columns_in_definition
  = KW_PARTITION __ n:ident_without_kw __ KW_VALUES __ 'IN'i __ LPAREN __ v:partition_columns_in_list __ RPAREN {
      return { name: n, value: { type: 'in', expr: { type: 'expr_list', value: v, parentheses: true } } }
    }

partition_columns_in_definition_list
  = head:partition_columns_in_definition tail:(__ COMMA __ partition_columns_in_definition)* {
    return createList(head, tail)
  }

ident_without_kw_list
  = head:ident_without_kw tail:(__ COMMA __ ident_without_kw)* {
    return createList(head, tail)
  }

ALTER_REMOVE_PARTITIONING
  = 'REMOVE'i !ident_part __ 'PARTITIONING'i !ident_part {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'remove partitioning',
        keyword: 'PARTITIONING',
      }
    }

ALTER_REORGANIZE_PARTITION
  = 'REORGANIZE'i !ident_part __ KW_PARTITION __ names:ident_without_kw_list __ KW_INTO __ LPAREN __ defs:partition_definition_list __ RPAREN {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'reorganize',
        keyword: 'PARTITION',
        names,
        partitions: defs,
      }
    }

ALTER_EXCHANGE_PARTITION
  = 'EXCHANGE'i !ident_part __ KW_PARTITION __ n:ident_without_kw __ KW_WITH __ KW_TABLE __ t:table_name v:(__ alter_validation)? {
      const expr = {
        type: 'alter',
        resource: 'partition',
        action: 'exchange',
        keyword: 'PARTITION',
        names: [n],
        table: t,
      }
      if (v) expr.validation = v[1]
      return expr
    }

// ADD PARTITION PARTITIONS n (HASH tables). The list form is ALTER_OPERATE_PARTITION.
ALTER_ADD_PARTITION_COUNT
  = KW_ADD __ KW_PARTITION __ c:partitions_count {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'add',
        keyword: 'PARTITION',
        count: c,
      }
    }

ALTER_PARTITION_BY
  = p:table_partition_by {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'partition by',
        keyword: 'PARTITION',
        partition_by: p,
      }
    }

// A partition name in an ALTER PARTITION list. ALL is not a name. Quoted names are
// normalized to the same default item as plain names, so every name has one shape.
alter_partition_name
  = !('ALL'i !ident_part) n:ident_without_kw_type {
      return { type: 'default', value: n.value }
    }

alter_partition_name_list
  = head:alter_partition_name tail:(__ COMMA __ alter_partition_name)* {
    return createList(head, tail)
  }

// ANALYZE, CHECK and TRUNCATE accept ALL in place of a name list.
alter_partition_name_or_all
  = 'ALL'i !ident_part { return [{ type: 'all', value: 'ALL' }] }
  / alter_partition_name_list

// MySQL 8.4: ALTER TABLE t COALESCE PARTITION n (HASH tables). The count is a plain integer.
ALTER_COALESCE_PARTITION
  = 'COALESCE'i !ident_part __ KW_PARTITION __ n:$[0-9]+ {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'coalesce',
        keyword: 'PARTITION',
        count: Number(n),
      }
    }

ALTER_OPERATE_PARTITION
  = 'DROP'i !ident_part __ KW_PARTITION __ t:alter_partition_name_list {
      return {
        type: 'alter',
        resource: 'partition',
        action: 'drop',
        keyword: 'PARTITION',
        partitions: t,
      }
    }
  / a:('TRUNCATE'i / 'ANALYZE'i / 'CHECK'i / 'OPTIMIZE'i / 'REBUILD'i / 'REPAIR'i) !ident_part __ KW_PARTITION __ t:alter_partition_name_or_all {
      return {
        type: 'alter',
        resource: 'partition',
        action: a.toLowerCase(),
        keyword: 'PARTITION',
        partitions: t,
      }
    }
  // DISCARD and IMPORT need the TABLESPACE keyword in MySQL 8.4.
  / a:('DISCARD'i / 'IMPORT'i) !ident_part __ KW_PARTITION __ t:alter_partition_name_or_all __ 'TABLESPACE'i !ident_part {
      return {
        type: 'alter',
        resource: 'partition',
        action: a.toLowerCase(),
        keyword: 'PARTITION',
        partitions: t,
        suffix: { keyword: 'TABLESPACE' },
      }
    }
  / KW_ADD __ kc:KW_PARTITION __ LPAREN __ e:alter_table_add_partition_list  __ RPAREN {
    const expr = {
        action: 'add',
        keyword: kc,
        resource: 'partition',
        type: 'alter',
        partitions: e,
      }
      return expr
  }

// MySQL 8.4: ALTER [COLUMN] col SET {VISIBLE | INVISIBLE}
ALTER_COLUMN_VISIBILITY
  = KW_ALTER __ KW_COLUMN_WORD __ c:column_ref __ KW_SET __ v:('VISIBLE'i / 'INVISIBLE'i) {
    return {
      action: 'set visibility',
      column: c,
      keyword: 'column',
      resource: 'column',
      type: 'alter',
      visibility: v.toUpperCase(),
    }
  }

// MySQL specific: the COLUMN keyword is optional in ALTER [COLUMN] col SET DEFAULT / DROP DEFAULT.
ALTER_COLUMN_DEFAULT
  = KW_ALTER __ (KW_COLUMN_WORD __)? c:column_ref __ KW_SET __ KW_DEFAULT __ v:expr {
    return {
      action: 'set default',
      column: c,
      keyword: 'column',
      resource: 'column',
      type: 'alter',
      default: v,
    }
  }
  / KW_ALTER __ (KW_COLUMN_WORD __)? c:column_ref __ KW_DROP __ KW_DEFAULT {
    return {
      action: 'drop default',
      column: c,
      keyword: 'column',
      resource: 'column',
      type: 'alter',
    }
  }

ALTER_INDEX_VISIBILITY
  = KW_ALTER __ KW_INDEX __ i:ident __ v:('VISIBLE'i / 'INVISIBLE'i) {
    return {
      action: 'alter index',
      keyword: 'index',
      index: i,
      resource: 'index',
      type: 'alter',
      visibility: v.toUpperCase(),
    }
  }

// MySQL specific: CONVERT TO CHARSET x and CONVERT TO CHARACTER SET x are both accepted, with
// an optional space-separated COLLATE and no '='. The value may be DEFAULT, which the charset
// options reject.
ALTER_CONVERT_CHARSET
  = KW_CONVERT __ KW_TO __ (KW_CHARACTER __ KW_SET / 'CHARSET'i) __ cs:convert_charset_value co:(__ KW_COLLATE __ v:mysql_charset_value { return v.value })? {
    const result = {
      action: 'convert',
      keyword: 'charset',
      resource: 'charset',
      type: 'alter',
      charset: cs,
    }
    if (co) result.collate = co
    return result
  }

convert_charset_value
  = 'DEFAULT'i !ident_part { return 'DEFAULT' }
  / v:mysql_charset_value { return v.value }

ALTER_ORDER_BY
  = KW_ORDER __ KW_BY __ l:order_by_list {
    return {
      action: 'order by',
      resource: 'order',
      type: 'alter',
      orderby: l,
    }
  }

ALTER_FORCE
  = KW_FORCE {
    return {
      action: 'force',
      resource: 'force',
      type: 'alter',
    }
  }

ALTER_KEYS_SWITCH
  = a:('DISABLE'i / 'ENABLE'i) __ KW_KEYS {
    return {
      action: a.toLowerCase(),
      resource: 'keys',
      type: 'alter',
    }
  }

ALTER_ADD_COLUMN
  = KW_ADD __ KW_COLUMN_WORD __ LPAREN __ cds:create_column_definition_list __ RPAREN {
    return {
      action: 'add',
      keyword: 'column',
      resource: 'column',
      type: 'alter',
      columns: cds,
    }
  }
  / KW_ADD __ LPAREN __ cds:create_column_definition_list __ RPAREN {
    return {
      action: 'add',
      resource: 'column',
      type: 'alter',
      columns: cds,
    }
  }
  / KW_ADD __
    kc:KW_COLUMN_WORD __
    cd:create_column_definition __ af:alter_column_suffix? __ COMMA __ vl:alter_validation {
      return {
        action: 'add',
        ...cd,
        keyword: kc,
        suffix: af,
        validation: vl,
        resource: 'column',
        type: 'alter',
      }
    }
  / KW_ADD __
    cd:create_column_definition __ af:alter_column_suffix? __ COMMA __ vl:alter_validation {
      return {
        action: 'add',
        ...cd,
        suffix: af,
        validation: vl,
        resource: 'column',
        type: 'alter',
      }
    }
  / KW_ADD __
    kc:KW_COLUMN_WORD __
    cd:create_column_definition __ af:alter_column_suffix? {
      return {
        action: 'add',
        ...cd,
        keyword: kc,
        suffix: af,
        resource: 'column',
        type: 'alter',
      }
    }
  / KW_ADD __
    cd:create_column_definition __ af:alter_column_suffix? {
      return {
        action: 'add',
        ...cd,
        suffix: af,
        resource: 'column',
        type: 'alter',
      }
    }

// MySQL specific: WITH or WITHOUT VALIDATION, joined to a single ADD COLUMN by a comma.
alter_validation
  = k:('WITHOUT'i / 'WITH'i) __ 'VALIDATION'i !ident_part {
    return k.toUpperCase() + ' VALIDATION'
  }

ALTER_MODIFY_COLUMN
  = KW_MODIFY __
    kc:KW_COLUMN_WORD? __
    cd:create_column_definition __ af:alter_column_suffix? {
      return {
        action: 'modify',
        keyword: kc,
        ...cd,
        suffix: af,
        resource: 'column',
        type: 'alter',
      }
    }

ALTER_DROP_COLUMN
  = KW_DROP __
    kc:KW_COLUMN_WORD __
    c:column_ref {
      return {
        action: 'drop',
        column: c,
        keyword: kc,
        resource: 'column',
        type: 'alter',
      }
    }
  /  KW_DROP __
    c:column_ref {
      return {
        action: 'drop',
        column: c,
        resource: 'column',
        type: 'alter',
      }
    }

ALTER_ADD_INDEX_OR_KEY
  = KW_ADD __
    id:create_index_definition {
      return {
        action: 'add',
        type: 'alter',
        ...id,
      }
    }

// MySQL 8.4: RENAME {INDEX | KEY} old_name TO new_name
ALTER_RENAME_INDEX
  = KW_RENAME __ kw:(KW_INDEX / KW_KEY) __ o:ident __ KW_TO __ n:ident {
    return {
      action: 'rename',
      type: 'alter',
      resource: 'index',
      keyword: kw.toLowerCase(),
      old_index: o,
      prefix: 'to',
      index: n,
    }
  }

ALTER_RENAME_TABLE
  = KW_RENAME __
  kw:(KW_TO / KW_AS)? __
  tn:alter_rename_target {
    const expr = {
      action: 'rename',
      type: 'alter',
      resource: 'table',
      keyword: kw && kw[0].toLowerCase(),
      table: tn.table
    }
    // MySQL specific: the target may be database-qualified, as in RENAME TO db.t2.
    if (tn.db) expr.database = tn.db
    return expr
  }

alter_rename_target
  = db:ident __ DOT __ tn:ident { return { db, table: tn } }
  / tn:ident { return { db: null, table: tn } }

// MySQL specific: ALTER TABLE t DISCARD TABLESPACE and IMPORT TABLESPACE, with no PARTITION.
ALTER_TABLESPACE
  = a:('DISCARD'i / 'IMPORT'i) __ 'TABLESPACE'i !ident_part {
    return {
      action: a.toLowerCase(),
      type: 'alter',
      resource: 'tablespace',
      keyword: 'tablespace',
    }
  }

ALTER_RENAME_COLUMN
  = KW_RENAME __ KW_COLUMN_WORD __ c:column_ref __
  KW_TO __
  tn:column_ref {
    return {
      action: 'rename',
      type: 'alter',
      resource: 'column',
      keyword: 'column',
      old_column: c,
      prefix: 'to',
      column: tn
    }
  }

ALTER_ALGORITHM
  = "ALGORITHM"i __ s:KW_ASSIGIN_EQUAL? __ val:("DEFAULT"i / "INSTANT"i / "INPLACE"i / "COPY"i) {
    return {
      type: 'alter',
      keyword: 'algorithm',
      resource: 'algorithm',
      symbol: s,
      algorithm: val
    }
  }

ALTER_LOCK
  = "LOCK"i __ s:KW_ASSIGIN_EQUAL? __ val:("DEFAULT"i / "NONE"i / "SHARED"i / "EXCLUSIVE"i) {
    return {
      type: 'alter',
      keyword: 'lock',
      resource: 'lock',
      symbol: s,
      lock: val
    }
  }

ALTER_CHANGE_COLUMN
  = 'CHANGE'i __ kc:KW_COLUMN_WORD? __ od:column_ref __ cd:create_column_definition __ af:alter_column_suffix? {
    return {
        action: 'change',
        old_column: od,
        ...cd,
        keyword: kc,
        resource: 'column',
        type: 'alter',
        suffix: af,
      }
  }

// MySQL 8.4: ADD [CONSTRAINT [name]] CHECK (expr) [NOT] ENFORCED. The predicate limits this rule
// to a CHECK that has an ENFORCED clause, so other CHECK forms still use ALTER_ADD_CONSTRAINT.
ALTER_ADD_CHECK_ENFORCED
  = KW_ADD __ c:check_constraint_definition &{ return c.enforced !== '' } {
    return {
      action: 'add',
      create_definitions: c,
      resource: 'constraint',
      type: 'alter',
    }
  }

ALTER_ADD_CONSTRAINT
  = KW_ADD __ c:create_constraint_definition {
      return {
        action: 'add',
        create_definitions: c,
        resource: 'constraint',
        type: 'alter',
      }
    }

ALTER_DROP_KEY_INDEX
  = KW_DROP __ 'PRIMARY'i __ KW_KEY {
    return {
        action: 'drop',
        key: '',
        keyword: 'primary key',
        resource: 'key',
        type: 'alter',
    }
  }
  / KW_DROP __ k:(('FOREIGN'i? __ KW_KEY) / (KW_INDEX)) __ c:ident {
    const resource = Array.isArray(k) ? 'key' : 'index'
    return {
        action: 'drop',
        [resource]: c,
        keyword: Array.isArray(k) ? `${[k[0], k[2]].filter(v => v).join(' ').toLowerCase()}` : k.toLowerCase(),
        resource,
        type: 'alter',
    }
  }

ALTER_DROP_CONSTRAINT
  = KW_DROP __ kc:'CHECK'i __ c:(ident_name / quoted_ident) {
      return {
        action: 'drop',
        constraint: c,
        keyword: kc.toLowerCase(),
        resource: 'constraint',
        type: 'alter',
      }
    }
  / KW_DROP __ kc:'CONSTRAINT'i __ c:(ident_name / quoted_ident) {
    return {
      action: 'drop',
      constraint: c,
      keyword: kc.toLowerCase(),
      resource: 'constraint',
      type: 'alter',
    }
  }

// MySQL 8.4: ALTER {CHECK | CONSTRAINT} name [NOT] ENFORCED
ALTER_ENFORCED_CONSTRAINT
  = KW_ALTER __ kc:('CHECK'i / 'CONSTRAINT'i) __ c:ident_name __ ne:(KW_NOT __)? 'ENFORCED'i {
      return {
        action: 'alter',
        constraint: c,
        keyword: kc.toLowerCase(),
        enforced: ne ? 'not enforced' : 'enforced',
        resource: 'constraint',
        type: 'alter',
      }
    }


create_index_definition
  = kc:(KW_INDEX / KW_KEY) __
    c:column? __
    t:index_type? __
    de:cte_idx_column_definition __
    id:index_options? __ {
      return {
        index: c,
        definition: de,
        keyword: kc.toLowerCase(),
        index_type: t,
        resource: 'index',
        index_options: id,
      }
    }

create_fulltext_spatial_index_definition
  = p: (KW_FULLTEXT / KW_SPATIAL) __
    kc:(KW_INDEX / KW_KEY)? __
    c:column? __
    de: cte_column_definition __
    id: (&{ return p.toUpperCase() === 'FULLTEXT' } o:fulltext_index_options { return o } / &{ return p.toUpperCase() === 'SPATIAL' } o:spatial_index_options { return o })? {
      return {
        index: c,
        definition: de,
        keyword: kc && `${p.toLowerCase()} ${kc.toLowerCase()}` || p.toLowerCase(),
        index_options: id,
        resource: 'index',
      }
    }

create_constraint_definition
  = create_constraint_primary
  / create_constraint_unique
  / create_constraint_foreign
  / create_constraint_check

constraint_name
  = kc:KW_CONSTRAINT __ c:ident? {
    return {
      keyword: kc.toLowerCase(),
      constraint: c
    }
  }

create_constraint_primary
  = kc:constraint_name? __
  p:('PRIMARY'i __ 'KEY'i) __
  t:index_type? __
  de:cte_idx_column_definition __
  id:index_options? {
    return {
        constraint: kc && kc.constraint,
        definition: de,
        constraint_type: `${p[0].toLowerCase()} ${p[2].toLowerCase()}`,
        keyword: kc && kc.keyword,
        index_type: t,
        resource: 'constraint',
        index_options: id,
      }
  }

create_constraint_unique
  = kc:constraint_name? __
  u:KW_UNIQUE __
  p:(KW_INDEX / KW_KEY)? __
  i:column? __
  t:index_type? __
  de:cte_idx_column_definition __
  id:index_options? {
    return {
        constraint: kc && kc.constraint,
        definition: de,
        constraint_type: p && `${u.toLowerCase()} ${p.toLowerCase()}` || u.toLowerCase(),
        keyword: kc && kc.keyword,
        index_type: t,
        index: i,
        resource: 'constraint',
        index_options: id
      }
  }

create_constraint_check
  = kc:constraint_name? __ u:'CHECK'i __ nfr:('NOT'i __ 'FOR'i __ 'REPLICATION'i __)? LPAREN __ c:or_and_expr __ RPAREN {
    return {
        constraint_type: u.toLowerCase(),
        keyword: kc && kc.keyword,
        constraint: kc && kc.constraint,
        index_type: nfr && { keyword: 'not for replication' },
        definition: [c],
        resource: 'constraint',
      }
  }

create_constraint_foreign
  = kc:constraint_name? __
  p:('FOREIGN KEY'i) __
  i:column? __
  de:cte_column_definition __
  id:reference_definition? {
    return {
        constraint: kc && kc.constraint,
        definition: de,
        constraint_type: p,
        keyword: kc && kc.keyword,
        index: i,
        resource: 'constraint',
        reference_definition: id
      }
  }

check_constraint_definition
  = kc:constraint_name? __ u:'CHECK'i __ LPAREN __ c:or_and_expr __ RPAREN __ ne:(KW_NOT? __ 'ENFORCED'i)?  {
    const enforced = []
    if (ne) enforced.push(ne[0], ne[2])
    return {
        constraint_type: u.toLowerCase(),
        keyword: kc && kc.keyword,
        constraint: kc && kc.constraint,
        definition: [c],
        enforced: enforced.filter(v => v).join(' ').toLowerCase(),
        resource: 'constraint',
      }
  }

reference_definition
  = kc:KW_REFERENCES __
  t:table_ref_list __
  de:cte_column_definition __
  m:('MATCH FULL'i / 'MATCH PARTIAL'i / 'MATCH SIMPLE'i)? __
  od:on_reference? __
  ou:on_reference? {
    // MySQL 8.4 accepts at most one ON DELETE and one ON UPDATE per reference (1064 otherwise).
    const on_action = [od, ou].filter(v => v)
    if (on_action.length === 2 && on_action[0].type === on_action[1].type) {
      error('duplicate ' + on_action[0].type.toUpperCase() + ' in REFERENCES')
    }
    return {
        definition: de,
        table: t,
        keyword: kc.toLowerCase(),
        match: m && m.toLowerCase(),
        on_action
      }
  }

on_reference
  = KW_ON __ kw:(KW_DELETE / KW_UPDATE) __ ro:reference_option {
    // => { type: 'on delete' | 'on update'; value: reference_option; }
    return {
      type: `on ${kw[0].toLowerCase()}`,
      value: ro
    }
  }

view_options
  = kc:('RESTRICT'i / 'CASCADE'i) {
    return kc.toLowerCase()
  }

reference_option
  = kc:(view_options / 'SET NULL'i / 'NO ACTION'i / 'SET DEFAULT'i) {
    return {
      type: 'origin',
      value: kc.toLowerCase()
    }
  }

table_options
  = head:table_option tail:(__ COMMA? __ table_option)* {
    return createList(head, tail)
  }

create_option_character_set_kw
  = 'CHARACTER'i __ 'SET'i {
    return 'CHARACTER SET'
  }
// MySQL specific: a charset or collation value is a quoted or backticked name, or a bare
// name that is not a reserved word. MySQL accepts BINARY, GO and MINUS bare, although they
// are in reservedMap. DEFAULT is rejected here (1064), but CONVERT TO CHARSET accepts it.
mysql_charset_value
  = quoted_ident_type
  / n:ident_name &{
    const name = n.toUpperCase()
    return name === 'BINARY' || name === 'GO' || name === 'MINUS' || reservedMap[name] !== true
  } { return { type: 'default', value: n } }

create_option_character_set
  = kw:KW_DEFAULT? __ t:(create_option_character_set_kw / 'CHARSET'i / 'COLLATE'i) __ s:(KW_ASSIGIN_EQUAL)? __ v:mysql_charset_value {
    return {
      keyword: kw && `${kw[0].toLowerCase()} ${t.toLowerCase()}` || t.toLowerCase(),
      symbol: s,
      value: v
    }
  }

table_option
  = kw:('AUTO_INCREMENT'i / 'AVG_ROW_LENGTH'i / 'KEY_BLOCK_SIZE'i / 'MAX_ROWS'i / 'MIN_ROWS'i / 'STATS_SAMPLE_PAGES'i) __ s:(KW_ASSIGIN_EQUAL)? __ v:literal_numeric {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v.value
    }
  }
  / kw:'STATS_PERSISTENT'i __ s:(KW_ASSIGIN_EQUAL)? __ v:('DEFAULT'i / '0' / '1') {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v.toLowerCase()
    }
  }
  / kw:'STATS_AUTO_RECALC'i __ s:(KW_ASSIGIN_EQUAL)? __ v:('DEFAULT'i / '0' / '1') {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v.toLowerCase()
    }
  }
  / kw:'PACK_KEYS'i __ s:(KW_ASSIGIN_EQUAL)? __ v:('DEFAULT'i / '0' / '1') {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v.toLowerCase()
    }
  }
  / kw:('CHECKSUM'i / 'DELAY_KEY_WRITE'i) __ s:(KW_ASSIGIN_EQUAL)? __ v:boolean_table_option_value {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v
    }
  }
  / create_option_character_set
  / kw:(KW_COMMENT / 'CONNECTION'i / 'ENGINE_ATTRIBUTE'i / 'SECONDARY_ENGINE_ATTRIBUTE'i ) __ s:(KW_ASSIGIN_EQUAL)? __ c:literal_string {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: `'${c.value}'`
    }
  }
  / type:('DATA'i / 'INDEX'i) __ 'DIRECTORY'i __ s:(KW_ASSIGIN_EQUAL)? __ c:literal_string {
    return {
      keyword: type.toLowerCase() + " directory",
      symbol: s,
      value: `'${c.value}'`
    }
  }
  / kw:'COMPRESSION'i __ s:(KW_ASSIGIN_EQUAL)? __ v:("'"('ZLIB'i / 'LZ4'i / 'NONE'i)"'") {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: v.join('').toUpperCase()
    }
  }
  / kw:'ENGINE'i __ s:(KW_ASSIGIN_EQUAL)? __ c:ident_name {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: c.toUpperCase()
    }
  }
  / kw:'ENCRYPTION'i __ s:(KW_ASSIGIN_EQUAL)? __ c:literal_string {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: `'${c.value}'`
    }
  }
  / kw:'ROW_FORMAT'i __ s:(KW_ASSIGIN_EQUAL)? __ c:('DEFAULT'i / 'DYNAMIC'i / 'FIXED'i / 'COMPRESSED'i / 'REDUNDANT'i / 'COMPACT'i) {
    return {
      keyword: kw.toLowerCase(),
      symbol: s,
      value: c.toUpperCase()
    }
  }


ALTER_ADD_FULLETXT_SPARITAL_INDEX
  = KW_ADD __
    fsid:create_fulltext_spatial_index_definition
    {
      return {
        action: 'add',
        type: 'alter',
        ...fsid,
      }
    }

rename_stmt
  = KW_RENAME  __
    KW_TABLE __
    t:table_to_list {
      t.forEach(tg => tg.forEach(dt => dt.table && tableList.add(`rename::${dt.db}::${dt.table}`)))
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'rename',
          table: t
        }
      };
    }

set_names_value
  = quoted_ident
  / ident_name

set_stmt
  = KW_SET __ 'NAMES'i __ c:set_names_value __ col:('COLLATE'i __ set_names_value)? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'set',
        keyword: 'names',
        charset: c,
        collate: col && col[2]
      }
    }
  }
  / KW_SET __ k:('CHARACTER'i __ 'SET'i / 'CHARSET'i) __ c:ident_name {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'set',
        keyword: 'charset',
        charset: c
      }
    }
  }
  / KW_SET __ scope:(KW_GLOBAL / KW_SESSION)? __ 'TRANSACTION'i __ m:set_transaction_mode_list {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'set',
        keyword: 'transaction',
        scope,
        modes: m
      }
    }
  }
  / KW_SET __ 'PASSWORD'i __ f:(KW_FOR __ set_password_user __ )? __ v:set_password_value __ r:retain_current_password? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'set',
        keyword: 'password',
        user: f ? f[2] : null,
        value: v,
        retain_current_password: r
      }
    }
  }
  / KW_SET __
  kw: (KW_GLOBAL / KW_SESSION / KW_LOCAL / KW_PERSIST / KW_PERSIST_ONLY)? __
  a: set_stmt_assign_list {
    a.keyword = kw
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'set',
        keyword: kw,
        expr: a
      }
    }
  }

unlock_stmt
  = KW_UNLOCK __ KW_TABLES {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'unlock',
        keyword: 'tables'
      }
    }
  }

lock_type
  = "READ"i __ s:("LOCAL"i)? {
    return {
      type: 'read',
      suffix: s && 'local'
    }
  }
  / p:("LOW_PRIORITY"i)? __ "WRITE"i {
    return {
      type: 'write',
      prefix: p && 'low_priority'
    }
  }

lock_table
  = t:table_base __ lt:lock_type {
    tableList.add(`lock::${t.db}::${t.table}`)
    return {
      table: t,
      lock_type: lt
    }
  }

lock_table_list
  = head:lock_table tail:(__ COMMA __ lock_table)* {
    return createList(head, tail);
  }

lock_stmt
  = KW_LOCK __ KW_TABLES __ ltl:lock_table_list {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'lock',
        keyword: 'tables',
        tables: ltl
      }
    }
  }

call_stmt
  = KW_CALL __ e:proc_func_call {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'call',
        expr: e
      }
    }
  }

show_stmt
  = KW_SHOW __ t:'BINARY'i __ 'LOGS'i {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        suffix: 'logs',
        keyword: t.toLowerCase()
      }
    }
  }
  / KW_SHOW __ t:'BINARY'i __ 'LOG'i __ 'STATUS'i {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        suffix: 'status',
        keyword: t.toLowerCase()
      }
    }
  }
  / KW_SHOW __ t:'REPLICA'i __ 'STATUS'i {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        suffix: 'status',
        keyword: t.toLowerCase()
      }
    }
  }
  / KW_SHOW __ 'REPLICAS'i {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'replicas'
      }
    }
  }
  / KW_SHOW __ 'PROFILE'i !ident_start __ types:show_profile_type_list? __ q:show_profile_for? __ l:limit_clause? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'profile',
        types: types,
        query: q,
        limit: l,
      }
    }
  }
  / KW_SHOW __ keyword:('TRIGGERS'i / 'STATUS'i / 'PROCESSLIST'i / 'PROFILES'i) {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: keyword.toLowerCase()
      }
    }
  }
  / KW_SHOW __ keyword:('PROCEDURE'i / 'FUNCTION'i) __ 'STATUS'i {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: keyword.toLowerCase(),
        suffix: 'status',
      }
    }
  }
  / KW_SHOW __ 'BINLOG'i __ 'EVENTS'i __ ins:show_binlog_in? __ from:show_binlog_from? __ limit: limit_clause? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        suffix: 'events',
        keyword: 'binlog',
        in: ins,
        from,
        limit,
      }
    }
  }
  / KW_SHOW __ k:(('CHARACTER'i __ 'SET'i) / 'CHARSET'i / 'COLLATION'i / 'DATABASES'i / 'SCHEMAS'i) !ident_start __ e:(like_op_right / where_clause)? {
    let keyword = Array.isArray(k) && k || [k]
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        suffix: keyword[2] && keyword[2].toLowerCase(),
        keyword: keyword[0].toLowerCase(),
        expr: e
      }
    }
  }
  / KW_SHOW __ keyword:('INDEXES'i / "INDEX"i / "KEYS"i) __ from:from_clause __ db:show_from_db? {
    // MySQL also accepts a second FROM/IN that names the database. It replaces
    // the table's db, so the AST keeps one db value per From entry.
    if (db) from[0].db = db
    const lower = keyword.toLowerCase()
    return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'show',
          keyword: lower === 'keys' ? 'indexes' : lower,
          from
        }
      };
  }
  / KW_SHOW __ KW_CREATE __ k:(KW_VIEW / KW_TABLE / 'EVENT'i / KW_TRIGGER / 'PROCEDURE'i) __ t:table_name {
    const suffix = k.toLowerCase()
    return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: 'show',
          keyword: 'create',
          suffix,
          [suffix]: t
        }
      };
  }
  / KW_SHOW __ full:(KW_FULL __)? k:('TABLES'i / 'TABLE'i __ 'STATUS'i) __ from:((MY_KW_FROM / KW_IN) __ (ident_name / quoted_ident))? __ e:(like_op_right / where_clause)? {
    if (!Array.isArray(k)) tableList.add(`show::null::null`)
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: Array.isArray(k) ? 'table status' : k.toLowerCase(),
        full: full ? 'full' : undefined,
        from: from ? from[2] : undefined,
        expr: e,
      }
    }
  }
  / KW_SHOW __ full:(KW_FULL __)? k:('COLUMNS'i / 'FIELDS'i) __ from:from_clause __ db:show_from_db? __ e:(like_op_right / where_clause)? {
    if (db) from[0].db = db
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'columns',
        full: full ? 'full' : undefined,
        from,
        expr: e,
      }
    }
  }
  / KW_SHOW __ k:(KW_SESSION / KW_GLOBAL)? __ 'VARIABLES'i __ e:(like_op_right / where_clause)? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'variables',
        scope: k ? k.toLowerCase() : undefined,
        expr: e,
      }
    }
  }
  / KW_SHOW __ k:('WARNINGS'i / 'ERRORS'i) __ l:limit_clause? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: k.toLowerCase(),
        limit: l,
      }
    }
  }
  / KW_SHOW __ KW_CREATE __ k:('DATABASE'i / 'SCHEMA'i) __ ife:if_not_exists_stmt? __ db:(ident / ident_name) {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'create',
        suffix: k.toLowerCase(),
        if_not_exists: ife || undefined,
        database: db,
      }
    }
  }
  / show_grant_stmt

// Optional second clause of SHOW COLUMNS/INDEX: `FROM db` or `IN db`. Returns the db name.
show_from_db
  = (MY_KW_FROM / KW_IN) __ d:(ident_name / quoted_ident) {
    return d
  }

show_profile_type_list
  = head:show_profile_type tail:(__ COMMA __ show_profile_type)* {
    return createList(head, tail);
  }

show_profile_type
  = 'ALL'i !ident_start { return 'all'; }
  / 'BLOCK'i __ 'IO'i !ident_start { return 'block io'; }
  / 'CONTEXT'i __ 'SWITCHES'i !ident_start { return 'context switches'; }
  / 'CPU'i !ident_start { return 'cpu'; }
  / 'IPC'i !ident_start { return 'ipc'; }
  / 'MEMORY'i !ident_start { return 'memory'; }
  / 'PAGE'i __ 'FAULTS'i !ident_start { return 'page faults'; }
  / 'SOURCE'i !ident_start { return 'source'; }
  / 'SWAPS'i !ident_start { return 'swaps'; }

show_profile_for
  = KW_FOR __ 'QUERY'i __ n:int {
    return { keyword: 'query', value: Number(n) };
  }

show_grant_stmt
  = KW_SHOW __ 'GRANTS'i __ f:show_grant_for? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'show',
        keyword: 'grants',
        for: f,
      }
    }
  }

show_grant_for
  = 'FOR'i __ KW_CURRENT_USER p:(__ LPAREN __ RPAREN)? __ u:show_grant_for_using? {
    return {
      user: null,
      host: null,
      current_user: true,
      current_user_parentheses: !!p,
      role_list: u
    }
  }
  / 'FOR'i __ n:ident __ h:(KW_VAR__PRE_AT __ ident)? __ u:show_grant_for_using? {
    return {
      user: n,
      host: h && h[2],
      role_list: u
    }
  }

show_grant_for_using
  = MY_KW_USING __ l:show_grant_for_using_list {
    return l
  }

show_grant_for_using_list
  = head:ident tail:(__ COMMA __ ident)* {
    return createList(head, tail);
  }

desc_stmt
  = (KW_DESC / KW_DESCRIBE) __ t:desc_table_name __ c:(literal_string / column_ref / ident_name)? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'desc',
        table: t,
        column: c
      }
    };
  }

// DESC takes a table name: an identifier, or db.table. Quoted strings are not names.
desc_table_name
  = head:(unquoted_ident / backticks_quoted_ident_value) tail:(__ DOT __ (unquoted_ident / backticks_quoted_ident_value))? {
    return tail ? `${head}.${tail[3]}` : head
  }

// An identifier that is not a double- or single-quoted string, and not a reserved word.
unquoted_ident
  = name:ident_name !{ return reservedMap[name.toUpperCase()] === true; } {
    return name;
  }

explain_format
  = 'FORMAT'i !ident_part __ '=' __ f:explain_format_value { return f }

explain_format_value
  = explain_format_name
  / "'" f:explain_format_name "'" { return f }
  / '"' f:explain_format_name '"' { return f }

explain_format_name
  = n:('JSON'i / 'TREE'i / 'TRADITIONAL'i) !ident_part { return n.toUpperCase() }

// The statement EXPLAIN describes. A set operation chain or a write statement. Each child rule
// returns either the node itself or a { ast } wrapper, and the wrapper is unwrapped here.
explain_child
  = t:set_op_stmt { return t.ast }
  / t:update_stmt { return t.ast }
  / t:delete_stmt { return t.ast }
  / t:replace_insert_stmt { return t.ast }
  / t:insert_no_columns_stmt { return t.ast }
  / t:insert_into_set { return t.ast }
  / t:replace_stmt { return t.ast }

explain_stmt
  = KW_EXPLAIN __ f:explain_format __ t:explain_child {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'explain',
        expr: t,
        format: f
      }
    }
  }
  / KW_EXPLAIN __ f:explain_format __ t:select_stmt_nake {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'explain',
        expr: t,
        format: f
      }
    }
  }
  / KW_EXPLAIN __ t:explain_child {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'explain',
        expr: t
      }
    }
  }
  / KW_EXPLAIN __ t:select_stmt_nake {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'explain',
        expr: t
      }
    }
  }
  / KW_EXPLAIN __ t:ident __ c:(literal_string / column_ref / ident_name)? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'desc',
        keyword: 'explain',
        table: t,
        column: c
      }
    };
  }

transaction_mode_isolation_level
  = 'SERIALIZABLE'i {
    return {
      type: 'origin',
      value: 'serializable'
    }
  }
  / 'REPEATABLE'i __ 'READ'i {
    return {
      type: 'origin',
      value: 'repeatable read'
    }
  }
  / 'READ'i __ e:('COMMITTED'i / 'UNCOMMITTED'i) {
    return {
      type: 'origin',
      value: `read ${e.toLowerCase()}`
    }
  }

// SET TRANSACTION takes one isolation level and one access mode, in either order. MySQL
// rejects DEFERRABLE, NOT DEFERRABLE and WITH CONSISTENT SNAPSHOT here, and rejects a repeated
// level or access mode.
set_transaction_mode
  = 'ISOLATION'i __ 'LEVEL'i __ l:transaction_mode_isolation_level {
    return {
      type: 'origin',
      value: `isolation level ${l.value}`
    }
  }
  / 'READ'i __ e:('WRITE'i / 'ONLY'i) {
    return {
      type: 'origin',
      value: `read ${e.toLowerCase()}`
    }
  }

set_transaction_mode_list
  = head: set_transaction_mode tail:(__ COMMA __ set_transaction_mode)* {
    const list = createList(head, tail)
    const levels = list.filter(m => m.value.startsWith('isolation level ')).length
    const access = list.filter(m => m.value.startsWith('read ')).length
    if (levels > 1 || access > 1) error('SET TRANSACTION takes at most one isolation level and one access mode')
    return list
  }

// START TRANSACTION takes only access modes and WITH CONSISTENT SNAPSHOT. The isolation
// level and DEFERRABLE belong to SET TRANSACTION and are rejected here.
start_transaction_mode
  = 'READ'i __ e:('WRITE'i / 'ONLY'i) {
    return {
      type: 'origin',
      value: `read ${e.toLowerCase()}`
    }
  }
  / 'WITH'i __ 'CONSISTENT'i __ 'SNAPSHOT'i {
    return {
      type: 'origin',
      value: 'with consistent snapshot'
    }
  }

// MySQL accepts a repeated access mode but not both READ ONLY and READ WRITE in one statement.
start_transaction_mode_list
  = head: start_transaction_mode tail:(__ COMMA __ start_transaction_mode)* {
    const list = createList(head, tail)
    const access = new Set(list.filter(m => m.value.startsWith('read ')).map(m => m.value))
    if (access.size > 1) {
      throw new Error('START TRANSACTION cannot mix READ ONLY and READ WRITE')
    }
    return list
  }
transaction_stmt
  = k:('commit'i / 'rollback'i) __ w:('WORK'i)? __ t:(KW_TO __ ('SAVEPOINT'i __)? ident)? {
    return {
      type: 'transaction',
      expr: {
        action: {
          type: 'origin',
          value: k
        },
        keyword: w ? w.toUpperCase() : w,
        savepoint: t && t[3]
      }
    }
  }
  / 'savepoint'i __ n:ident {
    return {
      type: 'transaction',
      expr: {
        action: {
          type: 'origin',
          value: 'savepoint'
        },
        savepoint: n
      }
    }
  }
  / 'release'i __ 'SAVEPOINT'i __ n:ident {
    return {
      type: 'transaction',
      expr: {
        action: {
          type: 'origin',
          value: 'release'
        },
        savepoint: n
      }
    }
  }
  / 'begin'i k:(__ 'WORK'i)? {
    return {
      type: 'transaction',
      expr: {
        action: {
          type: 'origin',
          value: 'begin'
        },
        keyword: k ? k[1].toUpperCase() : null
      }
    }
  }
  / 'start'i __ k:'transaction'i __ m:start_transaction_mode_list? {
    return {
      type: 'transaction',
      expr: {
        action: {
          type: 'origin',
          value: 'start'
        },
        keyword: k.toUpperCase(),
        modes: m
      }
    }
  }

load_data_field
  = k:('FIELDS'i / 'COLUMNS'i) __ t:('TERMINATED'i __ 'BY'i __ ident_without_kw_type)? __ en:(('OPTIONALLY'i)? __ 'ENCLOSED'i __ 'BY'i __ ident_without_kw_type)? __ es:('ESCAPED'i __ 'BY'i __ ident_without_kw_type)? {
    if (t) t[4].prefix = 'TERMINATED BY'
    if (en) en[6].prefix = `${en[0] && en[0].toUpperCase() === 'OPTIONALLY' ? 'OPTIONALLY ' : ''}ENCLOSED BY`
    if (es) es[4].prefix = 'ESCAPED BY'
    return {
      keyword: k,
      terminated: t && t[4],
      enclosed: en && en[6],
      escaped: es && es[4]
    }
  }

load_data_line_starting
  = k:('STARTING'i / 'TERMINATED'i) __ 'BY'i __ s:ident_without_kw_type {
    s.prefix = `${k.toUpperCase()} BY`
    return {
      type: k.toLowerCase(),
      [k.toLowerCase()]: s
    }
  }
load_data_line
  = k:'LINES'i __ s:load_data_line_starting? __ t:load_data_line_starting? {
    if (s && t && s.type === t.type) throw new Error('LINES cannot be specified twice')
    if (s) Reflect.deleteProperty(s, 'type')
    if (t) Reflect.deleteProperty(t, 'type')
    return {
      keyword: k,
      ...(s || {}),
      ...(t || {})
    }
  }

load_data_stmt
  = 'LOAD'i __ 'DATA'i __ lc:('LOW_PRIORITY'i / 'CONCURRENT'i)? __ lo:('LOCAL'i)? __
  'INFILE'i __ file:ident_without_kw_type __ ri:replace_insert? __
  'INTO'i __ 'TABLE'i __ table:table_name __
  pa:insert_partition? __
  cs:(create_option_character_set_kw __ ident_without_kw_type)? __
  fields:load_data_field? __
  lines:load_data_line? __
  ig:(KW_IGNORE __ literal_numeric __ ('LINES'i / 'ROWS'i))? __
  co:(!KW_PARTITION c:column_clause { return c })? __
  set:(KW_SET __ set_list)? {
    return {
      type: 'load_data',
      mode: lc,
      local: lo,
      file: file,
      replace_ignore: ri,
      table: table,
      partition: pa,
      character_set: cs,
      fields: fields,
      lines: lines,
      ignore: ig && {
        count: ig[2],
        suffix: ig[4]
      },
      column: co,
      set: set && set[2]
    }
  }
priv_type_table
  =  p:(KW_ALL / KW_ALTER / KW_CREATE __ 'VIEW'i { return 'CREATE VIEW' } / KW_CREATE / KW_DELETE / KW_DROP / 'GRANT'i __ 'OPTION'i { return 'GRANT OPTION' } / KW_INDEX / KW_INSERT / KW_REFERENCES / KW_SELECT / KW_SHOW __ KW_VIEW { return 'SHOW VIEW' } / KW_TRIGGER / KW_UPDATE) {
    return {
      type: 'origin',
      value: Array.isArray(p) ? p[0] : p
    }
  }
priv_type_routine
  = p:(KW_ALTER __ 'ROUTINE'i { return 'ALTER ROUTINE' } / 'EXECUTE'i / 'GRANT'i __ 'OPTION'i { return 'GRANT OPTION' } / KW_CREATE __ 'ROUTINE'i { return 'CREATE ROUTINE' }) {
    return {
      type: 'origin',
      value: Array.isArray(p) ? p[0] : p
    }
  }
priv_type
  = priv_type_table / priv_type_routine
priv_item
  = p:priv_type __ c:(LPAREN __ column_ref_list __ RPAREN)? {
    return {
      priv: p,
      columns: c && c[2],
    }
  }
priv_list
  = head:priv_item tail:(__ COMMA __ priv_item)* {
      return createList(head, tail)
    }
object_type
  = o:(KW_TABLE / 'FUNCTION'i / 'PROCEDURE'i) {
    return {
      type: 'origin',
      value: o.toUpperCase()
    }
  }
priv_level
  = prefix:((ident / STAR) __ DOT)? __ name:(ident / STAR) {
      return {
          prefix: prefix && prefix[0],
          name,
      }
    }
user_or_role
  = i:ident __ ho:('@' __ ident)? {
    return {
      name: { type: 'single_quote_string', value: i },
      host: ho ? { type: 'single_quote_string', value: ho[2] } : null
    }
  }
user_or_role_list
  = head:user_or_role tail:(__ COMMA __ user_or_role)* {
      return createList(head, tail)
    }
// GRANT target: a user or role, or CURRENT_USER / CURRENT_USER() with no @host.
// Kept separate from user_or_role, because MySQL rejects CURRENT_USER in CREATE USER ... DEFAULT ROLE.
grant_user_or_role
  = KW_CURRENT_USER __ LPAREN __ RPAREN {
    return { name: { type: 'origin', value: 'current_user()' }, host: null }
  }
  / KW_CURRENT_USER !(__ '@') {
    return { name: { type: 'origin', value: 'current_user' }, host: null }
  }
  / user_or_role
grant_user_or_role_list
  = head:grant_user_or_role tail:(__ COMMA __ grant_user_or_role)* {
      return createList(head, tail)
    }
// SET PASSWORD target: a user name, or CURRENT_USER() (MySQL rejects bare CURRENT_USER here)
set_password_user
  = KW_CURRENT_USER __ LPAREN __ RPAREN {
    return { name: { type: 'origin', value: 'current_user()' }, host: null }
  }
  / user_or_role
// SET PASSWORD value: "= 'x'", "TO RANDOM", or "= 'x' REPLACE 'y'". MySQL rejects "TO 'x'" and "= RANDOM PASSWORD".
set_password_value
  = '=' __ v:literal_string __ rep:('REPLACE'i __ literal_string)? {
    return { type: 'by', value: v, replace: rep ? rep[2] : null }
  }
  / 'TO'i __ 'RANDOM'i {
    return { type: 'random', value: null, replace: null }
  }
// REPLACE and RETAIN CURRENT PASSWORD clauses on ALTER USER and SET PASSWORD
retain_current_password
  = 'RETAIN'i __ 'CURRENT'i __ 'PASSWORD'i { return { type: 'origin', value: 'retain current password' } }
with_grant_option
  = KW_WITH __ 'GRANT'i __ 'OPTION'i {
    return {
      type: 'origin',
      value: 'with grant option',
    }
  }
with_admin_option
  = KW_WITH __ 'ADMIN'i __ 'OPTION'i {
    return {
      type: 'origin',
      value: 'with admin option',
    }
  }
grant_stmt
  = 'GRANT'i __ pl:priv_list __ KW_ON __ ot:object_type? __ le:priv_level __ t:KW_TO __ to:grant_user_or_role_list __ wo:with_grant_option? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'grant',
        keyword: 'priv',
        objects: pl,
        on: {
          object_type: ot,
          priv_level: [le]
        },
        to_from: t[0],
        user_or_roles: to,
        with: wo
      }
    }
  }
  / 'GRANT' __ 'PROXY' __ KW_ON __ on:grant_user_or_role __ t:KW_TO __ to:grant_user_or_role_list __ wo:with_grant_option? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'grant',
        keyword: 'proxy',
        objects: [{ priv: { type: 'origin', value: 'proxy' }}],
        on,
        to_from: t[0],
        user_or_roles: to,
        with: wo
      }
    }
  }
  / 'GRANT' __ o:ident_list __ t:KW_TO __ to:grant_user_or_role_list __ wo:with_admin_option? {
    return {
      tableList: Array.from(tableList),
      columnList: columnListTableAlias(columnList),
      ast: {
        type: 'grant',
        keyword: 'role',
        objects: o.map(name => ({ priv: { type: 'string', value: name }})),
        to_from: t[0],
        user_or_roles: to,
        with: wo
      }
    }
  }

select_stmt
  = select_stmt_nake
  / s:('(' __ select_stmt __ ')') {
      return {
        ...s[2],
        parentheses_symbol: true,
      }
    }

with_clause
  = KW_WITH __ head:cte_definition tail:(__ COMMA __ cte_definition)* {
      return createList(head, tail);
    }
  / __ KW_WITH __ KW_RECURSIVE __ cte:cte_definition tail:(__ COMMA __ cte_definition)* {
      cte.recursive = true;
      return createList(cte, tail);
    }

cte_definition
  = name:(literal_string / ident_name / table_name) __ columns:cte_column_definition? __ KW_AS __ LPAREN __ stmt:(value_clause / set_op_stmt) __ RPAREN {
    if (typeof name === 'string') name = { type: 'default', value: name }
    if (name.table) name = { type: 'default', value: name.table }
    return { name, stmt, columns };
  }

cte_column_definition
  = LPAREN __ l:column_ref_index __ RPAREN {
      return l
    }

column_idx_ref
  = col:column_without_kw __ LPAREN __ l:[0-9]+ __ RPAREN __ ob:(KW_ASC / KW_DESC)? {
      return {
        type: 'column_ref',
        column: col,
        suffix: `(${parseInt(l.join(''), 10)})`,
        order_by: ob,
        ...getLocationObject(),
      };
    }
  / col:column_without_kw __ ob:(KW_ASC / KW_DESC)? {
      return {
        type: 'column_ref',
        column: col,
        order_by: ob,
        ...getLocationObject(),
      };
    }

column_ref_idx_list
  = head:column_idx_ref tail:(__ COMMA __ column_idx_ref)* {
      return createList(head, tail);
    }

// MySQL index key part: a column with an optional (N) prefix, or a functional key part
// wrapped in its own parentheses. Both accept an optional ASC or DESC. A bare expression
// such as `INDEX (a + b)` is rejected (1064), so it must be written `INDEX ((a + b))`.
index_key_part
  = e:expr_in_index_key_part __ o:(KW_ASC / KW_DESC)? {
      return {
        ...e,
        order_by: o && o.toLowerCase(),
      }
    }
  / column_idx_ref

expr_in_index_key_part
  = LPAREN __ e:expr __ RPAREN {
      return { ...e, parentheses: true }
    }

index_key_part_list
  = head:index_key_part tail:(__ COMMA __ index_key_part)* {
      return createList(head, tail)
    }

// CREATE INDEX key parts. Plain columns keep the column_ref node shape they had before
// this rule existed (table and collate fields), so only the rejected bare expressions change.
create_index_key_part
  = e:expr_in_index_key_part __ o:(KW_ASC / KW_DESC)? {
      return {
        ...e,
        order_by: o && o.toLowerCase(),
      }
    }
  / create_index_prefix_key_part

// A column with a (N) prefix, e.g. `col(10) DESC`, in CREATE INDEX.
create_index_prefix_key_part
  = c:column_idx_ref &{ return c.suffix } {
      return c
    }
  / c:create_index_plain_column __ o:(KW_ASC / KW_DESC)? {
      return {
        ...c,
        order_by: o && o.toLowerCase(),
      }
    }

// MySQL rejects a table or schema qualifier in a CREATE INDEX key part, so only a bare
// column name is accepted here. The node keeps the column_ref shape with table and db null.
create_index_plain_column
  = col:column_without_kw ce:(__ collate_expr)? {
      columnList.add(`select::null::${col}`);
      return {
        type: 'column_ref',
        table: null,
        column: col,
        collate: ce && ce[1],
        ...getLocationObject(),
      };
    }

create_index_key_part_list
  = head:create_index_key_part tail:(__ COMMA __ create_index_key_part)* {
      return createList(head, tail)
    }

cte_idx_column_definition
  = LPAREN __ l:index_key_part_list __ RPAREN {
      return l
    }

for_update
  = fu:('FOR'i __ KW_UPDATE) {
    return `${fu[0]} ${fu[2][0]}`
  }

for_share
  = m:('FOR'i __ 'SHARE'i) {
    return `${m[0]} ${m[2]}`
  }

lock_in_share_mode
  = m:('LOCK'i __ 'IN'i __ 'SHARE'i __ 'MODE'i) {
    return `${m[0]} ${m[2]} ${m[4]} ${m[6]}`
  }

lock_option
  = nw:'NOWAIT'i { return nw }
  / sl:('SKIP'i __ 'LOCKED'i) { return `${sl[0]} ${sl[2]}` }

// Table names or aliases after OF are identifiers, so a double-quoted name
// is rejected (see table_ident_without_dq).
locking_of_list
  = 'OF'i __ head:table_ident_without_dq tail:(__ COMMA __ table_ident_without_dq)* {
    return 'OF ' + createList(head, tail).join(', ')
  }

locking_read_item
  = t:(for_update / for_share) __ of:(locking_of_list __)? lo:lock_option? {
    return t + (of ? ` ${of[0]}` : '') + (lo ? ` ${lo}` : '')
  }
  / lock_in_share_mode

// One or more locking clauses (FOR UPDATE OF t1 FOR SHARE OF t2). The AST keeps
// a single string, so one clause has the same shape as before.
locking_read
  = head:locking_read_item tail:(__ locking_read_item)* {
    return [head, ...tail.map(t => t[1])].join(' ')
  }

// Optimizer hint comment right after the opening keyword of a statement or query block.
// Only [ \t\n\r] may come before `/*+`. Any other token or comment closes this window, and the
// comment then goes through the ordinary `__` rule, where it is ignored. The body ends at the
// first `*/`. A body that is not a valid hint list returns null, so the comment is ignored too.
// The offset right after the opening verb, where the hint window starts.
hint_window_start
  = '' { return offset() }

// The offset right after `/*+`, where the hint body starts.
hint_body_start
  = '' { return offset() }

optimizer_hint_slot
  = start:hint_window_start [ \t\n\r]* &{ return !versionMarkBetween(start, offset()) } "/*+" bodyStart:hint_body_start body:$(!"*/" char)* "*/" {
    return readHintBody(input, bodyStart, bodyStart + body.length)
  }

select_stmt_nake
  = __ cte:with_clause? __ KW_SELECT oh:optimizer_hint_slot? __
    opts:option_clause? __
    sm:select_modifier_list __
    d:(KW_DISTINCT / KW_DISTINCTROW / KW_ALL)?      __
    c:column_clause     __
    ci:into_clause?      __
    f:from_clause?      __
    fi:into_clause?      __
    w:where_clause?     __
    g:group_by_clause?  __
    h:having_clause?    __
    win:window_clause? __
    o:order_by_clause?  __
    ce:collate_expr? __
    l:limit_clause? __
    lr:locking_read? __
    lim:(KW_LIMIT)? __
    li:into_clause? {
      if ((ci && fi) || (ci && li) || (fi && li) || (ci && fi && li)) {
        throw new Error('A given SQL statement can contain at most one INTO clause')
      }
      if (lr && lim) {
        throw new Error('LIMIT must come before FOR UPDATE, FOR SHARE, or LOCK IN SHARE MODE')
      }
      if(f) {
        collectFromTables(Array.isArray(f) ? f : [f], tableList)
      }
      return {
          with: cte,
          type: 'select',
          options: [...(opts || []), ...sm].length > 0 ? [...(opts || []), ...sm] : null,
          distinct: d,
          columns: c,
          into: {
            ...(ci || fi || li || {}),
            position: ci && 'column' || fi && 'from' || li && 'end'
          },
          from: f,
          where: w,
          groupby: g,
          having: h,
          orderby: o,
          limit: l,
          locking_read: lr && lr,
          window: win,
          collate: ce,
          ...(oh ? { optimizer_hints: oh } : {}),
          ...getLocationObject(),
      };
  }

// MySQL extensions to standard SQL
option_clause
  = head:query_option tail:(__ query_option)* {
    const opts = [head];
    for (let i = 0, l = tail.length; i < l; ++i) {
      opts.push(tail[i][1]);
    }
    return opts;
  }

select_modifier_list
  = head:select_modifier tail:(__ select_modifier)* {
    return [head, ...tail.map(t => t[1])]
  }
  / '' { return [] }

select_modifier
  = KW_HIGH_PRIORITY { return 'HIGH_PRIORITY' }
  / KW_STRAIGHT_JOIN

query_option
  = option:(
        OPT_SQL_CALC_FOUND_ROWS
        / OPT_SQL_NO_CACHE
        / OPT_SQL_BIG_RESULT
        / OPT_SQL_SMALL_RESULT
        / OPT_SQL_BUFFER_RESULT
    ) { return option.toUpperCase(); }

column_clause
  = head: (KW_ALL / (STAR !ident_start) / STAR) tail:(__ COMMA __ column_list_item)* {
      columnList.add('select::null::(.*)')
      const item = {
        expr: {
          type: 'column_ref',
          table: null,
          column: '*'
        },
        as: null,
        ...getLocationObject(),
      }
      if (tail && tail.length > 0) return createList(item, tail)
      return [item]
    }
  / head:column_list_item tail:(__ COMMA __ column_list_item)* {
      return createList(head, tail);
    }

fulltext_search_mode
  = KW_IN __ 'NATURAL'i __ 'LANGUAGE'i __ 'MODE'i __ 'WITH'i __ 'QUERY'i __ 'EXPANSION'i  {
    return { type: 'origin', value: 'IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION' }
  }
  / KW_IN __ 'NATURAL'i __ 'LANGUAGE'i __ 'MODE'i {
    return { type: 'origin', value: 'IN NATURAL LANGUAGE MODE' }
  }
  / KW_IN __ 'BOOLEAN'i __ 'MODE'i {
    return { type: 'origin', value: 'IN BOOLEAN MODE' }
  }
  / KW_WITH __ 'QUERY'i __ 'EXPANSION'i {
    return { type: 'origin', value: 'WITH QUERY EXPANSION' }
  }

fulltext_search
  = 'MATCH'i __ LPAREN __ c:column_ref_list __ RPAREN __ 'AGAINST' __ LPAREN __ e:expr __ mo:fulltext_search_mode? __ RPAREN __ as:alias_clause? {
    const expr = {
      against: 'against',
      columns: c,
      expr: e,
      match: 'match',
      mode: mo,
      type: 'fulltext_search',
      as,
    }
    return expr
  }

column_list_item
  = fs:fulltext_search {
    const { as, ...expr } = fs
    return { expr, as }
  }
  / db:table_ident_without_dq __ DOT __ table:table_ident_without_dq __ DOT __ STAR {
      columnList.add(`select::${db}::${table}::(.*)`);
      return {
        expr: {
          type: 'column_ref',
          db: db,
          table: table,
          column: '*'
        },
        as: null,
        ...getLocationObject(),
      };
    }
  / tbl:(table_ident_without_dq __ DOT)? __ STAR {
      const table = tbl && tbl[0] || null
      columnList.add(`select::${table}::(.*)`);
      return {
        expr: {
          type: 'column_ref',
          table,
          column: '*'
        },
        as: null,
        ...getLocationObject(),
      };
    }
  / a:select_assign_stmt __ alias:alias_clause? {
    return { expr: a, as: alias }
  }
  / e:binary_column_expr __ alias:alias_clause? {
    if (e.type === 'double_quote_string' || e.type === 'single_quote_string') {
      columnList.add(`select::null::${e.value}`)
    }
    return { expr: e, as: alias };
  }

// MySQL accepts GO as a bare or AS alias (`SELECT 1 GO`), but reservedMap lists GO. This rule
// runs before alias_ident, because alias_ident throws on reserved words instead of failing.
go_alias_ident
  = KW_AS? __ n:ident_name &{ return n.toUpperCase() === 'GO' } { return n }

alias_clause
  = go_alias_ident
  / KW_AS __ i:alias_ident { return i; }
  / KW_AS? __ i:ident { return i; }

// Table and derived-table aliases. MySQL without ANSI_QUOTES reads "..." as a
// string, so a double-quoted token is not a table alias.
table_alias_clause
  = go_alias_ident
  / KW_AS __ i:table_alias_ident { return i; }
  / KW_AS? __ i:table_ident { return i; }

table_alias_ident
  = name:ident_name !{
      if (reservedMap[name.toUpperCase()] === true) throw new Error("Error: "+ JSON.stringify(name)+" is a reserved word, can not as alias clause");
      return false
    } {
      return name;
    }
  / backticks_quoted_ident_value

// Table identifier: bare or backticked. A double-quoted token is a string in MySQL.
table_ident
  = name:ident_name !{ return reservedMap[name.toUpperCase()] === true; } {
      return name;
    }
  / backticks_quoted_ident_value

table_ident_without_dq
  = ident_name
  / backticks_quoted_ident_value

backticks_quoted_ident_value
  = v:backticks_quoted_ident { return v.value }

into_clause
  = KW_INTO __ v:var_decl_list {
    return {
      keyword: 'var',
      type: 'into',
      expr: v
    }
  }
  / KW_INTO __ k:('OUTFILE'i / 'DUMPFILE'i)? __ f:(literal_string / ident) {
    return {
      keyword: k,
      type: 'into',
      expr: f
    }
  }

from_clause
  = MY_KW_FROM __ l:table_ref_list { return l; }

table_to_list
  = head:table_to_item tail:(__ COMMA __ table_to_item)* {
      return createList(head, tail);
    }

table_to_item
  = head:table_name __ KW_TO __ tail:table_name {
      return [head, tail]
    }

index_type
  = MY_KW_USING __
  t:("BTREE"i / "HASH"i) {
    return {
      keyword: 'using',
      type: t.toLowerCase(),
    }
  }

index_options
  = head:index_option tail:(__ index_option)* {
    const result = [head];
    for (let i = 0; i < tail.length; i++) {
      result.push(tail[i][1]);
    }
    return result;
  }

// MySQL 8.4 rejects USING (index_type) on FULLTEXT and SPATIAL definitions, so they use these lists.
// WITH PARSER is accepted only on FULLTEXT definitions. SPATIAL rejects it.
fulltext_index_options
  = head:fulltext_index_option tail:(__ fulltext_index_option)* {
    const result = [head];
    for (let i = 0; i < tail.length; i++) {
      result.push(tail[i][1]);
    }
    return result;
  }

fulltext_index_option
  = "WITH"i __ "PARSER"i __ pn:ident_name {
    return {
      type: 'with parser',
      expr: pn
    }
  }
  / index_option_no_using

spatial_index_options
  = head:index_option_no_using tail:(__ index_option_no_using)* {
    const result = [head];
    for (let i = 0; i < tail.length; i++) {
      result.push(tail[i][1]);
    }
    return result;
  }

index_option
  = index_type
  / index_option_no_using

index_option_no_using
  = k:KW_KEY_BLOCK_SIZE __ e:(KW_ASSIGIN_EQUAL)? __ kbs:literal_numeric {
    return {
      type: k.toLowerCase(),
      symbol: e,
      expr: kbs
    };
  }
  / k:("VISIBLE"i / "INVISIBLE"i) {
    return {
      type: k.toLowerCase(),
      expr: k.toLowerCase()
    }
  }
  / index_comment

// MySQL 8.4 rejects COMMENT = 'x' on index definitions, so the index form has no symbol.
index_comment
  = k:KW_COMMENT __ c:literal_string {
    return {
      type: 'comment',
      keyword: k.toLowerCase(),
      symbol: null,
      value: c,
    }
  }

table_ref_list
  = head:(odbc_outer_join_ref / table_base) tail:table_ref* {
      tail.unshift(head);
      tail.forEach(tableInfo => {
        const { table, as } = tableInfo
        tableAlias[table] = table
        if (as) tableAlias[as] = table
        refreshColumnList(columnList)
      })
      return tail;
    }
  / lp:LPAREN+ __ head:table_base tail:table_ref* __ rp:RPAREN+ &{ return lp.length === rp.length } __ jt:table_ref* {
      tail.unshift(head);
      registerFromAliases(tail);
      registerFromAliases(jt);
      return {
        expr: tail,
        parentheses: {
          length: rp.length
        },
        joins: jt
      }
    }
  / g:table_group_nested __ jt:table_ref* {
      registerFromAliases(jt);
      return {
        expr: g.expr,
        parentheses: g.parentheses,
        joins: jt
      }
    }

// One parenthesized join group whose first item is a table or another group,
// such as the inner `(a JOIN b ON ...)` in `((a JOIN b ON ...) JOIN c ON ...)`.
// Each `(` opens one level, so nested groups keep their own JoinGroup node.
table_group_nested
  = LPAREN __ head:(table_base / table_group_nested) tail:table_ref* __ RPAREN {
      tail.unshift(head);
      registerFromAliases(tail);
      return { expr: tail, parentheses: { length: 1 }, joins: [] };
    }

// MySQL rejects a comma table that is followed by ON (`JOIN b, c ON x`, 1064). The
// negative lookahead makes the comma item fail there.
table_ref
  = __ COMMA __ t:(odbc_outer_join_ref / table_base / table_group_nested) !(__ KW_ON) { return t; }
  / __ t:table_join { return t; }

// ODBC outer join escape, `{ OJ a LEFT JOIN b ON ... }`. Inside the braces the
// tables are joined with join clauses only. A comma is a syntax error there.
odbc_outer_join_ref
  = '{' __ 'OJ'i !ident_part __ head:(odbc_outer_join_ref / table_base) tail:(__ odbc_inner_join)* __ '}' {
      return { expr: [head, ...tail.map(item => item[1])], odbc_outer_join: true };
    }

odbc_inner_join
  = op:natural_join_op __ t:(odbc_outer_join_ref / table_base) {
      t.join = op;
      return t;
    }
  / op:join_op __ t:(odbc_outer_join_ref / table_base) __ MY_KW_USING __ LPAREN __ head:ident_without_kw_type tail:(__ COMMA __ ident_without_kw_type)* __ RPAREN {
      t.join = op;
      t.using = createList(head, tail);
      return t;
    }
  / op:join_op __ t:(odbc_outer_join_ref / table_base) __ expr:on_clause? {
      // MySQL requires ON for LEFT and RIGHT joins inside the escape
      if (!expr && /^(LEFT|RIGHT) /.test(op)) error('LEFT and RIGHT joins inside { OJ ... } need an ON clause');
      t.join = op;
      t.on = expr;
      return t;
    }


// NATURAL joins take no ON or USING clause, so the join ends after the table
table_join
  = op:natural_join_op __ t:(table_base / table_group_operand) {
      // MySQL rejects an ODBC { OJ } escape as the operand of NATURAL JOIN
      const first = Array.isArray(t) ? t[0] : t;
      if (first.odbc_outer_join) error('{ OJ ... } is not allowed after NATURAL JOIN');
      t.join = op;
      return t;
    }
  / op:join_op __ t:(odbc_outer_join_ref / table_base / table_group_operand) __ MY_KW_USING __ LPAREN __ head:ident_without_kw_type tail:(__ COMMA __ ident_without_kw_type)* __ RPAREN {
      t.join = op;
      t.using = createList(head, tail);
      return t;
    }
  / op:join_op __ t:table_join_group __ expr:on_clause {
      // `a JOIN b JOIN c ON ... ON ...`: the inner joins form one operand of the outer join
      t.join = op;
      t.on = expr;
      return t;
    }
  / op:join_op __ t:table_group_operand __ jt:table_ref+ __ expr:on_clause {
      // `a JOIN (b JOIN c USING (id)) JOIN d ON ... ON ...`: a trailing ON closes the
      // outer join, so the inner joins belong to the group. Without that ON, the
      // alternative below leaves `JOIN d ON ...` at the top level.
      registerFromAliases(jt);
      t.joins = jt;
      t.join = op;
      t.on = expr;
      return t;
    }
  / op:join_op __ t:(odbc_outer_join_ref / table_base / table_group_operand) __ expr:on_clause? {
      // MySQL requires ON for LEFT and RIGHT joins outside { OJ } too
      if (!expr && /^(LEFT|RIGHT) /.test(op)) error('LEFT and RIGHT joins need an ON clause');
      t.join = op;
      t.on = expr;
      return t;
    }
  / op:join_op __ LPAREN __ stmt:set_op_stmt __ RPAREN __ alias:table_alias_clause? __ expr:on_clause? {
    if (!expr && /^(LEFT|RIGHT) /.test(op)) error('LEFT and RIGHT joins need an ON clause');
    stmt.parentheses = true;
    return {
      expr: stmt,
      as: alias,
      join: op,
      on: expr
    };
  }
// A parenthesized group with no trailing joins, used as the operand of a join
// keyword. Joins after the group are left to the caller, so they stay at the
// top level of `from` unless a trailing ON makes them part of the group.
table_group_operand
  = lp:LPAREN+ __ head:table_base tail:table_ref* __ rp:RPAREN+ &{ return lp.length === rp.length } {
      tail.unshift(head);
      registerFromAliases(tail);
      return {
        expr: tail,
        parentheses: {
          length: rp.length
        },
        joins: []
      }
    }
  / table_group_nested

// A table followed by one or more joins, used as the operand of an outer join
// that has its own ON clause. MySQL reads `a JOIN b JOIN c ON x ON y` as
// `a JOIN (b JOIN c ON x) ON y`, so this returns a parenthesized group.
table_join_group
  = head:table_base tail:table_ref+ {
      tail.unshift(head);
      registerFromAliases(tail);
      return { expr: tail, parentheses: { length: 1 }, joins: [] };
    }

//NOTE that, the table assigned to `var` shouldn't write in `table_join`
table_base
  = KW_DUAL !ident_part {
      return {
        type: 'dual'
      };
  }
  / t:json_table_func __ alias:table_alias_clause {
      return {
        expr: t,
        as: alias,
      };
    }
  / t:table_name __ parts:table_partition? __ alias:table_alias_clause? __ hints:index_hint_list? {
      if (t.type === 'var') {
        t.as = alias;
        return t;
      }
      const ref = {
        db: t.db,
        table: t.table,
        as: alias,
        ...getLocationObject(),
      };
      if (parts) ref.partition = parts;
      if (hints) ref.index_hints = hints;
      return ref;
    }
  / LPAREN __ t:table_name __ alias:table_alias_clause? __ r:RPAREN {
    const parentheses =  true
      if (t.type === 'var') {
        t.as = alias;
        t.parentheses = parentheses
        return t;
      }
      return {
        db: t.db,
        table: t.table,
        as: alias,
        parentheses,
      };
    }
  / stmt:value_clause __ alias:table_alias_clause? {
    return {
      expr: { type: 'values', values: stmt, prefix: 'row' },
      as: alias
    };
  }
  / l:('LATERAL'i)?  __ LPAREN __ stmt:(set_op_stmt / value_clause / table_stmt) __ RPAREN __ alias:table_alias_clause? cols:(__ LPAREN __ ident_list __ RPAREN)? {
      // table_stmt returns the full statement shape. Keep only its select, as set_op_stmt does.
      if (stmt.tableList) stmt = { ast: stmt.ast }
      if (Array.isArray(stmt)) stmt = { type: 'values', values: stmt, prefix: 'row' }
      stmt.parentheses = true;
      const result = {
        expr: stmt,
        as: alias
      }
      if (l) result.prefix = l;
      if (alias && cols) result.column_aliases = cols[3];
      return result
    }

// Partition selection on a table reference, `t PARTITION (p0, p1)`
// Partition names are identifiers. A string literal such as 'p0' is rejected.
table_partition
  = KW_PARTITION __ LPAREN __ head:table_ident_without_dq tail:(__ COMMA __ table_ident_without_dq)* __ RPAREN {
      return createList(head, tail);
    }

index_hint_list
  = head:index_hint tail:(__ index_hint)* {
    const hints = [head, ...tail.map(t => t[1])]
    // MySQL rejects USE INDEX and FORCE INDEX on the same table reference (ER 1221).
    const actions = new Set(hints.map(h => h.action))
    if (actions.has('USE') && actions.has('FORCE')) {
      error('Incorrect usage of USE INDEX and FORCE INDEX')
    }
    return hints
  }

index_hint
  = k:(KW_USE / KW_IGNORE / KW_FORCE) __ t:(KW_INDEX / KW_KEY) __ f:index_hint_for? __ LPAREN __ l:index_hint_names? __ RPAREN {
    // MySQL accepts an empty list only for USE INDEX (), not IGNORE or FORCE.
    if (!l && k[0].toUpperCase() !== 'USE') error(`${k[0].toUpperCase()} INDEX requires at least one index name`)
    return { action: k[0].toUpperCase(), type: t.toUpperCase(), for: f, indexes: l || [] }
  }

index_hint_for
  = KW_FOR __ 'JOIN'i { return 'JOIN' }
  / KW_FOR __ KW_ORDER __ KW_BY { return 'ORDER BY' }
  / KW_FOR __ KW_GROUP __ KW_BY { return 'GROUP BY' }

index_hint_names
  = head:index_hint_name tail:(__ COMMA __ index_hint_name)* {
    return createList(head, tail)
  }

// Index names in a hint: a backtick-quoted name (with `` as an escaped backtick), a bare
// identifier that is not a reserved word, or bare PRIMARY.
index_hint_name
  = "`" chars:("``" { return '`' } / [^`])* "`" { return chars.join('') }
  / !(name:ident_name &{ return indexHintReservedMap[name.toUpperCase()] === true }) n:ident_name { return n }

join_op
  = KW_LEFT __ KW_OUTER? __ KW_JOIN { return 'LEFT JOIN'; }
  / KW_RIGHT __ KW_OUTER? __ KW_JOIN { return 'RIGHT JOIN'; }
  / KW_CROSS __ KW_JOIN { return 'CROSS JOIN'; }
  / KW_STRAIGHT_JOIN { return 'STRAIGHT_JOIN'; }
  / (KW_INNER __)? KW_JOIN { return 'INNER JOIN'; }

natural_join_op
  = KW_NATURAL __ KW_LEFT __ KW_OUTER? __ KW_JOIN { return 'NATURAL LEFT JOIN'; }
  / KW_NATURAL __ KW_RIGHT __ KW_OUTER? __ KW_JOIN { return 'NATURAL RIGHT JOIN'; }
  / KW_NATURAL __ (KW_INNER __)? KW_JOIN { return 'NATURAL JOIN'; }

table_name
  = prefix:[_0-9]+ part:table_ident_without_dq tail:(__ DOT __ table_ident_without_dq)? {
      const dt = `${prefix.join('')}${part}`
      const obj = { db: null, table: dt }
      if (tail !== null) {
        obj.db = dt
        obj.table = tail[3]
      }
      return obj
    }
  / part:table_ident tail:(__ DOT __ table_ident_without_dq)? {
      const obj = { db: null, table: part }
      if (tail !== null) {
        obj.db = part
        obj.table = tail[3]
      }
      return obj
    }
  / v:var_decl {
      v.db = null;
      v.table = v.name;
      return v;
    }

on_clause
  = KW_ON __ e:or_and_expr { return e; }

where_clause
  = KW_WHERE __ e:expr {
    return e;
  }

with_rollup
  = KW_WITH __ 'ROLLUP'i {
    return {
      type: 'origin',
      value: 'with rollup'
    }
  }

group_by_clause
  = KW_GROUP __ KW_BY __ e:expr_list __ wr:with_rollup? {
    return {
      columns: e.value,
      modifiers: [wr],
    }
  }

column_ref_index
  = column_ref_list / literal_list

column_ref_list
  = head:column_ref tail:(__ COMMA __ column_ref)* {
      return createList(head, tail);
    }

having_clause
  = KW_HAVING __ e:expr { return e; }

partition_by_clause
  = KW_PARTITION __ KW_BY __ bc:column_clause { return bc; }

order_by_clause
  = KW_ORDER __ KW_BY __ l:order_by_list { return l; }

order_by_list
  = head:order_by_element tail:(__ COMMA __ order_by_element)* {
      return createList(head, tail);
    }

order_by_element
  = e:expr __ d:(KW_DESC / KW_ASC)? {
    const obj = { expr: e, type: d };
    return obj;
  }

number_or_param
  // LIMIT takes unsigned digits only. MySQL rejects signs, decimals, exponents and hex here.
  // MySQL 8.4 rejects values above 18446744073709551615 (1064). Leading zeros do not count toward the length.
  = s:$[0-9]+ ![.eExX_a-zA-Z] &{
    const t = s.replace(/^0+(?=[0-9])/, '')
    return t.length < 20 || (t.length === 20 && t <= '18446744073709551615')
  } {
    const n = Number(s)
    if (Number.isSafeInteger(n)) return { type: 'number', value: n }
    return { type: 'bigint', value: s }
  }
  / '?' {
    return {
      type: 'origin',
      value: '?'
    }
  }

limit_clause
  = KW_LIMIT __ i1:(number_or_param) __ tail:((COMMA / KW_OFFSET) __ number_or_param)? {
      const res = [i1];
      if (tail) res.push(tail[2]);
      return {
        seperator: tail && tail[0] && tail[0].toLowerCase() || '',
        value: res,
        ...getLocationObject(),
      };
    }

update_stmt
  = __ cte:with_clause? __ KW_UPDATE    oh:optimizer_hint_slot? __
    pr:dml_priority_list __
    ig:KW_IGNORE? __
    t:table_ref_list __
    KW_SET       __
    l:set_list   __
    w:where_clause? __
    or:order_by_clause? __
    lc:limit_clause? {
      const dbObj = {}
      if (t) {
        const targets = new Set()
        collectFromTables(Array.isArray(t) ? t : [t], targets, 'update')
        targets.forEach(key => tableList.add(key))
        flattenFromItems(Array.isArray(t) ? t : [t]).forEach(tableInfo => {
          const { db, table } = tableInfo
          if (db && table) dbObj[table] = db
        })
      }
      if(l) {
        l.forEach(col => {
          if (col.table) {
            const table = queryTableAlias(col.table)
            tableList.add(`update::${dbObj[table] || null}::${table}`)
          }
          columnList.add(`update::${col.table}::${col.column}`)
        });
      }
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          with: cte,
          type: 'update',
          ...(oh ? { optimizer_hints: oh } : {}),
          priority: pr,
          ignore: ig && ig[0].toLowerCase(),
          table: t,
          set: l,
          where: w,
          orderby: or,
          limit: lc,
        }
      };
    }

delete_using_clause
  = MY_KW_USING __ t:table_ref_list { return t }

// Single-table DELETE without a target list. MySQL 8.4 puts the alias before
// PARTITION here (`DELETE FROM t x PARTITION (p0)`), unlike SELECT/UPDATE.
// Joins and comma lists fall through to from_clause, which keeps their old handling.
delete_single_from
  = MY_KW_FROM __ t:table_name &{ return t.type === undefined } __ alias:table_alias_clause __ parts:table_partition !(__ (COMMA / join_op / natural_join_op / MY_KW_USING)) {
      const ref = {
        db: t.db,
        table: t.table,
        as: alias,
        partition: parts,
        ...getLocationObject(),
      };
      tableAlias[t.table] = t.table
      tableAlias[alias] = t.table
      refreshColumnList(columnList)
      return [ref];
    }
  / MY_KW_FROM __ t:table_name &{ return t.type === undefined } __ parts:table_partition !(__ (COMMA / join_op / natural_join_op / MY_KW_USING)) {
      const ref = {
        db: t.db,
        table: t.table,
        as: null,
        partition: parts,
        ...getLocationObject(),
      };
      tableAlias[t.table] = t.table
      refreshColumnList(columnList)
      return [ref];
    }

// One name in a multi-table DELETE target list: `t`, `db.t` or an alias, each with an
// optional `.*` suffix. Targets are names, not table references, so they take no alias,
// partition, index hints, joins, parentheses, derived tables or unquoted DUAL. The suffix
// carries no meaning, so it is not kept in the AST.
delete_target_name
  = !(KW_DUAL !ident_part) t:table_name &{ return t.type === undefined } (__ DOT __ STAR)? {
      return {
        db: t.db,
        table: t.table,
        as: null,
        ...getLocationObject(),
      };
    }

delete_target_list
  = head:delete_target_name tail:(__ COMMA __ delete_target_name)* {
      return createList(head, tail);
    }

// The three MySQL 8.4 DELETE forms. Each returns { t, f, u, w, or, l } where t is the explicit
// target list (or null), f is the FROM side and u the DELETE-level USING side.
//   Explicit targets: DELETE t1[.*], ... FROM table_references [WHERE]
//   USING:            DELETE FROM t1[.*], ... USING table_references [WHERE]
//   Single table:     DELETE FROM t [[AS] alias] [PARTITION (...)] [WHERE] [ORDER BY] [LIMIT]
delete_body
  = t:delete_target_list __ f:from_clause __ w:where_clause? {
      return { t, f, u: null, w, or: null, l: null };
    }
  / MY_KW_FROM __ f:delete_target_list __ u:delete_using_clause __ w:where_clause? {
      return { t: null, f, u, w, or: null, l: null };
    }
  / f:(delete_single_from / from_clause) __ w:where_clause? __ or:order_by_clause? __ l:limit_clause? {
      // MySQL rejects a comma list, a join, index hints, parentheses and a derived table here.
      const items = Array.isArray(f) ? f : [f]
      if (items.length > 1 || items[0].join) error('DELETE without a target list takes a single table. Use DELETE ... USING for joins')
      if (items[0].index_hints) error('Index hints are not allowed in a single-table DELETE')
      if (items[0].parentheses) error('DELETE FROM takes a table name without parentheses')
      // MySQL 8.4 DELETE takes one row count, with no offset form (`LIMIT 1,2` or `LIMIT 1 OFFSET 2`).
      if (l && l.seperator) error('DELETE LIMIT takes one row count. OFFSET and a comma offset are not allowed')
      if (items[0].type !== undefined || items[0].expr !== undefined || typeof items[0].table !== 'string') error('DELETE FROM takes a table name')
      return { t: null, f: items, u: null, w, or, l };
    }

// MySQL 8.4 DELETE takes LOW_PRIORITY and QUICK, in any order, and rejects HIGH_PRIORITY
// and DELAYED with 1064.
// Each word must end at an identifier boundary, so `quick1x` is a name and not QUICK + `1x`.
// Repeats are allowed. A repeated LOW_PRIORITY or QUICK is kept once, in first-seen order.
delete_modifier_word
  = k:$("LOW_PRIORITY"i / "QUICK"i / "IGNORE"i) !ident_part __ { return k.toUpperCase() }

delete_stmt
  = __ cte:with_clause? __ KW_DELETE !ident_part    oh:optimizer_hint_slot? __
    mods:delete_modifier_word* __
    b:delete_body {
      const pr = []
      let ig = null
      mods.forEach(m => {
        if (m === 'IGNORE') {
          ig = 'ignore'
        } else {
          const k = m.toLowerCase()
          if (!pr.includes(k)) pr.push(k)
        }
      })
      let { t, f, u, w, or, l } = b
      if (hasVarTableSlot(cte) || hasVarTableSlot(w) || [...(Array.isArray(f) ? f : [f]), ...(u ? (Array.isArray(u) ? u : [u]) : [])].some(item => isVarTableItem(item) || hasVarTableSlot(item))) {
        error('A variable cannot be used as a table name in DELETE')
      }
      const tables = Array.isArray(f) ? f : [f]
      // MySQL 8.4 has no unquoted DUAL in a DELETE source list (error 1064). DUAL inside a
      // subquery is not flattened here, so it stays valid.
      if (flattenFromItems(tables).some(item => item.type === 'dual')) error('DELETE does not accept DUAL')
      if (u && flattenFromItems(Array.isArray(u) ? u : [u]).some(item => item.type === 'dual')) error('DELETE does not accept DUAL')
      collectFromTables(tables, tableList, 'delete')
      // With a target list, every name in it is deleted from, even when it is joined
      if (t !== null) {
        t.forEach(target => {
          tableList.add(`delete::${target.db}::${target.table}`)
        })
      }
      // USING tables are read from. A name that is also a delete target stays delete only.
      if (u) collectFromTables(Array.isArray(u) ? u : [u], tableList, 'select')
      Array.from(tableList).forEach(entry => {
        if (entry.startsWith('select::')) {
          const key = entry.slice('select::'.length)
          if (tableList.has(`delete::${key}`)) tableList.delete(entry)
        }
      })
      flattenFromItems(tables).forEach(tableInfo => {
        const { table, join } = tableInfo
        if (table && !join) columnList.add(`delete::${table}::(.*)`);
      })
      // One implicit target, with or without USING, is marked with addition: true.
      if (t === null && f.length === 1) {
        const tableInfo = f[0]
        t = [{
          db: tableInfo.db,
          table: tableInfo.table,
          as: tableInfo.as,
          addition: true
        }]
      }
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          with: cte,
          type: 'delete',
          ...(oh ? { optimizer_hints: oh } : {}),
          priority: pr,
          quick: null,
          ignore: ig,
          table: t,
          from: f,
          using: u,
          where: w,
          orderby: or,
          limit: l,
        }
      };
    }
set_list
  = head:set_item tail:(__ COMMA __ set_item)* {
      return createList(head, tail);
    }

/**
 * here only use `additive_expr` to support 'col1 = col1+2'
 * if you want to use lower operator, please use '()' like below
 * 'col1 = (col2 > 3)'
 */
set_item
  = q:set_item_qualifier __ c:column_without_kw __ '=' __ v:expr {
      return { column: c, value: v, ...q };
  }
  / q:set_item_qualifier __ c:column_without_kw __ '=' __ KW_VALUES __ LPAREN __ v:column_ref __ RPAREN {
      return { column: c, value: v, ...q, keyword: 'values' };
  }

// Optional `tbl.` or `db.tbl.` prefix on a SET target column
set_item_qualifier
  = a:(ident __ DOT __) b:(ident __ DOT __)? {
      return b ? { db: a[0], table: b[0] } : { table: a[0] };
  }
  / '' { return { table: null } }

insert_value_clause
  = KW_VALUES __ l:insert_value_list { return { type: 'values', values: l } }
  / KW_VALUE __ l:insert_value_list { return { type: 'values', values: l } }
  / u:set_op_stmt {
      return u.ast
  }

// INSERT and REPLACE accept an empty row `()`. Standalone VALUES does not.
insert_value_list
  = head:insert_value_item tail:(__ COMMA __ insert_value_item)* {
      return createList(head, tail);
    }

insert_value_item
  = value_item
  / r:'ROW'i? __ LPAREN __ RPAREN {
      return { type: 'expr_list', value: [], prefix: r && r.toLowerCase() };
    }

insert_partition
  = table_partition

replace_stmt
  = KW_REPLACE oh:optimizer_hint_slot? __ pr:replace_priority? __ it:KW_INTO? __
    t:table_name __
    p:insert_partition? __
    body:(LPAREN __ c:(column_list / '' { return [] }) __ RPAREN __ v:insert_value_clause { return { c, v } }
      / v:insert_value_clause { return { c: null, v } }
      / KW_SET __ l:set_list { return { c: null, v: null, set: l } }) {
      if (t) {
        tableList.add(`insert::${t.db}::${t.table}`)
        t.as = null
      }
      const c = body.c
      const v = body.v
      if (c) {
        let table = t && t.table || null
        if (Array.isArray(v.values)) {
          v.values.forEach((row, idx) => {
            if (row.value.length != c.length) {
              throw new Error(`Error: column count doesn't match value count at row ${idx+1}`)
            }
          })
        }
        c.forEach(col => columnList.add(`insert::${table}::${col}`))
        if (c.length === 0) columnList.add(`insert::${table}::(.*)`)
      } else if (t) {
        columnList.add(`insert::${t.table}::(.*)`)
      }
      const prefix = [pr, it && 'into'].filter(x => x).join(' ')
      const ast = {
        type: 'replace',
        ...(oh ? { optimizer_hints: oh } : {}),
        table: [t],
        columns: c,
        partition: p,
        prefix,
        on_duplicate_update: null,
      }
      if (body.set) {
        ast.set = body.set
      } else {
        ast.values = v
      }
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast,
      };
    }

replace_priority
  = k:(KW_LOW_PRIORITY / KW_DELAYED) __ { return k[0].toLowerCase() }

replace_insert_stmt
  = ri:replace_insert &{ return ri === "insert" } oh:optimizer_hint_slot? __
    pr:insert_priority_list __
    ig:KW_IGNORE?  __
    it:KW_INTO? __
    t:table_name  __
    p:insert_partition? __ LPAREN __ c:(column_list / '' { return [] })  __ RPAREN __
    v:insert_value_clause __
    odp:on_duplicate_update_stmt? {
      if (t) {
        tableList.add(`insert::${t.db}::${t.table}`)
        t.as = null
      }
      if (c) {
        let table = t && t.table || null
        if(Array.isArray(v.values)) {
          v.values.forEach((row, idx) => {
            if(row.value.length != c.length) {
              throw new Error(`Error: column count doesn't match value count at row ${idx+1}`)
            }
          })
        }
        c.forEach(c => columnList.add(`insert::${table}::${c}`));
        if (c.length === 0) columnList.add(`insert::${table}::(.*)`);
      }
      const prefix = [...pr, ig && ig[0].toLowerCase(), it && it[0].toLowerCase()].filter(v => v).join(' ')
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: ri,
          ...(oh ? { optimizer_hints: oh } : {}),
          table: [t],
          columns: c,
          values: v,
          partition: p,
          prefix,
          on_duplicate_update: odp,
        }
      };
    }

insert_no_columns_stmt
  = ri:replace_insert &{ return ri === "insert" } oh:optimizer_hint_slot? __
    pr:insert_priority_list __
    ig:KW_IGNORE?  __
    it:KW_INTO?   __
    t:table_name  __
    p:insert_partition? __
    v:insert_value_clause __
    odp: on_duplicate_update_stmt? {
      if (t) {
        tableList.add(`insert::${t.db}::${t.table}`)
        columnList.add(`insert::${t.table}::(.*)`);
        t.as = null
      }
      const prefix = [...pr, ig && ig[0].toLowerCase(), it && it[0].toLowerCase()].filter(v => v).join(' ')
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: ri,
          ...(oh ? { optimizer_hints: oh } : {}),
          table: [t],
          columns: null,
          values: v,
          partition: p,
          prefix,
          on_duplicate_update: odp,
        }
      };
    }

insert_into_set
  = ri:replace_insert &{ return ri === "insert" } oh:optimizer_hint_slot? __
    pr:insert_priority_list __
    ig:KW_IGNORE?  __
    it:KW_INTO? __
    t:table_name  __
    p:insert_partition? __
    KW_SET       __
    l:set_list   __
    odp:on_duplicate_update_stmt? {
      if (t) {
        tableList.add(`insert::${t.db}::${t.table}`)
        columnList.add(`insert::${t.table}::(.*)`);
        t.as = null
      }
      const prefix = [...pr, ig && ig[0].toLowerCase(), it && it[0].toLowerCase()].filter(v => v).join(' ')
      return {
        tableList: Array.from(tableList),
        columnList: columnListTableAlias(columnList),
        ast: {
          type: ri,
          ...(oh ? { optimizer_hints: oh } : {}),
          table: [t],
          columns: null,
          partition: p,
          prefix,
          set: l,
          on_duplicate_update: odp,
        }
      };
    }

on_duplicate_update_stmt
  = a:insert_row_alias? __ KW_ON __ 'DUPLICATE'i __ KW_KEY __ KW_UPDATE __ s:set_list {
    return {
      keyword: 'on duplicate key update',
      row_alias: a,
      set: s
    }
  }

insert_row_alias
  = KW_AS __ n:(ident_name / quoted_ident) __ c:(LPAREN __ column_list __ RPAREN)? {
    return { name: n, columns: c && c[2] }
  }

replace_insert
  = KW_INSERT   { return 'insert'; }
  / KW_REPLACE  { return 'replace'; }

dml_priority_list
  = l:dml_priority* { return l }

// INSERT takes no QUICK. MySQL 8.4 rejects `INSERT QUICK` and `REPLACE QUICK` with 1064.
// MySQL 8.4 takes at most one priority keyword, and it must come before IGNORE.
insert_priority_list
  = l:insert_priority? { return l ? [l] : [] }

insert_priority
  = k:(KW_LOW_PRIORITY / KW_HIGH_PRIORITY / KW_DELAYED) __ { return k[0].toLowerCase() }

dml_priority
  = k:(KW_LOW_PRIORITY / KW_HIGH_PRIORITY / KW_DELAYED / KW_QUICK) __ { return k[0].toLowerCase() }

value_clause
  = KW_VALUES __ l:value_list  { return { type: 'values', values: l } }
  / KW_VALUE __ l:value_list  { return { type: 'values', values: l } }

value_list
  = head:value_item tail:(__ COMMA __ value_item)* {
      return createList(head, tail);
    }

value_item
  = r:'ROW'i? __ LPAREN __ l:expr_list  __ RPAREN {
      l.prefix = r && r.toLowerCase();
      return l;
    }

expr_list
  = head:expr tail:(__ COMMA __ expr)* {
      const el = { type: 'expr_list' };
      el.value = createList(head, tail);
      return el;
    }

// PASSWORD EXPIRE and PASSWORD REUSE take INTERVAL <integer> DAY only.
password_interval_days
  = KW_INTERVAL __ d:digits __ u:KW_UNIT_DAY {
    return {
      type: 'interval',
      expr: { type: 'number', value: Number(d) },
      unit: u.toLowerCase(),
    }
  }

interval_expr
  = KW_INTERVAL __
    e:expr __
    u:interval_unit {
      return {
        type: 'interval',
        expr: e,
        unit: u.toLowerCase(),
      }
    }

/**
 * From MySQL Manual
 * ---------------------------------------------------------------------------------------------------
 * * !
 * - (unary minus), ~ (unary bit inversion)
 * ^
 * *, /, DIV, %, MOD
 * -, +
 * <<, >>
 * &
 * |
 * = (comparison), <=>, >=, >, <=, <, <>, !=, IS, LIKE, REGEXP, IN, MEMBER OF
 * BETWEEN, CASE, WHEN, THEN, ELSE
 * NOT
 * AND, &&
 * XOR
 * OR, ||
 * = (assignment), :=                        |
 * ---------------------------------------------------------------------------------------------------
 */


expr
  = or_expr / set_op_stmt

binary_column_expr
  = head:expr tail:(__ (MY_KW_AND / MY_KW_OR / LOGIC_OPERATOR) __ expr)* {
    const ast = head.ast
    if (ast && ast.type === 'select') {
      if (!(head.parentheses_symbol || head.parentheses || head.ast.parentheses || head.ast.parentheses_symbol) || ast.columns.length !== 1) throw new Error('invalid column clause with select statement')
    }
    if (!tail || tail.length === 0) return head
    const len = tail.length
    let result = tail[len - 1][3]
    for (let i = len - 1; i >= 0; i--) {
      const left = i === 0 ? head : tail[i - 1][3]
      result = createBinaryExpr(tail[i][1], left, result)
    }
    return result
  }

or_and_expr
	= head:expr tail:(__ (MY_KW_AND / MY_KW_OR) __ expr)* {
    const len = tail.length
    let result = head
    for (let i = 0; i < len; ++i) {
      result = createBinaryExpr(tail[i][1], result, tail[i][3])
    }
    return result
  }

or_and_where_expr
	= head:expr tail:(__ (MY_KW_AND / MY_KW_OR / COMMA / LOGIC_OPERATOR) __ expr)* {
    const len = tail.length
    let result = head;
    let seperator = ''
    for (let i = 0; i < len; ++i) {
      if (tail[i][1] === ',') {
        seperator = ','
        if (!Array.isArray(result)) result = [result]
        result.push(tail[i][3])
      } else {
        result = createBinaryExpr(tail[i][1], result, tail[i][3]);
      }
    }
    if (seperator === ',') {
      const el = { type: 'expr_list' }
      el.value = Array.isArray(result) ? result : [result]
      return el
    }
    return result
  }

// MySQL precedence: OR < XOR < AND < NOT. Tails use `__` (not `___`) because
// comparison_expr already consumes the whitespace before a following AND/OR.
// `||` is OR in the default sql_mode (no PIPES_AS_CONCAT), at the same level, so
// `1 + 2 || 0` is `(1 + 2) || 0` and `1 || 0 AND 0` is `1 || (0 AND 0)`.
or_expr
  = head:xor_expr tail:(__ (MY_KW_OR / or_concatenation) __ xor_expr)* {
      return createBinaryExprChain(head, tail);
    }

// `||` is tried at the multiplicative level, as before, so a missing `||` is still reported
// there in syntax errors. When it is present, that level fails and or_expr takes it. The
// predicate in or_concatenation records no expectation, so error lists keep their order.
concat_at_or_level
  = OPERATOR_CONCATENATION &{ return false } { return '||' }

or_concatenation
  = &OPERATOR_CONCATENATION op:"||" { return op }

xor_expr
  = head:and_expr tail:(__ OPERATOR_XOR __ and_expr)* {
      return createBinaryExprChain(head, tail);
    }

and_expr
  = head:not_expr tail:(__ MY_KW_AND __ not_expr / __ OPERATOR_AND __ not_expr)* {
      return createBinaryExprChain(head, tail);
  }
//here we should use `NOT` instead of `comparision_expr` to support chain-expr
not_expr
  = comparison_expr
  / exists_expr
  / KW_NOT __ expr:not_expr {
      return createUnaryExpr('NOT', expr);
    }

comparison_expr
  = left:bit_or_expr __ rh:comparison_op_right? tail:(__ comparison_op_right)* {
      // comparison operators share one precedence level in MySQL and associate left to right,
      // so `1 MEMBER OF('[1]') = 1` and `1 = 1 MEMBER OF('[1]')` fold into nested binary exprs
      const apply = (l, r) => {
        if (r.type === 'arithmetic') {
          const chained = createBinaryExprChain(l, r.tail);
          return r.in ? createBinaryExpr(r.in.op, chained, r.in.right) : chained;
        }
        return createBinaryExpr(r.op, l, r.right);
      };
      if (rh === null) return left;
      let result = apply(left, rh);
      for (const t of tail) result = apply(result, t[1]);
      return result;
    }
  / literal_string
  / column_ref

exists_expr
  = op:exists_op __ LPAREN __ stmt:set_op_stmt __ RPAREN {
    stmt.parentheses = true;
    return createUnaryExpr(op, stmt);
  }

exists_op
  = nk:(KW_NOT __ KW_EXISTS) { return nk[0] + ' ' + nk[2]; }
  / KW_EXISTS

comparison_op_right
  = arithmetic_op_right
  / in_op_right
  / between_op_right
  / is_op_right
  / like_op_right
  / regexp_op_right
  / member_of_op_right
  / sounds_like_op_right

sounds_like_op_right
  = 'SOUNDS'i !ident_part __ MY_KW_LIKE __ right:bit_or_expr {
    return { op: 'SOUNDS LIKE', right: right };
  }

member_of_op_right
  = 'MEMBER'i !ident_part __ 'OF'i !ident_part __ LPAREN __ e:expr __ RPAREN {
    return { op: 'MEMBER OF', right: { type: 'expr_list', value: [e], parentheses: true } };
  }

arithmetic_op_right
  = l:(__ arithmetic_comparison_operator __ bit_or_expr)+ &{ return !l.some(x => isBadQuantifiedOperand(x[3], x[1])) } __ i:in_op_right? {
      return { type: 'arithmetic', tail: l, in: i };
    }

arithmetic_comparison_operator
  = "<=>" / ">=" / ">" / "<=" / "<>" / "<" / "=" / "!="

is_op_right
  = KW_IS __ right:(KW_UNKNOWN_LITERAL / bit_or_expr) {
      return { op: 'IS', right: right };
    }
  / (KW_IS __ KW_NOT) __ right:(KW_UNKNOWN_LITERAL / bit_or_expr) {
      return { op: 'IS NOT', right: right };
  }

KW_UNKNOWN_LITERAL
  = 'UNKNOWN'i !ident_part { return { type: 'origin', value: 'UNKNOWN' } }

between_op_right
  = op:between_or_not_between_op __  begin:bit_or_expr __ MY_KW_AND __ end:bit_or_expr {
      return {
        op: op,
        right: {
          type: 'expr_list',
          value: [begin, end]
        }
      };
    }

between_or_not_between_op
  = nk:(KW_NOT __ KW_BETWEEN) { return nk[0] + ' ' + nk[2]; }
  / KW_BETWEEN

like_op
  = nk:(KW_NOT __ MY_KW_LIKE) { return nk[0] + ' ' + nk[2]; }
  / MY_KW_LIKE

regexp_op
  = n: KW_NOT? __ k:(KW_REGEXP / KW_RLIKE) {
    return n ? `${n} ${k}` : k
  }
escape_op
  = kw:'ESCAPE'i __ c:(literal_string / literal_null) {
    // => { type: 'ESCAPE'; value: literal_string }
    return {
      type: 'ESCAPE',
      value: c,
    }
  }

// SHOW BINLOG EVENTS takes a bare file name after IN. Expression IN requires a parenthesized list.
show_binlog_in
  = KW_IN __ e:literal_string { return { op: 'IN', right: e }; }

// The FROM position is a number, not a table name.
show_binlog_from
  = MY_KW_FROM __ n:literal_numeric { return n; }

in_op
  = nk:(KW_NOT __ KW_IN) { return nk[0] + ' ' + nk[2]; }
  / KW_IN

regexp_op_right
  = op:regexp_op __ b:'BINARY'i? __ e:(func_call / literal_string / literal_null / column_ref) {
    return  { op: b ? `${op} ${b}` :  op, right: e };
  }

// A signed 0x or 0b literal is one unary operand. Ordered choice commits to this branch, so a later
// arithmetic or IN tail fails the parse, as MySQL 8.4 does. Without this branch, `literal` reads `-0x01`
// as the number `-0` and leaves `x01` to become the column alias.
like_op_right
  = op:like_op __ right:(signed_hex_bit_operand / literal / comparison_expr) &{ return !isBadQuantifiedOperand(right, 'LIKE') } __ es:escape_op? {
      if (es) right.escape = es
      return { op: op, right: right };
    }

// The &(...) guard repeats the sign and literal test without consuming. Peggy does not record
// expected-token entries inside a lookahead, so inputs that are not a signed 0x or 0b literal fail
// with the same expected list as before this rule existed.
signed_hex_bit_operand
  = &{ return /^[-+](?:0x[0-9a-f]+|0b[01]+)(?![0-9a-z_$\u0080-\uffff])/i.test(input.slice(offset(), offset() + 4096)) }
    &([-+] (bit_literal_0b / ls:literal_string &{ return ls.type === 'full_hex_string' } { return ls }) !ident_part !(__ signed_hex_forbidden_tail))
    s:[-+] e:(bit_literal_0b / ls:literal_string &{ return ls.type === 'full_hex_string' } { return ls }) {
      return createUnaryExpr(s, e)
    }

// Tails that MySQL 8.4 rejects after a signed hex or bit operand. When one follows, this branch
// fails silently and the literal branch handles the input as frozen Peggy does. Valid tails such as
// AND, OR, ||, &&, =, IS, AS, ESCAPE, COLLATE and bare aliases are not listed.
signed_hex_forbidden_tail
  = '-' !'-'
  / '+'
  / '*' !'/'
  / '/' !'*'
  / '%'
  / '^'
  / '|' !'|'
  / '&' !'&'
  / '<<'
  / '>>'
  / ('DIV'i / 'MOD'i / 'IN'i / 'BETWEEN'i) !ident_part

in_op_right
  = op:in_op __ LPAREN  __ l:expr_list __ RPAREN {
      return { op: op, right: l };
    }
  / op:in_op __ LPAREN __ t:table_stmt __ RPAREN {
      return { op: op, right: { type: 'expr_list', value: [{ ast: t.ast }] } };
    }
  / op:in_op __ LPAREN __ v:value_clause __ RPAREN {
      return { op: op, right: { type: 'expr_list', value: [v] } };
    }

bit_or_expr
  = head:bit_and_expr tail:(__ bit_or_operator __ bit_and_expr)* {
      return createBinaryExprChain(head, tail);
    }

bit_or_operator
  = '|' !'|' { return '|' }

bit_and_expr
  = head:shift_expr tail:(__ bit_and_operator __ shift_expr)* {
      return createBinaryExprChain(head, tail);
    }

bit_and_operator
  = '&' !'&' { return '&' }

shift_expr
  = head:additive_expr tail:(__ shift_operator __ additive_expr)* {
      return createBinaryExprChain(head, tail);
    }

shift_operator
  = '<<' / '>>'

additive_expr
  = head: additive_head
    tail:(__ additive_operator  __ additive_operand)*
    &{ return leadingIntervalChainValid(head, tail) } {
      if (tail && tail.length && head.type === 'column_ref' && head.column === '*') throw new Error(JSON.stringify({
        message: 'args could not be star column in additive expr',
        ...getLocationObject(),
      }))
      return createBinaryExprChain(head, tail);
    }

// A bare INTERVAL is accepted as the leading operand only when a `+` follows.
// The predicate on additive_expr checks the rest of the leading run.
additive_head
  = i:interval_lead &(__ '+') { return i }
  / multiplicative_expr

// A leading INTERVAL, optionally under unary operators (`-INTERVAL 1 DAY + NOW()`).
// MySQL does not accept unary operators on an INTERVAL anywhere else.
interval_lead
  = interval_expr
  / op:unary_operator __ e:interval_lead { return createUnaryExpr(op, e) }

// Right operand of + or -. INTERVAL may start it, and the ^ and
// multiplicative operators may follow (`NOW() + INTERVAL 1 DAY * 2`).
additive_operand
  = head:bit_xor_interval_expr
    tail:(__ (expr_multiplicative_operator / concat_at_or_level) __ bit_xor_expr)* {
      return createBinaryExprChain(head, tail)
    }

bit_xor_interval_expr
  = head:(interval_expr / unary_expr_or_primary)
    tail:(__ '^' __ unary_expr_or_primary)* {
      return createBinaryExprChain(head, tail)
    }

additive_operator
  = "+" / "-"

multiplicative_expr
  = head:bit_xor_expr
    tail:(__ (expr_multiplicative_operator / concat_at_or_level) __ bit_xor_expr)* {
      return createBinaryExprChain(head, tail)
    }

expr_multiplicative_operator
  = "*" / "/" / "%"
  / k:$("div"i / "mod"i) !ident_part {
    return k.toUpperCase()
  }

multiplicative_operator
  = "*" / "/" / "%" / "||"
  / k:$("div"i / "mod"i) !ident_part {
    return k.toUpperCase()
  }
  / '&' / '>>' / '<<' / '^' / '|'

bit_xor_expr
  = head:unary_expr_or_primary
    tail:(__ '^' __ unary_expr_or_primary)* {
      return createBinaryExprChain(head, tail)
    }

unary_expr_or_primary
  = KW_BINARY __ e:unary_expr_or_primary {
    return createUnaryExpr('BINARY', e)
  }
  / jsonb_expr
  / op:(unary_operator) tail:(__ unary_expr_or_primary) {
    // if (op === '!') op = 'NOT'
    return createUnaryExpr(op, tail[1])
  }

unary_operator
  = '!' / '-' / '+' / '~'

jsonb_expr
  = head:primary __ tail: (__ (DOUBLE_ARROW / SINGLE_ARROW) __  primary)* __ ce:(collate_expr)? {
    // => primary | binary_expr
    let result = head
    if (tail && tail.length > 0) result = createBinaryExprChain(head, tail)
    if (ce) result.collate = ce
    return result
  }

// ODBC escape: {d '2020-01-02'}, {t '10:00:00'}, {ts '2020-01-02 10:00:00'}
odbc_datetime_literal
  = '{' __ k:('ts'i / 'd'i / 't'i) !ident_part __ ca:("'" single_char* "'") __ '}' {
    return { type: k.toLowerCase() === 'd' ? 'date' : k.toLowerCase() === 't' ? 'time' : 'timestamp', value: ca[1].join('') };
  }

// 0b101 bit literal
bit_literal_0b
  = '0b'i b:[01]+ !ident_part {
    return { type: 'bit_string', prefix: null, value: b.join('') };
  }

primary
  = aggr_func
  / fulltext_search
  / func_call
  / cast_expr
  / quantified_table_func
  / case_expr
  / odbc_datetime_literal
  / literal_basic
  / bit_literal_0b
  / n:literal_numeric !ident_part { return n }
  / column_ref
  / LPAREN __ va:var_decl __ s:KW_ASSIGN __ e:expr __ RPAREN {
    return {
      type: 'assign',
      left: va,
      symbol: s,
      right: e,
      parentheses: true,
    }
  }
  / LPAREN __ list:or_and_where_expr __ RPAREN {
    list.parentheses = true
    return list
  }
  / var_decl
  / 'DEFAULT'i !ident_part {
    return {
      type: 'origin',
      value: 'default'
    }
  }
  / __ prepared_symbol:'?' {
    return {
      type: 'origin',
      value: prepared_symbol
    }
  }

// A reserved word as the first qualifier before a backquoted part is a syntax error in MySQL
// (`mod.`a``, 1064). Both column_ref forms below check it.
reserved_qualifier_before_quoted
  = w:ident_name __ DOT __ backticks_quoted_ident &{ return RESERVED_QUALIFIER_WORDS.has(w.toUpperCase()) }

column_ref
  = !reserved_qualifier_before_quoted db:(ident_name / backticks_quoted_ident) __ DOT __ tbl:(ident_name / backticks_quoted_ident) __ DOT __ col:column_without_kw ce:(__ collate_expr)? {
      columnList.add(`select::${typeof db === 'object' ? db.value : db}::${typeof tbl === 'object' ? tbl.value : tbl}::${col}`);
      return {
        type: 'column_ref',
        db: db,
        table: tbl,
        column: col,
        ...quotedStarFlag(col),
        collate: ce && ce[1],
        ...getLocationObject(),
      };
    }
  / !reserved_qualifier_before_quoted tbl:(ident_name / backticks_quoted_ident) __ DOT __ col:column_without_kw ce:(__ collate_expr)? {
      columnList.add(`select::${typeof tbl === 'object' ? tbl.value : tbl}::${col}`);
      return {
        type: 'column_ref',
        table: tbl,
        column: col,
        ...quotedStarFlag(col),
        collate: ce && ce[1],
        ...getLocationObject(),
      };
    }
  / col:column ce:(__ collate_expr)? {
      columnList.add(`select::null::${col}`);
      return {
        type: 'column_ref',
        table: null,
        column: col,
        ...quotedStarFlag(col),
        collate: ce && ce[1],
        ...getLocationObject(),
      };
    }

column_list
  = head:column tail:(__ COMMA __ column)* {
      return createList(head, tail);
    }
ident_name_type
  = n:ident_name {
    return { type: 'default', value: n }
  }
ident_without_kw_type
  = ident_name_type / quoted_ident_type

ident_type
  = name:ident_name !{ return reservedMap[name.toUpperCase()] === true; } {
      return { type: 'default', value: name }
    }
  / quoted_ident_type
ident_without_kw
  = ident_name / quoted_ident
ident
  = name:ident_name !{ return reservedMap[name.toUpperCase()] === true; } {
      return name;
    }
  / quoted_ident
ident_list
  = head:ident tail:(__ COMMA __ ident)* {
      return createList(head, tail)
    }
alias_ident
  = name:ident_name !{
      if (reservedMap[name.toUpperCase()] === true) throw new Error("Error: "+ JSON.stringify(name)+" is a reserved word, can not as alias clause");
      return false
    } {
      return name;
    }
  / name:quoted_ident {
      return name;
    }

quoted_ident_type
  = double_quoted_ident / single_quoted_ident / backticks_quoted_ident

quoted_ident
  = v:(double_quoted_ident / single_quoted_ident / backticks_quoted_ident) {
    return v.value
  }

double_quoted_ident
  = '"' chars:[^"]+ '"' {
    return {
      type: 'double_quote_string',
      value: chars.join('')
    }
  }

single_quoted_ident
  = "'" chars:[^']* "'" {
    return {
      type: 'single_quote_string',
      value: chars.join('')
    }
  }

backticks_quoted_ident
  = "`" chars:([^`\\] / escape_char)+ "`" {
    return {
      type: 'backticks_quote_string',
      value: chars.join('')
    }
  }

column_without_kw
  = name:column_name {
    return name;
  }
  / backticks_quoted_ident_value

column
  = name:column_name !{ return reservedMap[name.toUpperCase()] === true; } { return name; }
  / n:backticks_quoted_ident {
    return n.value
  }

column_name
  =  dollar_ident_name
  / !([0-9]+ !column_part) start:ident_start parts:column_part* { return start + parts.join(''); }
  / start:digits parts:column_part+ { return start + parts.join(''); }

ident_name
  = dollar_ident_name
  / !([0-9]+ !ident_part) start:ident_start parts:ident_part* { return start + parts.join(''); }

// MySQL accepts a leading $ in an identifier (for example $a, $1, $), but not a
// second $ (for example $a$, $$, $a$b). Not a variable: MySQL has no $ variables.
dollar_ident_name
  = '$' parts:[A-Za-z0-9_\u0080-\uffff]* !'$' { return '$' + parts.join(''); }

// ident_start, ident_part, column_part moved after common symbol imports

aggr_func
  = aggr_fun_count
  / aggr_fun_smma
  / aggr_fun_stat
  / aggr_fun_json

aggr_fun_stat
  = name:KW_STAT_AGGR __ LPAREN __ d:KW_DISTINCT? __ e:or_and_expr __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: name,
        args: d ? { distinct: d, expr: e } : { expr: e },
        over: bc,
        ...getLocationObject(),
      };
    }

KW_STAT_AGGR
  = n:$('STDDEV_SAMP'i / 'STDDEV_POP'i / 'STDDEV'i / 'STD'i / 'VARIANCE'i / 'VAR_SAMP'i / 'VAR_POP'i / 'BIT_AND'i / 'BIT_OR'i / 'BIT_XOR'i) !ident_part {
    return n.toUpperCase()
  }

aggr_fun_smma
  = name:KW_SUM_MAX_MIN_AVG  __ LPAREN __ d:KW_DISTINCT? __ e:or_and_expr __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: name,
        args: d ? { distinct: d, expr: e } : { expr: e },
        over: bc,
        ...getLocationObject(),
      };
    }

aggr_fun_json
  = name:'JSON_ARRAYAGG'i !ident_part __ LPAREN __ e:json_agg_arg __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: 'JSON_ARRAYAGG',
        args: {
          expr: e
        },
        over: bc,
        ...getLocationObject(),
      };
    }
  / name:'JSON_OBJECTAGG'i !ident_part __ LPAREN __ k:json_agg_arg __ COMMA __ v:json_agg_arg __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: 'JSON_OBJECTAGG',
        args: {
          expr: { type: 'expr_list', value: [k, v] }
        },
        over: bc,
        ...getLocationObject(),
      };
    }

json_agg_arg
  = e:or_and_expr &{ return !(e.expr && e.expr.column === '*') } { return e; }

KW_SUM_MAX_MIN_AVG
  = KW_SUM / KW_MAX / KW_MIN / KW_AVG

on_update_current_timestamp
  = KW_ON __ KW_UPDATE __ kw:(KW_CURRENT_TIMESTAMP / KW_LOCALTIMESTAMP / KW_LOCALTIME) __ l:(LPAREN __ expr_list? __ RPAREN)? {
    const parentheses = l ? true : false
    const expr = l ? l[2] : null
    return {
      type: 'on update',
      keyword: kw,
      parentheses,
      expr,
    }
  }
  / KW_ON __ KW_UPDATE __ kw:'NOW'i __ LPAREN __ expr:expr_list? __ RPAREN {
    return {
      type: 'on update',
      keyword: kw,
      parentheses: true,
      expr,
    }
  }

over_partition
  = 'OVER'i __ aws:as_window_specification {
    return {
      type: 'window',
      as_window_specification: aws,
    }
  }

window_clause
  = 'WINDOW'i __ l:named_window_expr_list {
    // => { keyword: 'window'; type: 'window', expr: named_window_expr_list; }
    return {
      keyword: 'window',
      type: 'window',
      expr: l,
    }
  }

named_window_expr_list
  = head:named_window_expr tail:(__ COMMA __ named_window_expr)* {
    // => named_window_expr[]
      return createList(head, tail);
    }

named_window_expr
  = nw:ident_name __ KW_AS __ anw:as_window_specification {
    // => { name: ident_name;  as_window_specification: as_window_specification; }
    return {
      name: nw,
      as_window_specification: anw,
    }
  }

as_window_specification
  = ident_name
  / LPAREN __ ws:window_specification? __ RPAREN {
    return {
      window_specification: ws || {},
      parentheses: true
    }
  }

window_specification
  = nm:window_base_name? __ bc:partition_by_clause? __ l:order_by_clause? __ w:window_frame_clause? {
    return {
      name: nm,
      partitionby: bc,
      orderby: l,
      window_frame_clause: w,
    }
  }

// Name of an existing window used as the base of an inline specification: OVER (w ORDER BY id)
window_base_name
  = !(('PARTITION'i / 'ORDER'i / 'ROWS'i / 'RANGE'i / 'GROUPS'i) !ident_start) n:ident_name { return n }

window_specification_frameless
  = bc:partition_by_clause? __ l:order_by_clause? {
    return {
      name: null,
      partitionby: bc,
      orderby: l,
      window_frame_clause: null
    }
  }

window_frame_clause
  = u:window_frame_unit __ op:KW_BETWEEN __ p:window_frame_bound __ MY_KW_AND __ f:window_frame_bound {
    const left = {
      type: 'origin',
      value: u,
    }
    const right = {
      type: 'expr_list',
      value: [p, f]
    }
    return createBinaryExpr(op, left, right)
  }
  / u:window_frame_unit __ s:window_frame_start {
    return {
      type: u,
      expr: s
    }
  }

window_frame_unit
  = KW_ROWS { return 'rows' }
  / 'RANGE'i !ident_start { return 'range' }

window_frame_start
  = i:interval_expr __ k:'PRECEDING'i {
    return { ...i, suffix: { type: 'origin', value: 'PRECEDING' } }
  }
  / s:window_frame_value __ 'PRECEDING'i {
    s.value += ' PRECEDING'
    return s
  }
  / window_frame_current_row

window_frame_bound
  = i:interval_expr __ k:('PRECEDING'i / 'FOLLOWING'i) {
    return { ...i, suffix: { type: 'origin', value: k.toUpperCase() } }
  }
  / s:window_frame_value __ k:('PRECEDING'i / 'FOLLOWING'i) {
    s.value += ` ${k.toUpperCase()}`
    return s
  }
  / window_frame_current_row

window_frame_current_row
  = 'CURRENT'i __ 'ROW'i {
    return { type: 'origin', value: 'current row', ...getLocationObject() }
  }

window_frame_value
  = s:'UNBOUNDED'i {
    return { type: 'origin', value: s.toUpperCase(), ...getLocationObject() }
  }
  / literal_numeric

aggr_fun_count
  = name:KW_COUNT __ LPAREN __ arg:count_only_arg __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: name,
        args: arg,
        over: bc,
        ...getLocationObject(),
      };
    }
  / name:KW_GROUP_CONCAT __ LPAREN __ arg:count_arg __ RPAREN __ bc:over_partition? {
      return {
        type: 'aggr_func',
        name: name,
        args: arg,
        over: bc,
        ...getLocationObject(),
      };
    }

// COUNT takes *, [ALL] one expression, or DISTINCT with a comma list. A bare comma list without
// DISTINCT is a syntax error in MySQL 8.4, so the count_arg rule that GROUP_CONCAT still uses is
// not shared here.
count_only_arg
  = e:star_expr { return { expr: e, ...getLocationObject() }; }
  / d:KW_DISTINCT? __ c:or_and_where_expr &{ return d !== null || !(c.type === 'expr_list' && !c.parentheses) } __ or:order_by_clause? __ s:concat_separator? {
    return {
      distinct: d,
      expr: c,
      orderby: or,
      separator: s,
      ...getLocationObject()
    };
  }
  / KW_ALL __ e:star_expr { return { expr: e, ...getLocationObject() }; }
  / KW_ALL __ c:or_and_where_expr &{ return !(c.type === 'expr_list' && !c.parentheses) } __ or:order_by_clause? __ s:concat_separator? {
    return {
      distinct: null,
      expr: c,
      orderby: or,
      separator: s,
      ...getLocationObject()
    };
  }

// The value of CHECKSUM and DELAY_KEY_WRITE, kept as the text the statement used. MySQL 8.4 takes
// any unsigned number here (ulong_num): integer, decimal, float with exponent, 0x hex or X'..' hex.
// Binary 0b and b'..' literals, signs and strings are syntax errors.
boolean_table_option_value
  = n:$('0x'i [0-9A-Fa-f]+) !ident_part { return n }
  / n:$('X'i "'" [0-9A-Fa-f]* "'") { return n }
  / n:$(([0-9]+ ('.' [0-9]*)? / '.' [0-9]+) ('e'i [+-]? [0-9]+)?) !ident_part { return n }

concat_separator
  = kw:'SEPARATOR'i? __ s:literal_string {
    return {
      keyword: kw,
      value: s
    }
  }

count_arg
  = e:star_expr { return { expr: e, ...getLocationObject() }; }
  / d:KW_DISTINCT? __ c:or_and_where_expr __ or:order_by_clause? __ s:concat_separator? {
    return {
      distinct: d,
      expr: c,
      orderby: or,
      separator: s,
      ...getLocationObject()
    };
  }

star_expr
  = "*" { return { type: 'star', value: '*' }; }

convert_args
  = c:proc_additive_expr __ COMMA __ t:cast_target_base {
    // CHAR(n) CHARACTER SET x keeps the origin node that CONVERT has always produced.
    // Other charset forms (CHARSET, ASCII, UNICODE, BINARY) use the same origin node with
    // the clause text in its value, since origin nodes cannot hold a keyword suffix list.
    if (t.suffix && t.suffix.length) {
      const cs = t.suffix
      if (cs[0].value === 'CHARACTER SET') {
        return {
          type: 'expr_list',
          value: [c, { type: 'origin', value: t.dataType, suffix: { prefix: 'CHARACTER SET', ...cs[1] } }],
        }
      }
      return {
        type: 'expr_list',
        value: [c, { type: 'origin', value: [t.dataType, ...cs.map(s => s.value)].join(' ') }],
      }
    }
    return {
      type: 'expr_list',
      value: [c, { type: 'datatype', ...t }],
    }
  }
  / c:or_and_where_expr __ MY_KW_USING __ d:ident_name {
    c.suffix = `USING ${d.toUpperCase()}`
    return {
      type: 'expr_list',
      value: [c]
    }
  }
extract_filed
  = f:(
    'YEAR_MONTH'i / 'DAY_HOUR'i / 'DAY_MINUTE'i / 'DAY_SECOND'i / 'DAY_MICROSECOND'i / 'HOUR_MINUTE'i / 'HOUR_SECOND'i/ 'HOUR_MICROSECOND'i / 'MINUTE_SECOND'i / 'MINUTE_MICROSECOND'i / 'SECOND_MICROSECOND'i / 'TIMEZONE_HOUR'i / 'TIMEZONE_MINUTE'i
    / 'CENTURY'i / 'DAY'i / 'DATE'i / 'DECADE'i / 'DOW'i / 'DOY'i / 'EPOCH'i / 'HOUR'i / 'ISODOW'i / 'ISOWEEK'i / 'ISOYEAR'i / 'MICROSECONDS'i / 'MICROSECOND'i / 'MILLENNIUM'i / 'MILLISECONDS'i / 'MINUTE'i / 'MONTH'i / 'QUARTER'i / 'SECOND'i / 'TIME'i / 'TIMEZONE'i / 'WEEK'i / 'YEAR'i
  ) {
    return f
  }
// DATE_ADD(expr, INTERVAL expr unit) and DATE_SUB(...). The second argument
// must be the bare INTERVAL form. ADDDATE and SUBDATE also accept a bare
// INTERVAL as the second argument, and their other forms use func_call.
date_interval_func_call
  = name:proc_func_name &{ return isDateAddFuncName(name) } __ LPAREN __ a:expr __ COMMA __ i:interval_expr __ RPAREN __ bc:over_partition? {
    return {
      type: 'function',
      name: name,
      args: { type: 'expr_list', value: [a, i] },
      over: bc,
      ...getLocationObject(),
    }
  }
  / name:proc_func_name &{ return isDateArithFuncName(name) } __ LPAREN __ a:expr __ COMMA __ i:interval_expr __ RPAREN __ bc:over_partition? {
    return {
      type: 'function',
      name: name,
      args: { type: 'expr_list', value: [a, i] },
      over: bc,
      ...getLocationObject(),
    }
  }

extract_func
  = kw:KW_EXTRACT __ LPAREN __ f:extract_filed __ MY_KW_FROM __ t:(KW_TIMESTAMP / KW_INTERVAL / KW_TIME / KW_DATE) __ s:expr __ RPAREN {
    return {
        type: kw.toLowerCase(),
        args: {
          field: f,
          cast_type: t,
          source: s,
        },
        ...getLocationObject(),
    }
  }
  / kw:KW_EXTRACT __ LPAREN __ f:extract_filed __ MY_KW_FROM __ s:expr __ RPAREN {
    return {
        type: kw.toLowerCase(),
        args: {
          field: f,
          source: s,
        },
        ...getLocationObject(),
    }
  }
  / 'DATE_TRUNC'i __  LPAREN __ e:expr __ COMMA __ f:extract_filed __ RPAREN {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: 'date_trunc' }]},
        args: { type: 'expr_list', value: [e, { type: 'origin', value: f }] },
        over: null,
        ...getLocationObject(),
      };
  }

trim_position
  = 'BOTH'i / 'LEADING'i / 'TRAILING'i

trim_rem
  = p:trim_position? __ rm:expr? __ k:MY_KW_FROM {
    let value = []
    if (p) value.push({type: 'origin', value: p })
    if (rm) value.push(rm)
    value.push({type: 'origin', value: 'from' })
    return {
      type: 'expr_list',
      value,
    }
  }

trim_func_clause
  = 'trim'i __ LPAREN __ tr:trim_rem? __ s:expr __ RPAREN {
    let args = tr || { type: 'expr_list', value: [] }
    args.value.push(s)
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: 'trim' }]},
        args,
        ...getLocationObject(),
    };
  }

// POSITION(substr IN str). The first argument stops at additive_expr so the IN keyword
// is not consumed as a comparison operator.
position_func_clause
  = 'POSITION'i __ LPAREN __ sub:additive_expr __ KW_IN __ str:expr __ RPAREN {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: 'position' }]},
        args: { type: 'expr_list', value: [sub, str] },
        over: null,
        separator: ' IN ',
        ...getLocationObject(),
    };
  }

// SUBSTRING(str FROM pos [FOR len]). The FROM and FOR keywords stop the expression
// before they are consumed as operators, so the args stay plain expressions.
substring_func_clause
  = 'SUBSTRING'i __ LPAREN __ str:additive_expr __ MY_KW_FROM __ pos:additive_expr __ len:(KW_FOR __ additive_expr)? __ RPAREN {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: 'substring' }]},
        args: { type: 'expr_list', value: len ? [str, pos, len[2]] : [str, pos] },
        over: null,
        separator: len ? [{ type: 'origin', value: 'FROM' }, { type: 'origin', value: 'FOR' }] : ' FROM ',
        ...getLocationObject(),
    };
  }

func_call
  = extract_func / trim_func_clause / position_func_clause / substring_func_clause
  / date_interval_func_call
  / 'convert'i __ LPAREN __ l:convert_args __ RPAREN {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: 'convert' }] },
        args: l,
        ...getLocationObject(),
    };
  }
  / json_value_func
  / kw:$('UTC_TIMESTAMP'i / 'UTC_TIME'i / 'UTC_DATE'i) !ident_part __ args:(LPAREN __ expr_list? __ RPAREN)? {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: kw.toUpperCase() }] },
        args: args ? (args[2] || { type: 'expr_list', value: [] }) : undefined,
        over: null,
        ...getLocationObject(),
    }
  }
  / 'GET_FORMAT'i __ LPAREN __ t:(KW_DATE / KW_TIME / KW_DATETIME / KW_TIMESTAMP) __ COMMA __ f:expr __ RPAREN {
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: 'GET_FORMAT' }] },
      args: { type: 'expr_list', value: [{ type: 'origin', value: t.toLowerCase() }, f] },
      over: null,
      ...getLocationObject(),
    };
  }
  / 'CHAR'i __ LPAREN __ l:expr_list __ MY_KW_USING __ cs:ident_name __ RPAREN {
    l.value[l.value.length - 1].suffix = `USING ${cs.toUpperCase()}`
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: 'CHAR' }] },
      args: l,
      over: null,
      ...getLocationObject(),
    };
  }
  / name:scalar_func __ LPAREN __ l:expr_list? __ RPAREN __ bc:over_partition? {
      return {
        type: 'function',
        name: { name: [{ type: 'default', value: name }] },
        args: l ? l: { type: 'expr_list', value: [] },
        over: bc,
        ...getLocationObject(),
      };
    }
  / f:(scalar_time_func / KW_CURRENT_USER) {
    return {
        type: 'function',
        name: { name: [{ type: 'origin', value: f }] },
        over: null,
        ...getLocationObject(),
    }
  }
  / !('trim'i !ident_part LPAREN) name:proc_func_name &{ return !reservedFunctionName[name.name[0] && name.name[0].value.toLowerCase()] && !isDateAddFuncName(name) && !isBareCastName(name) } __ LPAREN __ l:or_and_where_expr? __ RPAREN __ bc:over_partition? {
    if (l && l.type !== 'expr_list') l = { type: 'expr_list', value: [l] }
    if (((name.name[0] && name.name[0].value.toUpperCase() === 'TIMESTAMPDIFF') || (name.name[0] && name.name[0].value.toUpperCase() === 'TIMESTAMPADD')) && l.value && l.value[0]) l.value[0] = { type: 'origin', value: l.value[0].column }
      return {
        type: 'function',
        name: name,
        args: l ? l: { type: 'expr_list', value: [] },
        over: bc,
        ...getLocationObject(),
      };
    }
json_value_func
  = n:'JSON_VALUE'i !ident_part __ LPAREN __ json:expr __ COMMA __ path:expr __ returning:json_returning? __ clauses:json_value_on_clauses __ RPAREN {
    return {
      type: 'function',
      name: { name: [{ type: 'default', value: n }] },
      args: { type: 'expr_list', value: [json, path] },
      returning,
      on_empty: clauses.on_empty,
      on_error: clauses.on_error,
      over: null,
      ...getLocationObject(),
    };
  }

json_returning
  = 'RETURNING'i !ident_part __ s:signedness (__ KW_INTEGER)? {
    return { type: 'datatype', dataType: s };
  }
  / 'RETURNING'i !ident_part __ d:character_string_type __ create_option_character_set_kw __ cs:ident_without_kw_type {
    return { type: 'datatype', ...d, charset: cs.value };
  }
  / 'RETURNING'i !ident_part __ d:data_type {
    return { type: 'datatype', ...d };
  }

json_value_on_clauses
  = empty:(c:json_on_clause &{ return c.type === 'on empty' } { return c })? __ err:(c:json_on_clause &{ return c.type === 'on error' } { return c })? {
    return { on_empty: empty, on_error: err };
  }

json_table_on_clauses
  = a:json_on_clause b:(__ json_on_clause)? &{ return !b || b[1].type !== a.type } {
    const clauses = b ? [a, b[1]] : [a];
    return {
      on_empty: clauses.find(c => c.type === 'on empty') || null,
      on_error: clauses.find(c => c.type === 'on error') || null,
    };
  }
  / "" { return { on_empty: null, on_error: null }; }

json_on_clause
  = b:json_on_behavior __ KW_ON __ k:('EMPTY'i / 'ERROR'i) !ident_part {
    return { type: 'on ' + k.toLowerCase(), behavior: b.behavior, value: b.value };
  }

json_on_behavior
  = 'ERROR'i !ident_part { return { behavior: 'ERROR', value: null }; }
  / 'NULL'i !ident_part { return { behavior: 'NULL', value: null }; }
  / 'DEFAULT'i !ident_part __ v:json_default_value { return { behavior: 'DEFAULT', value: v }; }

json_default_value
  = literal_string
  / literal_bool
  / literal_numeric
  / sign:'-' __ n:literal_numeric { return createUnaryExpr(sign, n); }

json_table_func
  = 'JSON_TABLE'i !ident_part __ LPAREN __ json:expr __ COMMA __ path:literal_string __ 'COLUMNS'i !ident_part __ LPAREN __ columns:json_table_column_list __ RPAREN __ RPAREN {
    return { type: 'json_table', json, path, columns };
  }

json_table_column_list
  = head:json_table_column tail:(__ COMMA __ json_table_column)* {
    return createList(head, tail);
  }

json_table_column
  = name:column __ 'FOR'i !ident_part __ 'ORDINALITY'i !ident_part {
    return { type: 'ordinality', name };
  }
  / 'NESTED'i !ident_part __ ('PATH'i !ident_part __)? path:literal_string __ 'COLUMNS'i !ident_part __ LPAREN __ columns:json_table_column_list __ RPAREN {
    return { type: 'nested', path, columns };
  }
  / name:column __ datatype:data_type __ exists:('EXISTS'i !ident_part __)? 'PATH'i !ident_part __ path:literal_string __ clauses:json_table_on_clauses {
    return { type: 'column', name, datatype, exists: exists !== null, path, on_empty: clauses.on_empty, on_error: clauses.on_error };
  }

scalar_time_func
  = KW_CURRENT_DATE
  / KW_CURRENT_TIME
  / KW_CURRENT_TIMESTAMP
  / KW_LOCALTIMESTAMP
  / KW_LOCALTIME
scalar_func
  = scalar_time_func
  / KW_CURRENT_USER
  / KW_USER
  / KW_SESSION_USER
  / KW_SYSTEM_USER

// MySQL 8.4 CAST and CONVERT target types, a whitelist. Each form was checked on the
// server with PREPARE: a form MySQL rejects with 1064 is not listed here, even when the
// generic data_type rule accepts it (INT, VARCHAR, DOUBLE(10,2), MEDIUMTEXT, and so on).
// CAST also takes a trailing ARRAY (a multi-valued index cast) after any of these targets.
// CONVERT does not, so convert_args uses cast_target_base directly.
cast_target
  = t:cast_target_base a:(__ KW_ARRAY)? {
    return a ? { ...t, array_suffix: true } : t
  }

cast_target_base
  = cast_char_byte_target
  / cast_char_target
  / cast_binary_target
  / cast_nchar_target
  / cast_sign_target
  / cast_temporal_target
  / cast_decimal_target
  / cast_float_target
  / cast_geometry_target
  / t:KW_JSON { return { dataType: t } }

cast_length
  = LPAREN __ l:$([0-9]+) __ RPAREN { return parseInt(l, 10) }

// Charset clause after CHAR: CHARACTER SET x, CHARSET x, ASCII, UNICODE or BINARY.
// The CHARACTER SET and CHARSET forms keep the charset name in a second node.
cast_charset_clause
  = cs:create_option_character_set_kw __ v:ident_without_kw_type {
    return [{ type: 'origin', value: cs }, v]
  }
  / 'CHARSET'i !ident_part __ v:ident_without_kw_type {
    return [{ type: 'origin', value: 'CHARSET' }, v]
  }
  / c:$('ASCII'i / 'UNICODE'i / 'BINARY'i) !ident_part {
    return [{ type: 'origin', value: c.toUpperCase() }]
  }

// MySQL specific: CHAR BYTE and CHAR(n) BYTE mean BINARY. A bare CHAR BYTE is binary(1).
// CAST and CONVERT take any length here, e.g. CAST(x AS CHAR(256) BYTE).
cast_char_byte_target
  = KW_CHAR n:(__ cast_length)? __ 'BYTE'i !ident_part {
    return { dataType: 'BINARY', length: n ? n[1] : 1, parentheses: true, suffix: [] }
  }

cast_char_target
  = t:KW_CHAR n:(__ cast_length)? cs:(__ cast_charset_clause)? {
    if (cs) return { dataType: n ? `${t}(${n[1]})` : t, suffix: cs[1] }
    if (n) return { dataType: t, length: n[1], parentheses: true, suffix: null }
    return { dataType: t }
  }

cast_binary_target
  = t:KW_BINARY n:(__ cast_length)? {
    if (!n) return { dataType: t }
    return { dataType: t, length: n[1], parentheses: true, suffix: [] }
  }

cast_nchar_target
  = t:KW_NCHAR n:(__ cast_length)? {
    if (!n) return { dataType: t }
    return { dataType: t, length: n[1], parentheses: true, suffix: null }
  }

cast_sign_target
  = t:(KW_SIGNED / KW_UNSIGNED) __ KW_INTEGER? {
    return { dataType: t }
  }

cast_temporal_target
  = t:KW_DATETIME n:(__ cast_length)? {
    if (!n) return { dataType: t }
    return { dataType: t, length: n[1], parentheses: true, suffix: [] }
  }
  / t:KW_DATE { return { dataType: t } }
  / t:KW_TIME n:(__ cast_length)? {
    if (!n) return { dataType: t, suffix: null }
    return { dataType: t, length: n[1], parentheses: true, suffix: null }
  }
  / t:KW_YEAR { return { dataType: t } }

cast_decimal_target
  = t:(KW_DECIMAL / KW_DEC) __ LPAREN __ m:$([0-9]+) __ COMMA __ d:$([0-9]+) __ RPAREN {
    return { dataType: t, length: parseInt(m, 10), scale: parseInt(d, 10), parentheses: true, suffix: [] }
  }
  / t:(KW_DECIMAL / KW_DEC) __ LPAREN __ m:$([0-9]+) __ RPAREN {
    return { dataType: t, length: parseInt(m, 10), scale: null, parentheses: true, suffix: [] }
  }
  / t:(KW_DECIMAL / KW_DEC) {
    return { dataType: t, suffix: [] }
  }

// FLOAT8 takes no precision. DOUBLE takes no precision. DOUBLE PRECISION is returned
// as written, and the CAST rule maps it to DOUBLE the way the old rule did.
cast_float_target
  = KW_FLOAT8 { return { dataType: 'FLOAT8', suffix: [] } }
  / t:(KW_FLOAT4 / KW_FLOAT) n:(__ cast_length)? {
    if (!n) return { dataType: t, suffix: [] }
    return { dataType: t, length: n[1], scale: null, parentheses: true, suffix: [] }
  }
  / KW_DOUBLE __ KW_PRECISION { return { dataType: 'DOUBLE PRECISION', suffix: [] } }
  / t:KW_DOUBLE { return { dataType: t, suffix: [] } }
  / t:KW_REAL { return { dataType: t, suffix: [] } }

cast_geometry_target
  = t:(KW_POINT / KW_LINESTRING / KW_POLYGON / KW_MULTIPOINT / KW_MULTILINESTRING / KW_MULTIPOLYGON / KW_GEOMETRYCOLLECTION) {
    return { dataType: t }
  }

cast_expr
  = c:KW_CAST __ LPAREN __ e:expr __ KW_AS __ t:cast_target __ RPAREN {
    return {
      type: 'cast',
      keyword: c.toLowerCase(),
      expr: e,
      symbol: 'as',
      target: [t.dataType === 'DOUBLE PRECISION' ? { ...t, dataType: 'DOUBLE' } : t]
    };
  }

literal_basic
  = intro:charset_introducer __ s:literal_string ca:(__ collate_expr)? {
    s.prefix = intro
    if (ca) s.suffix = { collate: ca[1] }
    return s
  }
  / b:('binary'i / '_binary'i)? __ s:literal_string ca:(__ collate_expr)? {
    if (b) s.prefix = b.toLowerCase()
    if (ca) s.suffix = { collate: ca[1] }
    return s
  }
  / literal_bool
  / literal_null
  / literal_datetime

charset_introducer
  = '_' cs:$([a-zA-Z] [a-zA-Z0-9_]*) &(__ ("'" / '"')) { return `_${cs}` }

literal
  = literal_basic / literal_numeric


// literal_list, literal_null, literal_not_null, literal_bool, literal_numeric
// are imported from common/literal/basic.pegjs
@import 'common/literal/basic.pegjs'

// literal_string is imported from common/literal/string-basic.pegjs
@import 'common/literal/string-basic.pegjs'

// MySQL specific: DATETIME 'literal' is rejected by MySQL 8.4 (syntax error),
// so only DATE, TIME and TIMESTAMP typed literals are accepted here.
literal_datetime
  = type:(KW_TIME / KW_DATE / KW_TIMESTAMP) __ ca:("'" single_char* "'") {
      return { type: type.toLowerCase(), value: ca[1].join('') };
    }
  / type:(KW_TIME / KW_DATE / KW_TIMESTAMP) __ ca:("\"" single_quote_char* "\"") {
      return { type: type.toLowerCase(), value: ca[1].join('') };
    }

// MySQL specific: single_quote_char has extra [\n] at the end
single_quote_char
  = [^"\\\0-\x1F\x7f]
  / escape_char
  / [\n]

single_char
  = [^'\\] // remove \0-\x1F\x7f pnCtrl char [^'\\\0-\x1F\x7f]
  / escape_char

escape_char
  = "\\'"  { return "\\'";  }
  / '\\"'  { return '\\"';  }
  / "\\\\" { return "\\\\"; }
  / "\\/"  { return "\\/";  }
  / "\\b"  { return "\b"; }
  / "\\f"  { return "\f"; }
  / "\\n"  { return "\n"; }
  / "\\r"  { return "\r"; }
  / "\\t"  { return "\t"; }
  / "\\u" h1:hexDigit h2:hexDigit h3:hexDigit h4:hexDigit {
      return String.fromCharCode(parseInt("0x" + h1 + h2 + h3 + h4));
    }
  / "\\" { return "\\"; }
  / "''" { return "''" }
  / '""' { return '""' }
  / '``' { return '``' }

// line_terminator moved after common symbol imports

// MySQL specific: number rules with bigint support
number
  = "." digits:digits exp:exp {
    // leading-dot literal such as .5E0; same value and text form as 0.5E0
    return '0.' + digits + exp;
  }
  / "." digits:digits {
    // leading-dot literal such as .5; same value as 0.5
    const numStr = '0.' + digits;
    const num = parseFloat(numStr);
    if (num.toString() === numStr) return num;
    return numStr;
  }
  / int_:int frac:frac exp:exp {
    return int_ + frac + exp;
  }
  / int_:int frac:frac {
    const numStr = int_ + frac;
    const num = parseFloat(numStr);
    if (num.toString() === numStr) return num;
    return numStr;
  }
  / int_:int exp:exp {
    return int_ + exp;
  }
  / int_:int {
    if (isBigInt(int_)) return {
      type: 'bigint',
      value: int_
    }
    return parseFloat(int_);
  }

int
  = digits
  / digit:digit
  / op:("-" / "+" ) digits:digits { return op + digits; }
  / op:("-" / "+" ) digit:digit { return op + digit; }

frac
  = "." digits:digits? {
    if (!digits) return ''
    return "." + digits;
  }

exp
  = e:e digits:digits { return e + digits; }

digits
  = digits:digit+ { return digits.join(""); }

digit = [0-9]

hexDigit
  = [0-9a-fA-F]

e
  = e:[eE] sign:[+-]? { return e + (sign !== null ? sign: ''); }


// All KW_ keywords imported from common/keyword/core.pegjs

// Import common modules
@import 'common/keyword/core.pegjs'
@import 'common/symbol.pegjs'
@import 'common/expression/case.pegjs'

// MySQL whitespace and comment rules. These replace common/comment.pegjs, which other dialects
// share. In MySQL, `--` starts a comment only when a space, a control character or the end of
// input follows it. `1--2` is subtraction, so `--2` is not a comment.
whitespace =
  [ \t\n\r]

EOL
  = EOF
  / [\n\r]+

EOF = !.

char = .

__
  = (whitespace / comment)*

___
  = (whitespace / comment)+

comment
  = block_comment
  / line_comment
  / pound_sign_comment

block_comment
  = "/*" (!"*/" char)* "*/"

line_comment
  = "--" &([\x00-\x20\x7f] / EOF) (!EOL char)*

pound_sign_comment
  = "#" (!EOL char)*

keyword_comment
  = k:KW_COMMENT __ s:KW_ASSIGIN_EQUAL? __ c:literal_string {
    // => { type: 'comment'; keyword: 'comment'; symbol: '='; value: literal_string; }
    return {
      type: k.toLowerCase(),
      keyword: k.toLowerCase(),
      symbol: s,
      value: c,
    }
  }

// MySQL specific: OPERATOR_XOR and LOGIC_OPERATOR with XOR
OPERATOR_XOR = 'XOR'i !ident_part { return 'XOR' }

// MySQL specific keyword boundaries. A word followed by a MySQL identifier character (`OR1`,
// `FROM$x`, `LIKE_y`) is not the keyword. Return values match the shared KW_* rules in common/keyword/core.pegjs.
MY_KW_OR = "OR"i !ident_part { return 'OR'; }
MY_KW_AND = "AND"i !ident_part { return 'AND'; }
MY_KW_XOR = "XOR"i !ident_part { return 'XOR'; }
MY_KW_LIKE = "LIKE"i !ident_part { return 'LIKE'; }
MY_KW_FROM = "FROM"i !ident_part
MY_KW_USING = "USING"i !ident_part
LOGIC_OPERATOR = OPERATOR_CONCATENATION / OPERATOR_AND / OPERATOR_XOR

// MySQL specific: ident_start, ident_part, column_part, line_terminator rules
// MySQL identifier characters: ASCII letters, digits, `_`, `$` and every code point from U+0080 up.
// An identifier may start with a digit (`1abc`). A name made only of digits is not an identifier.
// Keyword rules use `!ident_start`, so a keyword followed by any of these characters is not a keyword.
ident_start = [A-Za-z0-9_\u0080-\uffff]
ident_part  = [A-Za-z0-9_$\u0080-\uffff]
column_part  = [A-Za-z0-9_:$\u0080-\uffff]
line_terminator = [\n\r]

// MySQL specific: COLUMN keyword. The shared KW_COLUMN only checks ident_start, so `column1` would lex as COLUMN + 1.
KW_COLUMN_WORD = "COLUMN"i !ident_part { return 'COLUMN' }

interval_unit
  = KW_UNIT_YEAR
  / KW_UNIT_QUARTER
  / KW_UNIT_MONTH
  / KW_UNIT_WEEK
  / KW_UNIT_DAY
  / KW_UNIT_HOUR
  / KW_UNIT_MINUTE
  / KW_UNIT_SECOND
  / KW_UNIT_MICROSECOND
  / KW_UNIT_SECOND_MICROSECOND
  / KW_UNIT_MINUTE_MICROSECOND
  / KW_UNIT_MINUTE_SECOND
  / KW_UNIT_HOUR_MICROSECOND
  / KW_UNIT_HOUR_SECOND
  / KW_UNIT_HOUR_MINUTE
  / KW_UNIT_DAY_MICROSECOND
  / KW_UNIT_DAY_SECOND
  / KW_UNIT_DAY_MINUTE
  / KW_UNIT_DAY_HOUR
  / KW_UNIT_YEAR_MONTH

//begin procedure extension
proc_stmts
  = proc_stmt*

proc_stmt
  = &{ varList = []; return true; } __ s:(assign_stmt / return_stmt) {
      return { stmt: s, vars: varList };
    }

// MySQL uses expr instead of proc_expr for assign_stmt to support CAST expressions
assign_stmt_list
  = head:assign_stmt tail:(__ COMMA __ assign_stmt)* {
    return createList(head, tail);
  }

assign_stmt
  = !(KW_SET __ (KW_ASSIGN / KW_ASSIGIN_EQUAL)) va:(var_decl / without_prefix_var_decl) __ s:(KW_ASSIGN / KW_ASSIGIN_EQUAL) __ e:expr {
    return {
      type: 'assign',
      left: va,
      symbol: s,
      right: e
    };
  }

// Top-level SET only. MySQL accepts a bare ON or OFF as the whole value of a
// system variable (`SET autocommit = on`), but rejects it for user variables
// (`SET @x = on`) and inside expressions (`SET autocommit = on + 0`).
set_stmt_assign_list
  = head:set_stmt_assign tail:(__ COMMA __ set_stmt_assign)* {
    return createList(head, tail);
  }

set_stmt_assign
  = va:set_stmt_sys_var __ s:(KW_ASSIGN / KW_ASSIGIN_EQUAL) __ e:set_stmt_sys_value {
    return {
      type: 'assign',
      left: va,
      symbol: s,
      right: e
    };
  }
  / !literal_numeric a:assign_stmt { return a; }

set_stmt_sys_var
  = p:KW_VAR__PRE_AT_AT d:without_prefix_var_decl {
    return { type: 'var', ...d, prefix: p };
  }
  / !literal_numeric v:without_prefix_var_decl { return v; }

set_stmt_sys_value
  = KW_ON &set_stmt_value_end { return { type: 'bool', value: true }; }
  / KW_OFF &set_stmt_value_end { return { type: 'bool', value: false }; }
  / expr

set_stmt_value_end
  = __ (COMMA / SEMICOLON / !.)

select_assign_stmt
  = va:(var_decl / without_prefix_var_decl) __ s:KW_ASSIGN __ e:expr {
    return {
      type: 'assign',
      left: va,
      symbol: s,
      right: e
    };
  }


return_stmt
  = KW_RETURN __ e:proc_expr {
      return { type: 'return', expr: e };
    }

proc_expr
  = select_stmt
  / proc_join
  / proc_additive_expr
  / proc_array

proc_additive_expr
  = head:proc_multiplicative_expr
    tail:(__ additive_operator  __ proc_multiplicative_expr)* {
      return createBinaryExprChain(head, tail);
    }

proc_multiplicative_expr
  = head:proc_primary
    tail:(__ multiplicative_operator  __ proc_primary)* {
      return createBinaryExprChain(head, tail);
    }

proc_join
  = lt:var_decl __ op:join_op  __ rt:var_decl __ expr:on_clause {
      return {
        type: 'join',
        ltable: lt,
        rtable: rt,
        op: op,
        on: expr
      };
    }

proc_primary
  = proc_func_call_args
  / literal
  / var_decl
  / column_ref
  / proc_fun_call_without_args
  / '?' {
      return { type: 'origin', value: '?' };
    }
  / LPAREN __ e:proc_additive_expr __ RPAREN {
      e.parentheses = true;
      return e;
    }

proc_func_name
  = dt:(ident_name_type / backticks_quoted_ident) tail:(__ DOT __ ((ident_name_type / backticks_quoted_ident)))? {
      const result = { name: [dt] }
      if (tail !== null) {
        result.schema = dt
        result.name = [tail[3]]
      }
      return result
    }

proc_func_call_args
  = name:proc_func_name __ LPAREN __ l:proc_primary_list? __ RPAREN {
      //compatible with original func_call
      return {
        type: 'function',
        name: name,
        args: {
          type: 'expr_list',
          value: l
        },
        ...getLocationObject(),
      };
    }
proc_fun_call_without_args
  = name:proc_func_name {
    return {
        type: 'function',
        name: name,
        args: null,
        ...getLocationObject(),
      };
  }
proc_func_call
  = proc_func_call_args / proc_fun_call_without_args

proc_primary_list
  = head:proc_primary tail:(__ COMMA __ proc_primary)* {
      return createList(head, tail);
    }

proc_array =
  LBRAKE __ l:proc_primary_list __ RBRAKE {
    return { type: 'array', value: l };
  }

var_decl_list
  = head:var_decl tail:(__ COMMA __ var_decl)* {
    return createList(head, tail)
  }

// MySQL has only @ and @@ user/system variables. A leading $ is an identifier
// (see ident_name), so it must not reach this rule.
var_decl
  = p: KW_VAR__PRE_AT_AT d: without_prefix_var_decl {
    return {
      type: 'var',
      ...d,
      prefix: p
    };
  }
  / p: KW_VAR__PRE_AT d: user_var_decl {
    return {
      type: 'var',
      ...d,
      prefix: p
    };
  }
  / p: (KW_VAR__PRE_AT_AT / KW_VAR__PRE_AT) q: quoted_var_name {
    return {
      type: 'var',
      name: q.name,
      members: [],
      quoted: q.quoted,
      prefix: p
    };
  }
  / p: KW_VAR__PRE_AT d: var_dot_name {
    return {
      type: 'var',
      name: d,
      members: [],
      prefix: p
    };
  }

// A user variable name that starts with a dot, `@.1`, `@.x` or `@.`. Only a single `@` takes this
// form, `@@.1` is a syntax error in MySQL. As with var_numeric_name, MySQL reads the whole run of
// name characters and dots as one name, so the name is the source text and members stays empty.
var_dot_name
  = $('.' (ident_part / '.')*)

// A single-@ user variable. MySQL accepts an empty member here (`@a.`, `@a..b`), which it rejects
// for `@@` and for a bare name, so only this rule allows it. Each member is a run of name
// characters, as in mem_chain.
user_var_decl
  = !([0-9]) name:ident_name m:user_mem_chain {
    //push for analysis
    varList.push(name);
    return {
      type: 'var',
      name: name,
      members: m,
      prefix: null,
    };
  }
  / n:var_numeric_name {
    return {
      type: 'var',
      name: n,
      members: [],
      quoted: null,
      prefix: null,
    }
  }

user_mem_chain
  = l:('.' $(ident_part*))* {
    const s = [];
    for (let i = 0; i < l.length; i++) {
      s.push(l[i][1]);
    }
    return s;
  }

without_prefix_var_decl
  = !([0-9]) name:ident_name m:mem_chain {
    //push for analysis
    varList.push(name);
    return {
      type: 'var',
      name: name,
      members: m,
      prefix: null,
    };
  }
  / n:var_numeric_name {
    return {
      type: 'var',
      name: n,
      members: [],
      quoted: null,
      prefix: null,
    }
  }

// A user variable name that starts with a digit. MySQL reads the whole run of name characters
// and dots as one name, so `@1.5` is the name "1.5" and `@01` keeps its leading zero. The name
// is the source text, never a number.
var_numeric_name
  = $([0-9] (ident_part / '.')*)

// A quoted user variable name, `@`x``, `@'x'` or `@"x"`. The name is the text between the
// delimiters, as written. A doubled delimiter stays doubled, and a backslash escape stays as
// written, so sqlify can write the same text back.
quoted_var_name
  = '`' n:$(('``' / [^`])+) '`' { return { name: n, quoted: '`' } }
  / "'" n:$(("''" / '\\' . / [^'\\])+) "'" { return { name: n, quoted: "'" } }
  / '"' n:$(('""' / '\\' . / [^"\\])+) '"' { return { name: n, quoted: '"' } }

// Each member after a dot is a run of name characters that may start with a digit (`@@a.1`,
// `SET a.1`). It is never empty here: `SET a. = 1` and `SELECT @@a..b` are syntax errors in MySQL.
mem_chain
  = l:('.' $(ident_part+))* {
    const s = [];
    for (let i = 0; i < l.length; i++) {
      s.push(l[i][1]);
    }
    return s;
  }

mysql_character_n_type
  = KW_CHARACTER __ LPAREN __ l:[0-9]+ __ RPAREN {
    return { dataType: 'CHAR', length: parseInt(l.join(''), 10), parentheses: true }
  }

// MySQL reads a bare CHARACTER as CHAR (char(1)) and rejects CHARACTER VARYING without a length
// (ERROR 1064). The shared character_string_type writes CHARACTER VARYING for a bare CHARACTER, so
// this rule reads the VARYING keyword itself. Whitespace and comments between the tokens are
// skipped by __, so they never change the result.
mysql_character_string_type
  = mysql_character_keyword_type
  / !KW_CHARACTER t:character_string_type { return t }

mysql_character_keyword_type
  = KW_CHARACTER __ v:('VARYING'i !ident_part)? num:(__ LPAREN __ [0-9]+ __ RPAREN __ ('ARRAY'i)?)?
    &{ return v === null || num !== null } {
    const dataType = v === null ? 'CHAR' : 'CHARACTER VARYING'
    if (num === null) return { dataType }
    return {
      dataType,
      length: parseInt(num[3].join(''), 10),
      parentheses: true,
      suffix: num[7] && ['ARRAY']
    }
  }

mysql_national_type
  = 'NATIONAL'i !ident_part __ t:(KW_CHAR / KW_CHARACTER / KW_VARCHAR) __ LPAREN __ l:[0-9]+ __ RPAREN {
    return { dataType: t === 'VARCHAR' ? 'VARCHAR' : 'CHAR', length: parseInt(l.join(''), 10), parentheses: true }
  }

// MySQL accepts ZEROFILL before UNSIGNED or SIGNED (INT ZEROFILL UNSIGNED). The shared
// numeric_type_suffix only takes the UNSIGNED ZEROFILL order. The AST keeps that order.
mysql_numeric_suffix
  = s:numeric_type_suffix sw:(&{ return s.length === 1 && s[0] === 'ZEROFILL' } __ w:signedness __ { return w })? {
    return sw ? [sw, 'ZEROFILL'] : s
  }

mysql_middleint_type
  = 'MIDDLEINT'i !ident_part __ LPAREN __ l:[0-9]+ __ RPAREN __ s:mysql_numeric_suffix? {
    return { dataType: 'MEDIUMINT', length: parseInt(l.join(''), 10), scale: null, parentheses: true, suffix: s }
  }
  / 'MIDDLEINT'i !ident_part __ s:mysql_numeric_suffix? __ {
    return { dataType: 'MEDIUMINT', suffix: s }
  }

mysql_int_alias_type
  = t:mysql_int_alias __ LPAREN __ l:[0-9]+ __ RPAREN __ s:mysql_numeric_suffix? {
    return { dataType: t, length: parseInt(l.join(''), 10), scale: null, parentheses: true, suffix: s }
  }
  / t:mysql_int_alias __ s:mysql_numeric_suffix? __ {
    return { dataType: t, suffix: s }
  }

mysql_int_alias
  = k:('INT1'i / 'INT2'i / 'INT3'i / 'INT8'i) !ident_part {
    return { INT1: 'TINYINT', INT2: 'SMALLINT', INT3: 'MEDIUMINT', INT8: 'BIGINT' }[k.toUpperCase()]
  }

mysql_float8_type
  = 'FLOAT8'i !ident_part __ LPAREN __ l:[0-9]+ __ r:(COMMA __ [0-9]+) __ RPAREN __ s:mysql_numeric_suffix? {
    return { dataType: 'DOUBLE', length: parseInt(l.join(''), 10), scale: parseInt(r[2].join(''), 10), parentheses: true, suffix: s }
  }
  / 'FLOAT8'i !ident_part __ s:mysql_numeric_suffix? __ {
    return { dataType: 'DOUBLE', suffix: s }
  }

mysql_fixed_type
  = 'FIXED'i !ident_part __ LPAREN __ l:[0-9]+ __ r:(COMMA __ [0-9]+)? __ RPAREN __ s:mysql_numeric_suffix? {
    return { dataType: 'DECIMAL', length: parseInt(l.join(''), 10), scale: r && parseInt(r[2].join(''), 10), parentheses: true, suffix: s }
  }
  / 'FIXED'i !ident_part __ s:mysql_numeric_suffix? __ {
    return { dataType: 'DECIMAL', suffix: s }
  }

mysql_long_type
  = 'LONG'i !ident_part __ 'VARCHAR'i !ident_part {
    return { dataType: 'MEDIUMTEXT' }
  }
  / 'LONG'i !ident_part {
    return { dataType: 'MEDIUMTEXT' }
  }

data_type
  = mysql_national_type
  / mysql_long_type
  / mysql_middleint_type
  / mysql_int_alias_type
  / mysql_float8_type
  / mysql_fixed_type
  / mysql_character_n_type
  / mysql_char_byte_type
  / mysql_character_string_type
  / valid_numeric_type
  / mysql_year_suffix_type
  / mysql_datetime_type
  / json_type
  / text_type
  / enum_type
  / boolean_type
  / binary_type
  / mysql_blob_length_type
  / blob_type
  / geometry_type

// MySQL specific: a column CHAR BYTE or CHAR(n) BYTE is a BINARY column, and a bare CHAR BYTE is binary(1).
// MySQL rejects n above 255 for a column (error 1074). Lengths 0 to 255 pass.
mysql_char_byte_type
  = KW_CHAR __ p:(LPAREN __ l:[0-9]+ __ RPAREN __ { return parseInt(l.join(''), 10) })? 'BYTE'i !ident_part &{ return p === null || p <= 255 } {
    return { dataType: 'BINARY', length: p === null ? 1 : p, parentheses: true, suffix: [] }
  }

// MySQL specific: BLOB(M) picks the smallest BLOB type that holds M bytes, as MySQL does:
// up to 255 TINYBLOB, up to 65535 BLOB, up to 16777215 MEDIUMBLOB, up to 4294967295 LONGBLOB.
// A decimal length (BLOB(1.5), BLOB(1.), BLOB(.5)) is accepted and truncated to its integer part,
// as MySQL 8.4 does without a warning. The result is the same dataType the explicit keyword
// produces. Integer parts above 4294967295 are rejected, as are negative, exponent and hex forms.
mysql_blob_length_type
  = 'BLOB'i !ident_part __ LPAREN __ l:$([0-9]+ ('.' [0-9]*)? / '.' [0-9]+) __ RPAREN &{ return parseInt(l.split('.')[0] || '0', 10) <= 4294967295 } {
    const m = parseInt(l.split('.')[0] || '0', 10)
    let dataType = 'LONGBLOB'
    if (m <= 255) dataType = 'TINYBLOB'
    else if (m <= 65535) dataType = 'BLOB'
    else if (m <= 16777215) dataType = 'MEDIUMBLOB'
    return { dataType }
  }

// MySQL specific: DOUBLE, DOUBLE PRECISION and REAL take either no precision or a
// precision with a scale (DOUBLE(10,2)). DOUBLE(20) and DOUBLE(20) UNSIGNED are rejected.
// BIT takes no UNSIGNED/SIGNED/ZEROFILL suffix. The shared numeric_type rule accepts these,
// so this lookahead blocks it for MySQL only.
valid_numeric_type
  = !((KW_DOUBLE_PRECISION / KW_DOUBLE / KW_REAL) __ LPAREN __ [0-9]+ __ RPAREN)
    !(KW_BIT __ (LPAREN __ [0-9]+ __ RPAREN __)? s:mysql_numeric_suffix &{ return s.length > 0 })
    t:numeric_type
    sw:(&{ return Array.isArray(t.suffix) && t.suffix.length === 1 && t.suffix[0] === 'ZEROFILL' } __ w:signedness __ { return w })? {
    if (sw) t.suffix = [sw, 'ZEROFILL']
    return t
  }

@import 'common/keyword/signedness.pegjs'
@import 'common/datatype/size.pegjs'
@import 'common/datatype/boolean.pegjs'
@import 'common/datatype/blob.pegjs'
@import 'common/datatype/binary.pegjs'
@import 'common/datatype/character.pegjs'
@import 'common/datatype/datetime.pegjs'

// MySQL specific: DATE(n), DATETIME(n) and TIMESTAMP(n) take no UNSIGNED/SIGNED/ZEROFILL suffix.
// The shared datetime_type rule accepts one, so a parenthesized result with a suffix is rejected here.
mysql_datetime_type
  = t:datetime_type &{ return !(t.dataType !== 'YEAR' && t.parentheses && t.suffix && t.suffix.length > 0) } { return t }

// MySQL specific: YEAR with an optional precision and UNSIGNED/SIGNED/ZEROFILL suffix,
// e.g. YEAR(4) UNSIGNED or YEAR UNSIGNED. Only matches when a suffix is present.
// MySQL rejects suffixes on TIMESTAMP, DATETIME, DATE and TIME.
mysql_year_suffix_type
  = t:KW_YEAR p:(__ LPAREN __ [0-6] __ RPAREN)? __ s:mysql_numeric_suffix &{ return s.length > 0 } {
    if (p) return { dataType: t, length: parseInt(p[3], 10), parentheses: true, suffix: s }
    return { dataType: t, suffix: s }
  }
@import 'common/datatype/numeric.pegjs'
@import 'common/datatype/enum.pegjs'
@import 'common/datatype/json.pegjs'
@import 'common/datatype/text.pegjs'
@import 'common/datatype/uuid.pegjs'
@import 'common/datatype/geometry.pegjs'
@import 'common/datatype/vector.pegjs'
