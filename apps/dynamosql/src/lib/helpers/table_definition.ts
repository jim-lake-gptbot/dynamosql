import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import type { Session } from '@/session';

import * as SchemaManager from '../schema_manager';

import type {
  ColumnDefParam,
  CreateTableParams,
  KeyDef,
  UniqueDefParam,
} from '../engine';
import type { DynamoDBClient } from '../handler_types';

const BLOB_TYPES = new Set<string>([
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'TINYBLOB',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

export interface TableDefinitionCheck {
  column_list: ColumnDefParam[];
  primary_key: readonly string[];
  unique_list: readonly UniqueDefParam[];
  index_list: readonly UniqueDefParam[];
  isMemory: boolean;
  unprefixedKeyNames: ReadonlySet<string>;
}

export interface LoadTableDefinitionParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  database: string;
  table: string;
  signal: AbortSignal;
}

export function toKeyList(
  names: readonly string[],
  column_list: readonly ColumnDefParam[]
): KeyDef[] {
  return names.map((name) => ({
    name,
    mysqlType:
      column_list.find((col) => col.name === name)?.mysqlType ?? 'VARCHAR',
  }));
}

export function validateTableDefinition(def: TableDefinitionCheck): void {
  const {
    column_list,
    primary_key,
    unique_list,
    index_list,
    isMemory,
    unprefixedKeyNames,
  } = def;
  const all_keys = [...unique_list, ...index_list];

  const column_names = new Set<string>();
  for (const col of column_list) {
    const name_lc = col.name.toLowerCase();
    if (column_names.has(name_lc)) {
      throw new SQLError({ err: 'ER_DUP_FIELDNAME', args: [col.name] });
    }
    column_names.add(name_lc);
  }

  const key_names = new Set<string>();
  for (const key of all_keys) {
    const name_lc = key.name.toLowerCase();
    if (key_names.has(name_lc)) {
      throw new SQLError({ err: 'ER_DUP_KEYNAME', args: [key.name] });
    }
    key_names.add(name_lc);
  }

  const key_column_names = new Set<string>(
    primary_key.map((name) => name.toLowerCase())
  );
  for (const key of all_keys) {
    for (const part of key.key_list) {
      key_column_names.add(part.name.toLowerCase());
    }
  }
  for (const name of key_column_names) {
    if (!column_names.has(name)) {
      throw new SQLError({ err: 'ER_KEY_COLUMN_DOES_NOT_EXITS', args: [name] });
    }
  }

  for (const col of column_list) {
    const name_lc = col.name.toLowerCase();
    if (!key_column_names.has(name_lc)) {
      continue;
    }
    if (col.mysqlType === 'JSON') {
      throw new SQLError({ err: 'ER_JSON_USED_AS_KEY', args: [col.name] });
    }
    if (
      isMemory &&
      BLOB_TYPES.has(col.mysqlType) &&
      unprefixedKeyNames.has(name_lc)
    ) {
      throw new SQLError({
        err: 'ER_BLOB_KEY_WITHOUT_LENGTH',
        args: [col.name],
      });
    }
  }

  for (const col of column_list) {
    if (col.autoIncrement) {
      col.nullable = false;
    }
  }

  for (const name of primary_key) {
    const key_column = column_list.find(
      (col) => col.name.toLowerCase() === name.toLowerCase()
    );
    if (key_column) {
      key_column.nullable = false;
    }
  }
  for (const col of column_list) {
    if (col.nullable === false && col.default === null) {
      col.default = undefined;
    }
  }

  if (isMemory) {
    const auto_columns = column_list.filter((col) => col.autoIncrement);
    if (auto_columns.length > 1) {
      throw new SQLError({ err: 'ER_WRONG_AUTO_KEY' });
    }
    const key_starts = new Set<string>();
    if (primary_key.length > 0) {
      key_starts.add(String(primary_key[0]).toLowerCase());
    }
    for (const key of all_keys) {
      const first = key.key_list[0];
      if (first) {
        key_starts.add(first.name.toLowerCase());
      }
    }
    for (const col of auto_columns) {
      if (!key_starts.has(col.name.toLowerCase())) {
        throw new SQLError({ err: 'ER_WRONG_AUTO_KEY' });
      }
    }
  }
}

export async function loadTableDefinition(
  params: LoadTableDefinitionParams
): Promise<CreateTableParams> {
  const { dynamodb, session, database, table, signal } = params;
  const engine = await SchemaManager.getEngine({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const info = await engine.getTableInfo({
    dynamodb,
    session,
    database,
    table,
    signal,
  });
  const column_list: ColumnDefParam[] = info.column_list.map((col) => ({
    name: col.name,
    mysqlType: col.mysqlType,
    length: col.length ?? null,
    precision: col.precision ?? null,
    scale: col.scale ?? null,
    fsp: col.fsp ?? null,
    unsigned: col.unsigned,
    members: col.members,
    collation: col.collation ?? null,
    nullable: col.nullable,
    autoIncrement: col.autoIncrement,
    default: col.default,
    defaultExpr: col.defaultExpr,
    defaultNow: col.defaultNow,
    onUpdateNow: col.onUpdateNow,
    comment: col.comment,
  }));
  const unique_list: UniqueDefParam[] = [];
  const index_list: UniqueDefParam[] = [];
  for (const index of info.indexList) {
    const def: UniqueDefParam = {
      name: index.name,
      key_list: toKeyList(index.column_list, column_list),
      type: index.type,
    };
    if (index.unique) {
      unique_list.push(def);
    } else {
      index_list.push(def);
    }
  }
  return {
    dynamodb,
    session,
    database,
    table,
    signal,
    collation: info.collation ?? COLLATIONS.UTF8MB4_0900_BIN,
    primary_key: [...info.primary_key],
    primaryType: info.primaryType,
    column_list,
    unique_list,
    index_list,
    comment: info.comment,
  };
}

export function removeIndex(definition: CreateTableParams, name: string): void {
  const name_lc = name.toLowerCase();
  const before = definition.unique_list.length + definition.index_list.length;
  definition.unique_list = definition.unique_list.filter(
    (key) => key.name.toLowerCase() !== name_lc
  );
  definition.index_list = definition.index_list.filter(
    (key) => key.name.toLowerCase() !== name_lc
  );
  if (definition.unique_list.length + definition.index_list.length === before) {
    throw new SQLError({ err: 'ER_CANT_DROP_FIELD_OR_KEY', args: [name] });
  }
}
