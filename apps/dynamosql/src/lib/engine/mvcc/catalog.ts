import { randomUUID } from 'node:crypto';

import {
  COLLATION_NAMES,
  getCanonicalBytes,
  getMaxIndexBytes,
} from '@dynamosql/mvcc-index-encode';
import { Parser } from 'node-sql-parser/build/mysql';

import { COLLATIONS } from '@/constants/mysql';
import {
  DEFAULT_DECIMAL_PRECISION,
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
} from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { COLLATION_CHARSET_MAP, charsetName } from '@/lib/helpers/charset';
import { collationName, getCollation } from '@/lib/helpers/collation';
import { defaultExprSql } from '@/lib/helpers/column_default';
import type { KeyDefinition } from '@/tools/dynamodb';

import { cellConvert } from '../helpers/cell_convert';

import type {
  CreateTableParams,
  IndexInfo,
  TableInfo,
  ColumnDef as EngineColumnDef,
} from '../index';
import type {
  ColumnDef,
  ColumnDefault,
  DatabaseDef,
  MysqlType,
  PrimaryIndexDef,
  SchemaCatalog,
  SecondaryIndexDef,
  TableDef,
} from '@dynamodb/mvcc-types';
import type { IndexColumn } from '@dynamosql/mvcc-index-encode';

export interface GeneratedTable {
  table_uuid: string;
  dynamodb_table: string;
  keys: KeyDefinition[];
}

export interface TablePlan {
  def: TableDef;
  tables: GeneratedTable[];
  catalog: SchemaCatalog;
}

const g_parser = new Parser();

const DIRECT_MAX_BYTES = 2048;
const CHARACTER_KEY_LIMIT = 32;
const DECIMAL_NUMBER_MAX_PRECISION = 15;
const ORDERED_KEY_MAX_BYTES = 1012;
const ORDERED_SUFFIX_BYTES = 12;

const TYPE_ALIASES: Record<string, MysqlType> = {
  CHARACTER: 'CHAR',
  INTEGER: 'INT',
  BOOL: 'TINYINT',
  BOOLEAN: 'TINYINT',
  DEC: 'DECIMAL',
  NUMERIC: 'DECIMAL',
  REAL: 'DOUBLE',
  'DOUBLE PRECISION': 'DOUBLE',
  'CHARACTER VARYING': 'VARCHAR',
};

const CATALOG_TYPES: readonly MysqlType[] = [
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'BIGINT',
  'BIT',
  'DECIMAL',
  'FLOAT',
  'DOUBLE',
  'CHAR',
  'VARCHAR',
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'BINARY',
  'VARBINARY',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
  'JSON',
  'DATE',
  'DATETIME',
  'TIMESTAMP',
  'TIME',
  'YEAR',
];

const CHARACTER_FAMILIES: ReadonlySet<string> = new Set([
  'char',
  'varchar',
  'text',
]);
const BINARY_FAMILIES: ReadonlySet<string> = new Set(['binary']);

function supportedCollation(
  collation: COLLATIONS
): (typeof COLLATION_NAMES)[number] {
  const name = collationName(collation);
  const found = COLLATION_NAMES.find((supported) => supported === name);
  if (found === undefined) {
    throw new SQLError({
      err: 'ER_UNSUPPORTED_ENGINE_COLLATION',
      args: [COLLATIONS[collation]],
    });
  }
  return found;
}

export function resolveColumns(
  columns: ColumnDef[],
  names: readonly string[]
): ColumnDef[] {
  return names.map((name) => {
    const found = columns.find(
      (col) => col.column_name.toLowerCase() === name.toLowerCase()
    );
    if (found === undefined) {
      throw new SQLError({ err: 'ER_KEY_COLUMN_DOES_NOT_EXITS', args: [name] });
    }
    return found;
  });
}

export function keyFor(
  columns: ColumnDef[],
  derivedName: string
): KeyDefinition {
  const [single] = columns;
  const digest: KeyDefinition = { name: derivedName, type: 'B' };
  if (columns.length !== 1 || single === undefined || single.nullable) {
    return digest;
  }
  const direct: KeyDefinition = { name: single.dynamodb_name, type: 'N' };
  if (single.mysql_type === 'BIT' || single.mysql_type === 'FLOAT') {
    return direct;
  }
  const family = FAMILY_BY_MYSQL_TYPE[single.mysql_type];
  if (family === undefined || family === 'year') {
    return digest;
  }
  if (INTEGER_FAMILIES.has(family) || family === 'double') {
    return direct;
  }
  if (family === 'decimal') {
    const precision = single.precision ?? DEFAULT_DECIMAL_PRECISION;
    return precision <= DECIMAL_NUMBER_MAX_PRECISION
      ? direct
      : { name: derivedName, type: 'B' };
  }
  const width = single.length;
  if (width === null) {
    return digest;
  }
  if (BINARY_FAMILIES.has(family)) {
    return width <= DIRECT_MAX_BYTES
      ? { name: single.dynamodb_name, type: 'B' }
      : digest;
  }
  if (CHARACTER_FAMILIES.has(family) && single.collation !== null) {
    const collation = supportedCollation(getCollation(single.collation));
    const canonical = getCanonicalBytes(collation, width);
    if (canonical >= CHARACTER_KEY_LIMIT) {
      return digest;
    }
    return collation.endsWith('_bin')
      ? { name: single.dynamodb_name, type: 'S' }
      : { name: derivedName, type: 'S' };
  }
  return digest;
}

