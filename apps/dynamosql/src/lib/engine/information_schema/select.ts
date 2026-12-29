import {
  CHARACTER_SETS_LIST,
  CHARACTER_SETS_INFO,
  COLLATIONS_LIST,
  COLLATIONS_INFO,
  VIEWS_INFO,
  ROUTINES_INFO,
  EVENTS_INFO,
  SCHEMA_PRIVILEGES_INFO,
  TABLE_PRIVILEGES_INFO,
  COLUMN_PRIVILEGES_INFO,
  USER_PRIVILEGES_INFO,
} from '@/constants/information_schema';
import { SQLError } from '@/error';
import { getEngineByName } from '@/lib/engine';
import { engineForPseudoDatabase } from '@/lib/engine_meta';
import {
  COLLATION_CHARSET_MAP,
  CHARSET_BYTE_MAP,
  charsetName,
} from '@/lib/helpers/charset';
import { collationName } from '@/lib/helpers/collation';
import {
  columnDefaultText,
  columnExtraParts,
} from '@/lib/helpers/column_default';
import {
  memberColumnType,
  unsignedSuffix,
} from '@/lib/helpers/column_type_helper';
import { extractSchemaTableFilter } from '@/lib/helpers/schema_ref_filter';
import type { SchemaTableFilter } from '@/lib/helpers/schema_ref_filter';
import {
  getEngine,
  getDatabaseList,
  getDatabase,
  getTableList,
} from '@/lib/schema_manager';
import { SQLDateTime } from '@/lib/types/sql_datetime';
import type { Session } from '@/session';
import { deepClone } from '@/tools/clone';

import {
  CATALOGS_LIST,
  CATALOGS_INFO,
  SCHEMATA_INFO,
  TABLES_INFO,
  COLUMNS_INFO,
} from './schema';

