import { userInfo } from 'node:os';

import {
  CHARACTER_SETS_LIST,
  COLLATIONS_LIST,
} from '../constants/information_schema';
import { CHARSETS, COLLATIONS, FIELD_FLAGS } from '../constants/mysql';
import { ALL_PRIVILEGES, CLASSIC_PRIVILEGES } from '../constants/privileges';
import { REPLICA_STATUS_COLUMNS } from '../constants/replica_status';
import { SYSTEM_VARIABLE_TYPES } from '../constants/system_variables';
import { SQLError } from '../error';
import GlobalSettings from '../global_settings';
import { Types } from '../types';

import { isBaseFrom, isColumnRef, walkColumnRefs } from './helpers/ast_helper';
import {
  CHARSET_DEFAULT_COLLATION_MAP,
  COLLATION_CHARSET_MAP,
  charsetName,
} from './helpers/charset';
import { collationName } from './helpers/collation';
import {
  columnDefaultText,
  columnExtraParts,
  nowText,
} from './helpers/column_default';
import {
  convertType,
  memberColumnType,
  unsignedSuffix,
} from './helpers/column_type_helper';
import { likeToRegExp } from './helpers/like_helper';
import { evaluateCell } from './helpers/run_value';
import { convertTruthValue } from './helpers/sql_conversion';
import * as SchemaManager from './schema_manager';
import * as TransactionManager from './transaction_manager';

import type { FieldInfo } from '../types';
import type { ColumnDef, IndexType, TableInfo, TableInfoMap } from './engine';
import type { EvaluationState } from './expression';
import type { HandlerParams } from './handler_types';
import type { ColumnRefInfo } from './helpers/column_ref_helper';
import type { MysqlType } from './types/value_type';
import type {
  BaseFrom,
  ColumnRef,
  From,
  Show,
  ShowCollationDatabases,
} from 'node-sql-parser/build/mysql';

export interface ShowResult {
  rows: (string | null)[][];
  columns: FieldInfo[];
}
type ShowExpr = ShowCollationDatabases['expr'] | undefined;
type ShowContext = Pick<HandlerParams<Show>, 'session' | 'signal' | 'dynamodb'>;
interface ShowIndex {
  name: string;
  unique: boolean;
  column_list: string[];
  type: IndexType;
}