export function primaryColumnsOf(def: TableDef): ColumnDef[] {
  const primary = def.indexes.find(
    (index): index is PrimaryIndexDef => index.index_name === 'PRIMARY'
  );
  const declared = primary?.columns ?? [];
  return declared.includes('DB_ROW_ID')
    ? []
    : resolveColumns(def.columns, declared);
}

export function indexColumnsFor(
  columns: ColumnDef[]
): readonly [IndexColumn, ...IndexColumn[]] {
  const [first, ...rest] = columns.map((col): IndexColumn => {
    const { mysql_type: mysqlType, nullable } = col;
    switch (mysqlType) {
      case 'TINYINT':
      case 'SMALLINT':
      case 'MEDIUMINT':
      case 'INT':
      case 'BIGINT':
        return { mysqlType, unsigned: col.unsigned, nullable };
      case 'BIT': {
        const length = col.length ?? 1;
        if (length > 64) {
          throw new SQLError({
            err: 'ER_TOO_BIG_DISPLAYWIDTH',
            args: [col.column_name, 64],
          });
        }
        return { mysqlType, length, nullable };
      }
      case 'DECIMAL': {
        const precision = col.precision ?? DEFAULT_DECIMAL_PRECISION;
        const scale = col.scale ?? 0;
        if (precision > 65) {
          throw new SQLError({
            err: 'ER_TOO_BIG_PRECISION_DECIMAL',
            args: [precision, col.column_name, 65],
          });
        }
        if (scale > 30) {
          throw new SQLError({
            err: 'ER_TOO_BIG_SCALE',
            args: [scale, col.column_name, 30],
          });
        }
        if (scale > precision) {
          throw new SQLError({
            err: 'ER_M_BIGGER_THAN_D',
            args: [col.column_name],
          });
        }
        return { mysqlType, precision, scale, nullable };
      }
      case 'FLOAT':
      case 'DOUBLE':
      case 'DATE':
      case 'TIME':
      case 'DATETIME':
      case 'TIMESTAMP':
      case 'YEAR':
        return { mysqlType, nullable };
      case 'CHAR':
      case 'VARCHAR':
      case 'BINARY':
      case 'VARBINARY':
        if (col.length === null) {
          throw new SQLError({
            err: 'ER_BLOB_KEY_WITHOUT_LENGTH',
            args: [col.column_name],
          });
        }
        if (mysqlType === 'BINARY' || mysqlType === 'VARBINARY') {
          return { mysqlType, length: col.length, nullable };
        }
        if (col.collation === null) {
          throw new Error(
            `${col.column_name} character column has no collation`
          );
        }
        return {
          mysqlType,
          length: col.length,
          collation: supportedCollation(getCollation(col.collation)),
          nullable,
        };
      default:
        throw new SQLError({
          err: 'ER_BLOB_KEY_WITHOUT_LENGTH',
          args: [col.column_name],
        });
    }
  });
  if (first === undefined) {
    throw new Error('mvcc index requires at least one column');
  }
  return [first, ...rest];
}