import type {
  ColumnDef,
  DatabaseListEntry,
  RowListParams,
  Row,
  RowListResult,
  QueryTableInfo,
  TableInfo,
  FromJoin,
} from '../index';

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  const { list } = params;
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();

  for (const from of list) {
    const { results, tableInfo } = await _getFromTable({ ...params, from });
    sourceMap.set(from, _listToItetator(results));
    tableInfoMap.set(from, tableInfo);
  }
  return { sourceMap, tableInfoMap, orderMap: new Map() };
}
async function _getFromTable(
  params: RowListParams & { from: FromJoin }
): Promise<{ results: Row[]; tableInfo: QueryTableInfo }> {
  const { dynamodb, session, signal } = params;
  switch (params.from.table.toLowerCase()) {
    case 'catalogs':
      return { results: deepClone(CATALOGS_LIST), tableInfo: CATALOGS_INFO };
    case 'schemata': {
      const f = _pushdownFilter(params, 'schema_name');
      if (f.schemas !== null && f.schemas.length === 0) {
        return { results: [], tableInfo: SCHEMATA_INFO };
      }
      const databases: DatabaseListEntry[] = [];
      if (f.schemas === null) {
        databases.push(
          ...(await getDatabaseList({ dynamodb, session, signal }))
        );
      } else {
        for (const database of f.schemas) {
          const db = await getDatabase({ dynamodb, session, database, signal });
          if (db) {
            databases.push(db);
          }
        }
      }
      const results: Row[] = databases.map((entry) => ({
        catalog_name: 'def',
        schema_name: entry.database,
        default_character_set_name: charsetName(
          COLLATION_CHARSET_MAP[entry.collation]
        ),
        default_collation_name: collationName(entry.collation),
        sql_path: null,
        default_encryption: 'NO',
      }));
      return { results, tableInfo: SCHEMATA_INFO };
    }
    case 'tables': {
      const f = _pushdownFilter(params, 'table_schema');
      if (f.schemas !== null && f.schemas.length === 0) {
        return { results: [], tableInfo: TABLES_INFO };
      }
      const results: Row[] = [];
      for (const database of await _enumeratedDatabases(params, f)) {
        const tables = await getTableList({
          dynamodb,
          database,
          session,
          signal,
        });
        for (const table of tables) {
          if (!_tableAllowed(f, table)) {
            continue;
          }
          results.push(await _tableToTable(database, table, params));
        }
      }
      return { results, tableInfo: TABLES_INFO };
    }
    case 'character_sets':
      return {
        results: deepClone(CHARACTER_SETS_LIST),
        tableInfo: CHARACTER_SETS_INFO,
      };
    case 'collations':
      return {
        results: deepClone(COLLATIONS_LIST),
        tableInfo: COLLATIONS_INFO,
      };
    case 'views':
      return { results: [], tableInfo: VIEWS_INFO };
    case 'routines':
      return { results: [], tableInfo: ROUTINES_INFO };
    case 'events':
      return { results: [], tableInfo: EVENTS_INFO };
    case 'schema_privileges':
      return { results: [], tableInfo: SCHEMA_PRIVILEGES_INFO };
    case 'table_privileges':
      return { results: [], tableInfo: TABLE_PRIVILEGES_INFO };
    case 'column_privileges':
      return { results: [], tableInfo: COLUMN_PRIVILEGES_INFO };
    case 'user_privileges':
      return { results: [], tableInfo: USER_PRIVILEGES_INFO };
    case 'columns': {
      const f = _pushdownFilter(params, 'table_schema');
      if (f.schemas !== null && f.schemas.length === 0) {
        return { results: [], tableInfo: COLUMNS_INFO };
      }
      const results: Row[] = [];
      for (const database of await _enumeratedDatabases(params, f)) {
        const tables = await getTableList({
          dynamodb,
          database,
          session,
          signal,
        });
        for (const table of tables) {
          if (!_tableAllowed(f, table)) {
            continue;
          }
          const engine = await getEngine({
            dynamodb,
            session,
            database,
            table,
            signal,
          });
          const data = await engine.getTableInfo({
            dynamodb,
            database,
            table,
            session,
            signal,
          });
          const isMemory = engine === getEngineByName('memory');
          results.push(
            ...data.column_list.map((column, i) =>
              _columnToColumns(
                database,
                table,
                i,
                column,
                data,
                session,
                isMemory
              )
            )
          );
        }
      }
      return { results, tableInfo: COLUMNS_INFO };
    }
  }
  throw new SQLError({ err: 'ER_BAD_TABLE_ERROR', args: [params.from.table] });
}
function _pushdownFilter(
  params: RowListParams & { from: FromJoin },
  schemaColumn: 'schema_name' | 'table_schema'
): SchemaTableFilter {
  const {
    where,
    session,
    signal,
    columnRefMap,
    subqueryValues,
    nullableFroms,
    from,
  } = params;
  const is_left_join = from.join ? from.join.indexOf('LEFT') >= 0 : false;
  const is_nullable = nullableFroms?.has(from) === true;
  if (!where || is_left_join || is_nullable) {
    return { schemas: null, tables: null };
  }
  return extractSchemaTableFilter(where, {
    from,
    schemaColumn,
    session,
    signal,
    columnRefMap,
    subqueryValues,
  });
}
async function _enumeratedDatabases(
  params: RowListParams & { from: FromJoin },
  f: SchemaTableFilter
): Promise<string[]> {
  const { dynamodb, session, signal } = params;
  if (f.schemas === null) {
    const databases = await getDatabaseList({ dynamodb, session, signal });
    return databases.map((entry) => entry.database);
  }
  const out: string[] = [];
  for (const database of f.schemas) {
    const db = await getDatabase({ dynamodb, session, database, signal });
    if (db) {
      out.push(db.database);
    }
  }
  return out;
}
function _tableAllowed(f: SchemaTableFilter, table: string): boolean {
  return f.tables === null || f.tables.includes(table.toLowerCase());
}
async function _tableToTable(
  database: string,
  table: string,
  params: RowListParams
): Promise<Row> {
  const { dynamodb, session, signal } = params;
  const tableInfo =
    engineForPseudoDatabase(database.toLowerCase()) === 'raw'
      ? undefined
      : await (
          await getEngine({ dynamodb, session, database, table, signal })
        ).getTableInfo({ dynamodb, database, table, session, signal });
  const table_comment = tableInfo?.comment;
  return {
    table_catalog: 'def',
    table_schema: database,
    table_name: table,
    table_type: 'BASE TABLE',
    engine: null,
    version: 10n,
    row_format: 'Dynamic',
    table_rows: 0n,
    avg_row_length: 0n,
    data_length: 0n,
    max_data_length: 0n,
    index_length: 0n,
    data_free: 0n,
    auto_increment: tableInfo?.autoIncrement ?? null,
    create_time: new SQLDateTime({ time: Date.now() / 1000 }),
    update_time: null,
    check_time: null,
    table_collation: null,
    checksum: null,
    create_options: '',
    table_comment: table_comment ?? '',
  };
}
const INTEGER_PRECISION: Partial<Record<string, number>> = {
  TINYINT: 3,
  SMALLINT: 5,
  MEDIUMINT: 7,
  INT: 10,
  BIGINT: 19,
};
const UNSIGNED_INTEGER_PRECISION: Partial<Record<string, number>> = {
  TINYINT: 3,
  SMALLINT: 5,
  MEDIUMINT: 7,
  INT: 10,
  BIGINT: 20,
};