export async function query(params: HandlerParams<Show>): Promise<ShowResult> {
  const { ast, session, dynamodb, signal } = params;

  if (ast.keyword === 'databases' || ast.keyword === 'schemas') {
    const name = 'Database' + _likeSuffix(ast.expr);
    const column = Object.assign(convertType('string'), {
      table: 'SCHEMATA',
      orgTable: 'schemata',
      name,
      orgName: name,
    });
    const list = (
      await SchemaManager.getDatabaseList({ dynamodb, session, signal })
    ).filter(_likeFilter(ast.expr));
    const rows = await _whereRows(
      params,
      ast.expr,
      ['Database'],
      list.map((item: string) => [item])
    );
    return { rows, columns: [column] };
  } else if (ast.keyword === 'tables') {
    TransactionManager.openImplicit(session);
    const fromDatabase = ast.from;
    if (
      fromDatabase &&
      !(await SchemaManager.getDatabase({
        dynamodb,
        session,
        database: fromDatabase,
        signal,
      }))
    ) {
      throw new SQLError({ err: 'db_not_found', args: [fromDatabase] });
    }
    const database = fromDatabase ?? session.getCurrentDatabase();
    if (!database) {
      throw new SQLError('no_current_database');
    }

    const name = 'Tables_in_' + database;
    const columns = [
      Object.assign(convertType('string'), {
        db: database,
        table: 'TABLES',
        orgTable: 'tables',
        name: name + _likeSuffix(ast.expr),
        orgName: name,
      }),
    ];
    const list = (
      await SchemaManager.getTableList({ dynamodb, database, session, signal })
    )
      .filter(_likeFilter(ast.expr))
      .sort();
    if (ast.full) {
      columns.push(_showField('Table_type', Types.STRING, 44, 0));
    }
    const rows = await _whereRows(
      params,
      ast.expr,
      ast.full ? [name, 'Table_type'] : [name],
      list.map((item: string) => (ast.full ? [item, 'BASE TABLE'] : [item]))
    );
    return { rows, columns };
  } else if (ast.keyword === 'variables') {
    const useSession = ast.scope !== 'global';
    const names = Object.keys(SYSTEM_VARIABLE_TYPES)
      .map((name) => name.toLowerCase())
      .sort();
    const matches = _likeFilter(ast.expr, true);
    const rows: (string | null)[][] = [];
    for (const lower of names) {
      const name = lower.toUpperCase();
      if (!matches(lower)) {
        continue;
      }
      const val =
        (useSession ? session.getSessionVariable(name) : undefined) ??
        GlobalSettings.getGlobalVariable(name);
      if (val !== undefined) {
        const text = name === 'AUTOCOMMIT' ? (val ? 'ON' : 'OFF') : String(val);
        rows.push([lower, text]);
      }
    }
    const columns = [
      Object.assign(convertType('string'), {
        table: '',
        orgTable: '',
        name: 'Variable_name',
        orgName: 'Variable_name',
      }),
      Object.assign(convertType('string'), {
        table: '',
        orgTable: '',
        name: 'Value',
        orgName: 'Value',
      }),
    ];
    const filtered = await _whereRows(
      params,
      ast.expr,
      ['Variable_name', 'Value'],
      rows
    );
    return { rows: filtered, columns };
  } else if (ast.keyword === 'warnings') {
    const columns = [
      Object.assign(convertType('string'), {
        table: '',
        orgTable: '',
        name: 'Level',
        orgName: 'Level',
      }),
      Object.assign(convertType({ mysqlType: 'INT' }), {
        table: '',
        orgTable: '',
        name: 'Code',
        orgName: 'Code',
      }),
      Object.assign(convertType('string'), {
        table: '',
        orgTable: '',
        name: 'Message',
        orgName: 'Message',
      }),
    ];
    return { rows: [], columns };
  } else if (ast.keyword === 'grants') {
    const user = userInfo().username;
    const target = ast.for;
    if (target && !target.current_user) {
      const targetHost = target.host ?? '%';
      if (target.user !== user || targetHost !== 'localhost') {
        throw new SQLError({
          err: 'nonexisting_grant',
          args: [target.user, targetHost],
        });
      }
    }
    const account = `${user}@localhost`;
    const column = Object.assign(convertType('string'), {
      table: '',
      orgTable: '',
      name: `Grants for ${account}`,
      orgName: `Grants for ${account}`,
    });
    const rows = [
      [
        `GRANT ${CLASSIC_PRIVILEGES} ON *.* TO \`${user}\`@\`localhost\` WITH GRANT OPTION`,
      ],
      [
        `GRANT ${ALL_PRIVILEGES} ON *.* TO \`${user}\`@\`localhost\` WITH GRANT OPTION`,
      ],
      [
        `GRANT PROXY ON \`\`@\`\` TO \`${user}\`@\`localhost\` WITH GRANT OPTION`,
      ],
    ];
    return { rows, columns: [column] };
  } else if (ast.keyword === 'columns') {
    const target = ast.from[0];
    if (!target || !isBaseFrom(target)) {
      throw new SQLError('bad_table_name');
    }
    const matchesLike = _likeFilter(ast.expr, true);
    return showColumns(params, {
      table: target,
      full: ast.full === 'full',
      where: ast.expr,
      matchesName: matchesLike,
    });
  } else if (ast.keyword === 'index' || ast.keyword === 'indexes') {
    const target = ast.from[0];
    if (!target || !isBaseFrom(target)) {
      throw new SQLError('bad_table_name');
    }
    const { database, info } = await _tableInfo(params, target);
    const intType =
      session.getTempTable(database, info.table) !== undefined
        ? Types.LONGLONG
        : Types.LONG;
    const indexes = _showIndexList(info);
    const nullable = _nullableNames(info, indexes);
    const rows: (string | null)[][] = [];
    for (const index of indexes) {
      const btree = index.type === 'btree';
      for (const [i, column] of index.column_list.entries()) {
        rows.push([
          info.table,
          index.unique ? '0' : '1',
          index.name,
          String(i + 1),
          column,
          btree ? 'A' : null,
          btree ? null : '0',
          null,
          null,
          nullable.has(column) ? 'YES' : '',
          index.type ? index.type.toUpperCase() : 'HASH',
          '',
          '',
          'YES',
          null,
        ]);
      }
    }
    const names = [
      'Table',
      'Non_unique',
      'Key_name',
      'Seq_in_index',
      'Column_name',
      'Collation',
      'Cardinality',
      'Sub_part',
      'Packed',
      'Null',
      'Index_type',
      'Comment',
      'Index_comment',
      'Visible',
      'Expression',
    ];
    const typedColumns: Record<string, [Types, number, number]> = {
      Non_unique: [intType, 2, FIELD_FLAGS.NOT_NULL],
      Seq_in_index: [intType, 10, FIELD_FLAGS.NOT_NULL],
      Cardinality: [Types.LONGLONG, 21, 0],
      Sub_part: [Types.LONGLONG, 21, 0],
      Expression: [Types.BLOB, 4294967295, 0],
    };
    const columns = names.map((name) => {
      const spec = typedColumns[name];
      return spec ? _showField(name, ...spec) : _stringColumn(name);
    });
    return { rows, columns };
  } else if (
    ast.keyword === 'create' &&
    (ast.suffix === 'database' || ast.suffix === 'schema')
  ) {
    const info = await SchemaManager.getDatabase({
      dynamodb,
      session,
      database: ast.database,
      signal,
    });
    if (!info) {
      throw new SQLError({ err: 'db_not_found', args: [ast.database] });
    }
    const charset = COLLATION_CHARSET_MAP[info.collation];
    const isDefault =
      charset !== CHARSETS.UTF8MB4 &&
      info.collation === CHARSET_DEFAULT_COLLATION_MAP[charset];
    const collate = isDefault
      ? ''
      : ` COLLATE ${collationName(info.collation)}`;
    const name = info.database.replaceAll('`', '``');
    const text = `CREATE DATABASE \`${name}\` /*!40100 DEFAULT CHARACTER SET ${charsetName(charset)}${collate} */ /*!80016 DEFAULT ENCRYPTION='N' */`;
    const columns = [
      _stringColumn('Database'),
      _stringColumn('Create Database'),
    ];
    return { rows: [[info.database, text]], columns };
  } else if (ast.keyword === 'create' && ast.suffix === 'table') {
    const { database, info } = await _tableInfo(params, ast.table, 'none');
    const temp = session.getTempTable(database, info.table) !== undefined;
    const collation = info.collation;
    if (
      collation === null ||
      (!temp &&
        ['information_schema', 'performance_schema'].includes(
          database.toLowerCase()
        ))
    ) {
      throw new SQLError('unsupported');
    }
    const indexes = _showIndexList(info);
    const nullable = _nullableNames(info, indexes);
    const lines: string[] = [];
    for (const col of info.column_list) {
      let line = `  \`${col.name}\` ${_columnType(col)}`;
      if (
        col.collation !== undefined &&
        col.collation !== collation &&
        col.collation !== COLLATIONS.BINARY
      ) {
        const col_charset = COLLATION_CHARSET_MAP[col.collation];
        line += ` CHARACTER SET ${charsetName(col_charset)} COLLATE ${collationName(col.collation)}`;
      }
      const isNullable = nullable.has(col.name);
      line += isNullable ? '' : ' NOT NULL';
      if (col.autoIncrement) {
        line += ' AUTO_INCREMENT';
      }
      if (isNullable && col.mysqlType === 'TIMESTAMP') {
        line += ' NULL';
      }
      const defaultText = columnDefaultText(col, session.timeZone);
      if (col.defaultExpr !== undefined && defaultText !== null) {
        line += ` DEFAULT (${defaultText})`;
      } else if (col.defaultNow && defaultText !== null) {
        line += ` DEFAULT ${defaultText}`;
      } else if (defaultText !== null) {
        const escaped = defaultText
          .replaceAll('\\', '\\\\')
          .replaceAll("'", "''");
        line += ` DEFAULT '${escaped}'`;
      } else if (
        col.default === null &&
        !NO_DEFAULT_SHOW_TYPES.has(col.mysqlType)
      ) {
        line += ' DEFAULT NULL';
      }
      if (col.onUpdateNow) {
        line += ` ON UPDATE ${nowText(col)}`;
      }
      lines.push(line);
    }
    const ordered = [
      ...indexes.filter((index) => index.name === 'PRIMARY'),
      ...indexes.filter((index) => index.name !== 'PRIMARY' && index.unique),
      ...indexes.filter((index) => !index.unique),
    ];
    for (const index of ordered) {
      const cols = index.column_list.map((name) => `\`${name}\``).join(',');
      let def: string;
      if (index.name === 'PRIMARY') {
        def = `PRIMARY KEY (${cols})`;
      } else if (index.unique) {
        def = `UNIQUE KEY \`${index.name}\` (${cols})`;
      } else {
        def = `KEY \`${index.name}\` (${cols})`;
      }
      lines.push(
        `  ${def}${index.type ? ` USING ${index.type.toUpperCase()}` : ''}`
      );
    }
    const charset = charsetName(COLLATION_CHARSET_MAP[collation]);
    const engine =
      database.toLowerCase() === '_dynamodb' && !temp ? 'RAW' : 'MEMORY';
    const body = lines.join(',\n');
    const autoIncrementText =
      info.autoIncrement === undefined
        ? ''
        : ` AUTO_INCREMENT=${info.autoIncrement}`;
    const commentText = info.comment
      ? ` COMMENT='${info.comment.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
      : '';
    const text = [
      `CREATE ${temp ? 'TEMPORARY ' : ''}TABLE \`${info.table}\` (`,
      body,
      `) ENGINE=${engine}${autoIncrementText} DEFAULT CHARSET=${charset} COLLATE=${collationName(collation)}${commentText}`,
    ].join('\n');
    const columns = [_stringColumn('Table'), _stringColumn('Create Table')];
    return { rows: [[info.table, text]], columns };
  } else if (ast.keyword === 'replica') {
    const columns = REPLICA_STATUS_COLUMNS.map((name) => {
      return Object.assign(convertType('string'), {
        table: '',
        orgTable: '',
        name,
        orgName: name,
      });
    });
    return { rows: [], columns };
  } else if (ast.keyword === 'character' || ast.keyword === 'charset') {
    const matches = _likeFilter(ast.expr);
    const list = CHARACTER_SETS_LIST.filter((item) =>
      matches(item.character_set_name)
    );
    const columns = [
      _stringColumn('Charset'),
      _stringColumn('Description'),
      _stringColumn('Default collation'),
      Object.assign(convertType({ mysqlType: 'INT' }), {
        table: '',
        orgTable: '',
        name: 'Maxlen',
        orgName: 'Maxlen',
      }),
    ];
    const rows = await _whereRows(
      params,
      ast.expr,
      ['Charset', 'Description', 'Default collation', 'Maxlen'],
      list.map((item) => [
        item.character_set_name,
        item.description,
        item.default_collate_name,
        String(item.maxlen),
      ])
    );
    return { rows, columns };
  } else if (ast.keyword === 'collation') {
    const matches = _likeFilter(ast.expr);
    const list = COLLATIONS_LIST.filter((item) => matches(item.collation_name));
    const columns = [
      _stringColumn('Collation'),
      _stringColumn('Charset'),
      Object.assign(convertType({ mysqlType: 'BIGINT' }), {
        table: '',
        orgTable: '',
        name: 'Id',
        orgName: 'Id',
      }),
      _stringColumn('Default'),
      _stringColumn('Compiled'),
      Object.assign(convertType({ mysqlType: 'INT' }), {
        table: '',
        orgTable: '',
        name: 'Sortlen',
        orgName: 'Sortlen',
      }),
      _showField('Pad_attribute', Types.STRING, 144, 0),
    ];
    const rows = await _whereRows(
      params,
      ast.expr,
      [
        'Collation',
        'Charset',
        'Id',
        'Default',
        'Compiled',
        'Sortlen',
        'Pad_attribute',
      ],
      list.map((item) => [
        item.collation_name,
        item.character_set_name,
        String(item.id),
        item.is_default,
        item.is_compiled,
        String(item.sortlen),
        item.pad_attribute,
      ])
    );
    return { rows, columns };
  } else if (
    'suffix' in ast &&
    (ast.suffix === 'logs' || ast.suffix === 'status')
  ) {
    throw new SQLError('ER_NO_BINARY_LOGGING');
  } else {
    throw new SQLError('unsupported');
  }
}