export function buildTable(
  params: CreateTableParams,
  catalog: SchemaCatalog
): TablePlan {
  const tableCollation = supportedCollation(params.collation);
  const primaryNames = new Set(
    params.primary_key.map((name) => name.toLowerCase())
  );
  const seen = new Set<string>();
  const columns = params.column_list.map((col): ColumnDef => {
    const lower = col.name.toLowerCase();
    if (seen.has(lower)) {
      throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [col.name] });
    }
    seen.add(lower);
    const upper = col.mysqlType.toUpperCase();
    const typeName = TYPE_ALIASES[upper] ?? upper;
    const mysqlType = CATALOG_TYPES.find((type) => type === typeName);
    if (mysqlType === undefined) {
      throw new SQLError({ err: 'unsupported_type', args: [col.mysqlType] });
    }
    const family = FAMILY_BY_MYSQL_TYPE[mysqlType];
    const columnCollation =
      family !== undefined && CHARACTER_FAMILIES.has(family)
        ? supportedCollation(col.collation ?? params.collation)
        : null;
    let storedDefault: ColumnDefault = { kind: 'none' };
    if (col.defaultNow) {
      storedDefault = { kind: 'now' };
    } else if (col.defaultExpr !== undefined) {
      storedDefault = {
        kind: 'expression',
        sql: defaultExprSql(col.defaultExpr),
      };
    } else if (Buffer.isBuffer(col.default)) {
      storedDefault = {
        kind: 'literal',
        value: { base64: col.default.toString('base64') },
      };
    } else if (
      col.default === null ||
      typeof col.default === 'number' ||
      typeof col.default === 'string'
    ) {
      storedDefault = { kind: 'literal', value: col.default };
    } else if (col.default !== undefined) {
      throw new SQLError({ err: 'unsupported_type', args: [col.name] });
    }
    return {
      column_name: col.name,
      dynamodb_name: lower,
      mysql_type: mysqlType,
      nullable: col.nullable !== false && !primaryNames.has(lower),
      unsigned: col.unsigned ?? false,
      auto_increment: false,
      length: col.length,
      precision: col.precision,
      scale: col.scale,
      fsp:
        mysqlType === 'TIME' ||
        mysqlType === 'DATETIME' ||
        mysqlType === 'TIMESTAMP'
          ? (col.fsp ?? 0)
          : col.fsp,
      charset:
        columnCollation === null
          ? null
          : charsetName(
              COLLATION_CHARSET_MAP[col.collation ?? params.collation]
            ),
      collation: columnCollation,
      default: storedDefault,
      on_update: col.onUpdateNow ? { kind: 'now' } : null,
      comment: col.comment ?? '',
    };
  });
  const primaryColumns = resolveColumns(columns, params.primary_key);
  const jsonPrimary = primaryColumns.find((col) => col.mysql_type === 'JSON');
  if (jsonPrimary !== undefined) {
    throw new SQLError({
      err: 'ER_JSON_USED_AS_KEY',
      args: [jsonPrimary.column_name],
    });
  }
  const dataKey: KeyDefinition =
    primaryColumns.length === 0
      ? { name: 'DB_ROW_ID', type: 'N' }
      : keyFor(primaryColumns, 'DB_ROW_KEY');
  const db = catalog.databases.find(
    (d) => d.name.toLowerCase() === params.database.toLowerCase()
  );
  if (
    db?.tables.some((t) => t.name.toLowerCase() === params.table.toLowerCase())
  ) {
    throw new SQLError({ err: 'table_exists', args: [params.table] });
  }
  const tableUuid = randomUUID();
  const generation = `${params.table}_${randomUUID()}`;
  const secondary = [
    ...params.unique_list.map((def) => ({ def, unique: true })),
    ...params.index_list.map((def) => ({ def, unique: false })),
  ].map(({ def, unique }) => {
    const indexUuid = randomUUID();
    const hash = def.type === 'hash';
    const indexColumns = resolveColumns(
      columns,
      def.key_list.map((key) => key.name)
    );
    const json = indexColumns.find((col) => col.mysql_type === 'JSON');
    if (json !== undefined) {
      throw new SQLError({
        err: 'ER_JSON_USED_AS_KEY',
        args: [json.column_name],
      });
    }
    if (!hash) {
      const orderedColumns = indexColumnsFor(indexColumns);
      if (
        getMaxIndexBytes({ indexType: 'BTREE', columns: orderedColumns }) >
        ORDERED_KEY_MAX_BYTES + ORDERED_SUFFIX_BYTES
      ) {
        throw new SQLError({
          err: 'ER_TOO_LONG_KEY',
          args: [ORDERED_KEY_MAX_BYTES],
        });
      }
    }
    const dynamodbTable = `${params.table}_${def.name}_${indexUuid}`;
    const keys: KeyDefinition[] = hash
      ? [
          keyFor(indexColumns, 'INDEX_KEY'),
          unique
            ? { name: 'TX_ID', type: 'N' }
            : { name: 'INDEX_TX_ID', type: 'B' },
        ]
      : [
          { name: 'INDEX_PARTITION', type: 'S' },
          { name: 'INDEX_TX_ID', type: 'B' },
        ];
    const index: SecondaryIndexDef = {
      index_name: def.name,
      index_uuid: indexUuid,
      index_type: hash ? 'HASH' : 'BTREE',
      unique,
      columns: indexColumns.map((col) => col.column_name),
      dynamodb_table: dynamodbTable,
    };
    return {
      def: index,
      table: { table_uuid: tableUuid, dynamodb_table: dynamodbTable, keys },
    };
  });
  const primary: PrimaryIndexDef = {
    index_name: 'PRIMARY',
    unique: true,
    columns:
      primaryColumns.length === 0
        ? ['DB_ROW_ID']
        : primaryColumns.map((col) => col.column_name),
    dynamodb_name: dataKey.name,
  };
  const def: TableDef = {
    table_uuid: tableUuid,
    name: params.table,
    dynamodb_table: generation,
    charset: charsetName(COLLATION_CHARSET_MAP[params.collation]),
    collation: tableCollation,
    columns,
    indexes: [primary, ...secondary.map((index) => index.def)],
  };
  return {
    def,
    tables: [
      {
        table_uuid: tableUuid,
        dynamodb_table: generation,
        keys: [dataKey, { name: 'TX_ID', type: 'N' }],
      },
      ...secondary.map((index) => index.table),
    ],
    catalog: addTable(catalog, params.database, def),
  };
}