function _columnToColumns(
  database: string,
  table: string,
  index: number,
  column: ColumnDef,
  info: TableInfo,
  session: Session,
  isMemory: boolean
): Row {
  const name_lc = column.name.toLowerCase();
  const firstOf = info.indexList.filter(
    (idx) => idx.column_list[0]?.toLowerCase() === name_lc
  );
  const column_key = info.primary_key.some((c) => c.toLowerCase() === name_lc)
    ? 'PRI'
    : firstOf.some((idx) => idx.unique && idx.column_list.length === 1)
      ? 'UNI'
      : firstOf.length > 0
        ? 'MUL'
        : '';
  const collation_name = column.collation
    ? collationName(column.collation)
    : null;
  const charset = column.collation
    ? COLLATION_CHARSET_MAP[column.collation]
    : null;
  const charset_name = charset ? charsetName(charset) : null;
  let character_maximum_length: number | null = null;
  let charset_size: number | null = null;
  let numeric_precision: number | null = null;
  let numeric_scale: number | null = null;
  let datetime_precision: number | null = null;
  let character_octet_length: number | null = null;
  let column_type = column.mysqlType.toLowerCase();
  switch (column.mysqlType) {
    case 'ENUM':
      column_type = memberColumnType('enum', column.members ?? []);
      if (isMemory) {
        character_maximum_length = Math.max(
          0,
          ...(column.members ?? []).map((member) => member.length)
        );
        character_octet_length = character_maximum_length * 4;
      }
      break;
    case 'SET':
      column_type = memberColumnType('set', column.members ?? []);
      if (isMemory) {
        character_maximum_length = (column.members ?? []).join(',').length;
        character_octet_length = character_maximum_length * 4;
      }
      break;
    case 'INT':
      numeric_precision = 10;
      if (isMemory) {
        numeric_scale = 0;
      }
      break;
    case 'TINYINT':
    case 'SMALLINT':
    case 'MEDIUMINT':
    case 'BIGINT':
      if (isMemory) {
        numeric_precision =
          (column.unsigned ? UNSIGNED_INTEGER_PRECISION : INTEGER_PRECISION)[
            column.mysqlType
          ] ?? null;
        numeric_scale = 0;
      }
      break;
    case 'FLOAT':
    case 'DOUBLE':
      if (isMemory) {
        numeric_precision = column.mysqlType === 'FLOAT' ? 12 : 22;
      }
      break;
    case 'BIT':
      if (isMemory) {
        numeric_precision = column.length ?? 1;
        column_type = `bit(${numeric_precision})`;
      }
      break;
    case 'BINARY':
    case 'VARBINARY':
      if (isMemory) {
        character_maximum_length =
          column.length ?? (column.mysqlType === 'BINARY' ? 1 : 0);
        character_octet_length = character_maximum_length;
        column_type += `(${character_maximum_length})`;
      }
      break;
    case 'VARCHAR':
    case 'CHAR':
      character_maximum_length =
        column.length ?? (isMemory && column.mysqlType === 'CHAR' ? 1 : 255);
      charset_size = charset ? CHARSET_BYTE_MAP[charset] : 1;
      column_type += `(${character_maximum_length})`;
      break;
    case 'TIMESTAMP':
    case 'DATETIME':
    case 'TIME':
      datetime_precision = column.fsp ?? 0;
      if (!isMemory || datetime_precision > 0) {
        column_type += `(${datetime_precision})`;
      }
      break;
    case 'DECIMAL':
      numeric_precision = column.precision ?? (isMemory ? 10 : 0);
      numeric_scale = column.scale ?? 0;
      column_type += `(${numeric_precision},${numeric_scale})`;
      break;
  }
  if (isMemory) {
    column_type += unsignedSuffix(column);
  }
  character_octet_length ??=
    character_maximum_length && charset_size
      ? character_maximum_length * charset_size
      : null;

  return {
    table_catalog: 'def',
    table_schema: database,
    table_name: table,
    column_name: column.name,
    ordinal_position: index + 1,
    column_default: columnDefaultText(column, session.timeZone),
    is_nullable: column.nullable === true ? 'YES' : 'NO',
    data_type: column.mysqlType.toLowerCase(),
    character_maximum_length: character_maximum_length,
    character_octet_length: character_octet_length,
    numeric_precision: numeric_precision,
    numeric_scale: numeric_scale,
    datetime_precision: datetime_precision,
    character_set_name: charset_name,
    collation_name: collation_name,
    column_type: column_type,
    column_key,
    extra: columnExtraParts(column).join(' '),
    privileges: 'select,insert,update,references',
    column_comment: column.comment ?? '',
    generation_expression: '',
    srs_id: null,
  };
}
async function* _listToItetator<T>(list: T[]) {
  yield list;
}
