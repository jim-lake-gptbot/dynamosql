import type { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import type { Session } from '@/session';
import type { Types } from '@/types';

import * as InformationSchemaEngine from './information_schema';
import * as MemoryEngine from './memory';
import * as MvccEngine from './mvcc';
import * as PerformanceSchemaEngine from './performance_schema';
import * as RawEngine from './raw';

import type { SubqueryValues } from '../expression';
import type {
  DynamoDBClient,
  ChangedResult,
  AffectedResult,
} from '../handler_types';
import type { ColumnRefInfo } from '../helpers/column_ref_helper';
import type { Transaction } from '../transaction_manager';
import type { MysqlType, MysqlValue } from '../types/value_type';
import type { CellConvertFlags } from './helpers/cell_convert';
import type {
  Join,
  ColumnRef,
  BaseFrom,
  From,
  SetList,
  ExpressionValue,
} from 'node-sql-parser/build/mysql';

export type RowKey = string | number | bigint;
export const ROW_KEY: unique symbol = Symbol('rowKey');

export type {
  DynamoDBClient,
  ChangedResult,
  AffectedResult,
} from '../handler_types';

export interface ColumnDef {
  name: string;
  mysqlType: MysqlType;
  length?: number;
  displayLength?: number;
  computedTextWire?: Types;
  wireType?: MysqlType;
  precision?: number;
  scale?: number;
  fsp?: number;
  unsigned?: boolean;
  members?: string[];
  collation?: COLLATIONS;
  nullable?: boolean;
  default?: MysqlValue;
  defaultValue?: CellValue;
  defaultExpr?: ExpressionValue;
  defaultNow?: boolean;
  onUpdateNow?: boolean;
  autoIncrement?: boolean;
  comment?: string;
}
export interface ColumnDefParam {
  name: string;
  mysqlType: MysqlType;
  length: number | null;
  precision: number | null;
  scale: number | null;
  fsp: number | null;
  unsigned?: boolean;
  members?: string[];
  collation: COLLATIONS | null;
  nullable?: boolean;
  autoIncrement?: boolean;
  default?: MysqlValue;
  defaultExpr?: ExpressionValue;
  defaultNow?: boolean;
  onUpdateNow?: boolean;
  comment?: string;
}
export type ColumnDefUpdateParam = ColumnDefParam & { oldName?: string };
export type IndexType = 'btree' | 'hash' | null;
export interface IndexInfo {
  name: string;
  unique: boolean;
  column_list: readonly string[];
  type: IndexType;
}
export interface TableInfo {
  table: string;
  collation: COLLATIONS | null;
  comment?: string;
  autoIncrement?: bigint;
  primary_key: readonly string[];
  primaryType: IndexType;
  column_list: readonly ColumnDef[];
  indexList: readonly IndexInfo[];
  is_open: boolean;
  rowCount: bigint;
  tableSize: bigint;
}
export type FromJoin = Omit<BaseFrom, 'join'> & Partial<Join>;
export interface ColumnDirection {
  column: string;
  direction: 'ASC' | 'DESC';
}
export type OrderBySpec = ColumnDirection[];
export interface RowListParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction | null;
  list: FromJoin[];
  where?: ExpressionValue | null;
  requestSets: Map<From, Set<string>>;
  requestAll: Map<From, boolean>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues?: SubqueryValues;
  orderBy?: Map<From, OrderBySpec>;
  nullableFroms?: Set<From>;
  rowKeyFroms?: Set<From>;
}
export type CellValue = MysqlValue;
export type CellRow = Record<string, CellValue> & { [ROW_KEY]?: RowKey };
export type Row = CellRow;
export type EngineValue = CellValue;
export type SourceMap = Map<From, AsyncIterable<Row[]>>;
export type QueryColumnInfo = Omit<Partial<ColumnDef>, 'name'> & {
  name: string;
  name_lc: string;
  hasNoDefault?: boolean;
};
export interface QueryTableInfo {
  isCaseSensitive: boolean;
  is_open: boolean;
  columns: readonly QueryColumnInfo[];
}
export type TableInfoMap = Map<From, QueryTableInfo>;
export interface RowListResult {
  sourceMap: SourceMap;
  tableInfoMap: TableInfoMap;
  orderMap: Map<From, OrderBySpec>;
}
export interface TableData<T = Row> {
  database: string;
  table: string;
  data: { row_map: Map<string, T> };
}
export interface BeginWriteParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  transaction: Transaction;
  list: { database: string; table: string }[];
  signal: AbortSignal;
}
export interface CommitParams<T = Row> {
  engine: Engine;
  dynamodb: DynamoDBClient | null;
  session: Session;
  transaction: Transaction;
  data: Record<string, TableData<T>>;
  signal: AbortSignal;
}
export interface TableListParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  signal: AbortSignal;
}
export interface TableListEntry {
  database: string;
  table: string;
}
export interface TableList {
  version: number;
  list: TableListEntry[];
}
export interface DatabaseListEntry {
  database: string;
  collation: COLLATIONS;
}
export interface DatabaseList {
  version: number;
  list: DatabaseListEntry[];
}
export interface TableInfoParams {
  dynamodb: DynamoDBClient | null;
  database: string;
  table: string;
  session: Session;
  signal: AbortSignal;
}
export interface CreateTableParams {
  dynamodb: DynamoDBClient | null;
  table: string;
  collation: COLLATIONS;
  primary_key: string[];
  column_list: ColumnDefParam[];
  unique_list: UniqueDefParam[];
  index_list: UniqueDefParam[];
  primaryType: IndexType;
  session: Session;
  database: string;
  is_temp?: boolean;
  signal: AbortSignal;
  comment?: string;
  autoIncrementStart?: bigint;
}
export interface UniqueDefParam {
  name: string;
  key_list: KeyDef[];
  type: IndexType;
}
export interface DropTablesParams {
  dynamodb: DynamoDBClient | null;
  tables: { database: string; table: string }[];
  session: Session;
  signal: AbortSignal;
}
export interface KeyDef {
  name: string;
  mysqlType: MysqlType;
}
export type SortDirection = 'ASC' | 'DESC';
export type IndexKeyPart =
  | { column: string; prefixLength: number | null; direction: SortDirection }
  | { expression: ExpressionValue; direction: SortDirection };