export async function showColumns(
  params: ShowContext,
  options: {
    table: BaseFrom;
    full: boolean;
    where: ShowExpr;
    matchesName: (name: string) => boolean;
  }
): Promise<ShowResult> {
  const { session } = params;
  const { full } = options;
  const { database, info } = await _tableInfo(params, options.table);
  const temp = session.getTempTable(database, info.table) !== undefined;
  const indexes = _showIndexList(info);
  const nullable = _nullableNames(info, indexes);
  const selected = info.column_list.filter((col) =>
    options.matchesName(col.name)
  );
  const hasPrimary = indexes.some((index) => index.name === 'PRIMARY');
  const implicitKey = indexes.find(
    (index) =>
      !hasPrimary &&
      index.unique &&
      index.column_list.every((name) => !nullable.has(name))
  );
  const rawRows = selected.map((col) => {
    let key = '';
    for (const index of indexes) {
      if (index.name === 'PRIMARY' && index.column_list.includes(col.name)) {
        key = 'PRI';
      } else if (index === implicitKey && index.column_list[0] === col.name) {
        key = 'PRI';
      } else if (index.column_list[0] === col.name && key !== 'PRI') {
        if (index.unique && index.column_list.length === 1) {
          key = 'UNI';
        } else {
          key ||= 'MUL';
        }
      }
    }
    const row: (string | null)[] = [col.name, _columnType(col)];
    if (full) {
      row.push(
        col.collation === undefined ? null : collationName(col.collation)
      );
    }
    row.push(
      nullable.has(col.name) ? 'YES' : 'NO',
      key,
      columnDefaultText(col, session.timeZone),
      col.autoIncrement
        ? columnExtraParts(col).join(' ')
        : temp
          ? col.onUpdateNow
            ? `on update ${nowText(col)}`
            : 'NULL'
          : columnExtraParts(col).join(' ')
    );
    if (full) {
      row.push('select,insert,update,references', col.comment ?? '');
    }
    return row;
  });
  const columns: FieldInfo[] = [
    _showField('Field', Types.VAR_STRING, 256, FIELD_FLAGS.NOT_NULL),
    _showField(
      'Type',
      Types.BLOB,
      786420,
      FIELD_FLAGS.NOT_NULL | FIELD_FLAGS.BLOB
    ),
  ];
  if (full) {
    columns.push(_showField('Collation', Types.VAR_STRING, 128, 0));
  }
  columns.push(
    _showField('Null', Types.VAR_STRING, 12, FIELD_FLAGS.NOT_NULL),
    _showField(
      'Key',
      temp ? Types.VAR_STRING : Types.STRING,
      12,
      FIELD_FLAGS.NOT_NULL
    ),
    _showField('Default', Types.BLOB, 786420, FIELD_FLAGS.BLOB),
    _showField('Extra', Types.VAR_STRING, 160, FIELD_FLAGS.NOT_NULL)
  );
  if (full) {
    columns.push(
      _showField('Privileges', Types.VAR_STRING, 320, FIELD_FLAGS.NOT_NULL),
      _showField(
        'Comment',
        temp ? Types.VAR_STRING : Types.BLOB,
        temp ? 1024 : 24576,
        FIELD_FLAGS.NOT_NULL | (temp ? 0 : FIELD_FLAGS.BLOB)
      )
    );
  }
  const rows = await _whereRows(
    params,
    options.where,
    [
      'Field',
      'Type',
      ...(full ? ['Collation'] : []),
      'Null',
      'Key',
      'Default',
      'Extra',
      ...(full ? ['Privileges', 'Comment'] : []),
    ],
    rawRows
  );
  return { rows, columns };
}