export function addTable(
  catalog: SchemaCatalog,
  database: string,
  def: TableDef
): SchemaCatalog {
  const db = findDatabase(catalog, database);
  const databases: DatabaseDef[] =
    db === undefined
      ? [
          ...catalog.databases,
          {
            name: database,
            charset: def.charset,
            collation: def.collation,
            tables: [def],
          },
        ]
      : catalog.databases.map((d) =>
          d === db ? { ...d, tables: [...d.tables, def] } : d
        );
  return { ...catalog, databases };
}

export function findDatabase(
  catalog: SchemaCatalog,
  database: string
): DatabaseDef | undefined {
  return catalog.databases.find(
    (d) => d.name.toLowerCase() === database.toLowerCase()
  );
}

export function findTable(
  catalog: SchemaCatalog,
  database: string,
  table: string
): TableDef | undefined {
  const db = findDatabase(catalog, database);
  return db?.tables.find((t) => t.name.toLowerCase() === table.toLowerCase());
}

export function removeTable(
  catalog: SchemaCatalog,
  database: string,
  target: TableDef
): SchemaCatalog {
  return {
    ...catalog,
    databases: catalog.databases.flatMap((d) => {
      if (d.name.toLowerCase() !== database.toLowerCase()) {
        return [d];
      }
      const tables = d.tables.filter((t) => t.table_uuid !== target.table_uuid);
      return tables.length === 0 ? [] : [{ ...d, tables }];
    }),
  };
}

export function toTableInfo(def: TableDef, timeZone = 'UTC'): TableInfo {
  const primary = def.indexes.find(
    (index): index is PrimaryIndexDef => index.index_name === 'PRIMARY'
  );
  const declaredPrimary = primary?.columns ?? [];
  const primaryColumns = declaredPrimary.includes('DB_ROW_ID')
    ? []
    : declaredPrimary;
  return {
    table: def.name,
    collation: getCollation(def.collation),
    primary_key: primaryColumns,
    primaryType: primaryColumns.length > 0 ? 'hash' : null,
    column_list: def.columns.map((col): EngineColumnDef => {
      const stored =
        col.default.kind === 'literal' ? col.default.value : undefined;
      const column: EngineColumnDef = {
        name: col.column_name,
        mysqlType: col.mysql_type,
        length: col.length ?? undefined,
        precision: col.precision ?? undefined,
        scale: col.scale ?? undefined,
        fsp: col.fsp ?? undefined,
        unsigned: col.unsigned,
        collation:
          col.collation === null ? undefined : getCollation(col.collation),
        nullable: col.nullable,
        default:
          typeof stored === 'object' && stored !== null
            ? Buffer.from(stored.base64, 'base64')
            : stored,
        defaultNow: col.default.kind === 'now' ? true : undefined,
        onUpdateNow: col.on_update?.kind === 'now' ? true : undefined,
        comment: col.comment,
      };
      if (col.default.kind === 'expression') {
        const ast = g_parser.astify(`SELECT (${col.default.sql})`, {
          database: 'MySQL',
        });
        const statement = Array.isArray(ast) ? ast[0] : ast;
        const expr =
          statement?.type === 'select' && Array.isArray(statement.columns)
            ? statement.columns[0]?.expr
            : undefined;
        if (
          expr === undefined ||
          !('type' in expr) ||
          expr.type === 'star' ||
          expr.type === 'extract' ||
          expr.type === 'fulltext_search' ||
          expr.type === 'assign'
        ) {
          throw new Error(
            `stored default expression does not parse: ${col.default.sql}`
          );
        }
        column.defaultExpr = expr;
      }
      if (column.default === null) {
        column.defaultValue = null;
      } else if (column.default !== undefined) {
        column.defaultValue = cellConvert(column.default, column, {
          strict: true,
          singleRow: true,
          ignore: false,
          timeZone,
        });
      }
      return column;
    }),
    indexList: def.indexes
      .filter((index): index is SecondaryIndexDef => 'index_uuid' in index)
      .map((index): IndexInfo => ({
        name: index.index_name,
        unique: index.unique,
        column_list: index.columns,
        type: index.index_type === 'HASH' ? 'hash' : 'btree',
      })),
    is_open: false,
    rowCount: 0n,
    tableSize: 0n,
  };
}