export type ModifyTableParams = Omit<
  CreateTableParams,
  'column_list' | 'signal'
> & {
  column_list: ColumnDefUpdateParam[];
  newTable?: string;
  newDatabase?: string;
  signal: AbortSignal;
};
export interface ModifyTableResult {
  affectedRows?: number;
}
export interface DeleteChange {
  database: string;
  table: string;
  delete_list: RowKey[];
}
export interface DeleteParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction;
  from: BaseFrom;
  where: ExpressionValue | null;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
}
export interface MultiDeleteParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  transaction: Transaction;
  list: DeleteChange[];
  signal: AbortSignal;
}
export interface SetClause {
  column: string;
  value: CellValue;
}
export interface UpdateItem {
  key: RowKey;
  set_list: SetClause[];
}
export interface UpdateChange {
  database: string;
  table: string;
  update_list: UpdateItem[];
}
export interface UpdateParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction;
  set: SetList[];
  from: BaseFrom;
  where: ExpressionValue | null;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  ignore?: boolean;
}
export interface MultiUpdateParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  transaction: Transaction;
  list: UpdateChange[];
  ignore?: boolean;
  signal: AbortSignal;
}
export interface InsertParams {
  dynamodb: DynamoDBClient | null;
  database: string;
  table: string;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction;
  list: CellRow[];
  duplicate_mode?: 'ignore' | 'replace' | 'update';
  on_duplicate_update?: SetList[];
  is_ignore?: boolean;
  single_row?: boolean;
}

export interface OptimizeTableParams {
  dynamodb: DynamoDBClient | null;
  session: Session;
  database: string;
  table: string;
  signal: AbortSignal;
}
export interface OptimizeMessage {
  msgType: string;
  msgText: string;
}

export interface RowLockList {
  database: string;
  table: string;
  rowKeys: RowKey[];
  mode: 'S' | 'X';
}
export interface LockRowsParams {
  session: Session;
  transaction: Transaction;
  locks: RowLockList[];
  wait: 'wait' | 'nowait' | 'skip';
  timeoutSeconds: number;
  signal: AbortSignal;
}
export interface LockRowsResult {
  acquired: RowKey[][];
  skipped: RowKey[][];
}
export interface UnlockRowsParams {
  session: Session;
  transaction: Transaction;
  locks: Omit<RowLockList, 'mode'>[];
}

export interface RowTrackParams {
  session: Session;
  tables: { database: string; table: string }[];
}
export interface RowTrackResult {
  database: string;
  table: string;
  rowKeys: RowKey[];
}