function _likePattern(expr: ShowExpr): string | null {
  if (!expr || 'type' in expr || expr.op !== 'LIKE') {
    return null;
  }
  const { right } = expr;
  return 'value' in right && typeof right.value === 'string'
    ? right.value
    : null;
}

async function _whereRows(
  params: ShowContext,
  expr: ShowExpr,
  names: string[],
  rows: (string | null)[][]
): Promise<(string | null)[][]> {
  if (!expr || !('type' in expr)) {
    return rows;
  }
  const from: From = { db: null, table: '', as: null };
  const lowerNames = names.map((name) => name.toLowerCase());
  const tableInfoMap: TableInfoMap = new Map([
    [
      from,
      {
        isCaseSensitive: false,
        is_open: true,
        columns: names.map((name) => ({
          name,
          name_lc: name.toLowerCase(),
          mysqlType: 'VARCHAR' as const,
        })),
      },
    ],
  ]);
  const columnRefMap = new Map<ColumnRef, ColumnRefInfo>();
  walkColumnRefs(expr, (node) => {
    if (!isColumnRef(node)) {
      return;
    }
    const column = String(node.column);
    if (!lowerNames.includes(column.toLowerCase())) {
      throw new SQLError({ err: 'column_not_found', args: [column] });
    }
    columnRefMap.set(node, { from });
  });
  const state: EvaluationState = {
    session: params.session,
    signal: params.signal,
    columnRefMap,
    tableInfoMap,
  };
  const kept: (string | null)[][] = [];
  for (const row of rows) {
    const values = Object.fromEntries(
      lowerNames.map((name, i) => [name, row[i] ?? null])
    );
    const value = await evaluateCell(expr, state, {
      source: new Map([[from, values]]),
      group: null,
      result: null,
    });
    if (convertTruthValue(value) === 1) {
      kept.push(row);
    }
  }
  return kept;
}