export interface Engine {
  storeCell?: (
    cell: CellValue,
    column: ColumnDef,
    flags: CellConvertFlags
  ) => CellValue;
  lockRows?(params: LockRowsParams): Promise<LockRowsResult>;
  unlockRows?(params: UnlockRowsParams): void;
  commit(params: CommitParams): Promise<void>;
  rollback(params: CommitParams): Promise<void>;
  beginWrite(params: BeginWriteParams): Promise<void>;
  startRowTrack(params: RowTrackParams): () => RowTrackResult[];
  getTableList(params: TableListParams): Promise<TableList>;
  getDatabaseList(params: TableListParams): Promise<DatabaseList>;
  createTable(params: CreateTableParams): Promise<void>;
  dropTables(params: DropTablesParams): Promise<void>;
  modifyTable(params: ModifyTableParams): Promise<ModifyTableResult>;
  getTableInfo(params: TableInfoParams): Promise<TableInfo>;
  getRowList(params: RowListParams): Promise<RowListResult>;
  singleDelete(params: DeleteParams): Promise<AffectedResult>;
  multipleDelete(params: MultiDeleteParams): Promise<AffectedResult>;
  singleUpdate(params: UpdateParams): Promise<ChangedResult>;
  multipleUpdate(params: MultiUpdateParams): Promise<ChangedResult>;
  insertRowList(params: InsertParams): Promise<AffectedResult>;
  optimizeTable(params: OptimizeTableParams): Promise<OptimizeMessage[]>;
}

const NullEngine: Engine = {
  commit: async () => {
    throw new Error('unsupported');
  },
  rollback: async () => {
    throw new Error('unsupported');
  },
  beginWrite: async () => {
    throw new Error('unsupported');
  },
  startRowTrack: () => {
    return () => [];
  },
  getTableList: async () => {
    throw new Error('unsupported');
  },
  getDatabaseList: async () => {
    throw new Error('unsupported');
  },
  createTable: async () => {
    throw new Error('unsupported');
  },
  dropTables: async () => {
    throw new Error('unsupported');
  },
  modifyTable: async () => {
    throw new Error('unsupported');
  },
  getTableInfo: async () => {
    throw new Error('unsupported');
  },
  getRowList: async () => {
    throw new Error('unsupported');
  },
  singleDelete: async () => {
    throw new Error('unsupported');
  },
  multipleDelete: async () => {
    throw new Error('unsupported');
  },
  singleUpdate: async () => {
    throw new Error('unsupported');
  },
  multipleUpdate: async () => {
    throw new Error('unsupported');
  },
  insertRowList: async () => {
    throw new Error('unsupported');
  },
  optimizeTable: async () => {
    throw new Error('unsupported');
  },
};
export function getEngineByName(name: string): Engine {
  switch (name) {
    case 'raw':
      return RawEngine;
    case 'memory':
      return MemoryEngine;
    case 'information_schema':
      return InformationSchemaEngine;
    case 'performance_schema':
      return PerformanceSchemaEngine;
    case 'mvcc':
      return MvccEngine;
    default:
      return NullEngine;
  }
}
export function getDatabaseError(database: string): Engine {
  const error = new SQLError({ err: 'db_not_found', args: [database] });
  return {
    commit: async () => {
      throw error;
    },
    rollback: async () => {
      throw error;
    },
    beginWrite: async () => {
      throw error;
    },
    startRowTrack: () => {
      return () => [];
    },
    getTableList: async () => {
      throw error;
    },
    getDatabaseList: async () => {
      throw error;
    },
    createTable: async () => {
      throw error;
    },
    dropTables: async () => {
      throw error;
    },
    modifyTable: async () => {
      throw error;
    },
    getTableInfo: async () => {
      throw error;
    },
    getRowList: async () => {
      throw error;
    },
    singleDelete: async () => {
      throw error;
    },
    multipleDelete: async () => {
      throw error;
    },
    singleUpdate: async () => {
      throw error;
    },
    multipleUpdate: async () => {
      throw error;
    },
    insertRowList: async () => {
      throw error;
    },
    optimizeTable: async () => {
      throw error;
    },
  };
}

export function getTableError(table: string): Engine {
  const error = new SQLError({ err: 'table_not_found', args: [table] });
  return {
    commit: async () => {
      throw error;
    },
    rollback: async () => {
      throw error;
    },
    beginWrite: async () => {
      throw error;
    },
    startRowTrack: () => {
      return () => [];
    },
    getTableList: async () => {
      throw error;
    },
    getDatabaseList: async () => {
      throw error;
    },
    createTable: async () => {
      throw error;
    },
    dropTables: async () => {
      throw error;
    },
    modifyTable: async () => {
      throw error;
    },
    getTableInfo: async () => {
      throw error;
    },
    getRowList: async () => {
      throw error;
    },
    singleDelete: async () => {
      throw error;
    },
    multipleDelete: async () => {
      throw error;
    },
    singleUpdate: async () => {
      throw error;
    },
    multipleUpdate: async () => {
      throw error;
    },
    insertRowList: async () => {
      throw error;
    },
    optimizeTable: async () => {
      throw error;
    },
  };
}