function _likeSuffix(expr: ShowExpr): string {
  const pattern = _likePattern(expr);
  return pattern === null ? '' : ` (${pattern})`;
}

function _likeFilter(
  expr: ShowExpr,
  caseInsensitive = false
): (item: string) => boolean {
  const pattern = _likePattern(expr);
  const regex =
    pattern === null ? null : likeToRegExp(pattern, caseInsensitive);
  return (item) => !regex || regex.test(item);
}

function _stringColumn(name: string): FieldInfo {
  return Object.assign(convertType('string'), {
    table: '',
    orgTable: '',
    name,
    orgName: name,
  });
}

function _showField(
  name: string,
  type: Types,
  length: number,
  flags: number
): FieldInfo {
  return {
    catalog: 'def',
    db: '',
    table: '',
    orgTable: '',
    name,
    orgName: name,
    charsetNr: COLLATIONS.UTF8MB4_GENERAL_CI,
    length,
    type,
    flags,
    decimals: 0,
    zerofill: false,
    protocol41: true,
  };
}

async function _tableInfo(
  params: ShowContext,
  target: { db: string | null; table: string },
  implicit_transaction: SchemaManager.ImplicitTransaction = 'open_unless_temp'
): Promise<{ database: string; info: TableInfo }> {
  const { session, dynamodb, signal } = params;
  const database = target.db ?? session.getCurrentDatabase();
  if (!database) {
    throw new SQLError('no_current_database');
  }
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table: target.table,
    implicit_transaction,
    signal,
  });
  const info = await engine.getTableInfo({
    dynamodb,
    session,
    database,
    table: target.table,
    signal,
  });
  return { database, info };
}

const NO_DEFAULT_SHOW_TYPES = new Set<MysqlType>([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

function _columnType(col: ColumnDef): string {
  const name = col.mysqlType.toLowerCase();
  let base: string;
  switch (col.mysqlType) {
    case 'VARCHAR':
    case 'CHAR':
      base = `${name}(${col.length ?? 1})`;
      break;
    case 'VARBINARY':
    case 'BINARY':
      base = `${name}(${col.length ?? 1})`;
      break;
    case 'DECIMAL':
      base = `decimal(${col.precision ?? 10},${col.scale ?? 0})`;
      break;
    case 'BOOLEAN':
      base = 'tinyint(1)';
      break;
    case 'BIT':
      base = `bit(${col.length ?? 1})`;
      break;
    case 'ENUM':
      base = memberColumnType('enum', col.members ?? []);
      break;
    case 'SET':
      base = memberColumnType('set', col.members ?? []);
      break;
    case 'TIME':
    case 'DATETIME':
    case 'TIMESTAMP':
      base =
        (col.fsp ?? col.length) ? `${name}(${col.fsp ?? col.length})` : name;
      break;
    default:
      base = name;
  }
  return `${base}${unsignedSuffix(col)}`;
}

function _showIndexList(info: TableInfo): ShowIndex[] {
  const names = new Map(
    info.column_list.map((col) => [col.name.toLowerCase(), col.name] as const)
  );
  const primary = info.primary_key
    .filter((name) => names.has(name.toLowerCase()))
    .map((name) => names.get(name.toLowerCase()) ?? name);
  const list: ShowIndex[] = [];
  if (primary.length > 0) {
    list.push({
      name: 'PRIMARY',
      unique: true,
      column_list: primary,
      type: info.primaryType,
    });
  }
  for (const index of info.indexList) {
    list.push({
      name: index.name,
      unique: index.unique,
      column_list: index.column_list.map(
        (name) => names.get(name.toLowerCase()) ?? name
      ),
      type: index.type,
    });
  }
  return list;
}

function _nullableNames(info: TableInfo, indexes: ShowIndex[]): Set<string> {
  const primary =
    indexes.find((index) => index.name === 'PRIMARY')?.column_list ?? [];
  return new Set(
    info.column_list
      .filter((col) => col.nullable === true && !primary.includes(col.name))
      .map((col) => col.name)
  );
}
