import { SQLError } from '../../error';

import * as InformationSchemaEngine from './information_schema';
import * as MemoryEngine from './memory';
import * as MvccEngine from './mvcc';
import * as RawEngine from './raw';

import type { COLLATIONS } from '../../constants/mysql';
import type { Session } from '../../session';
import type { Types } from '../../types';
import type { SubqueryValues } from '../expression';
import type {
  DynamoDBClient,
  ChangedResult,
  AffectedResult,
} from '../handler_types';
import type { ColumnRefInfo } from '../helpers/column_ref_helper';
import type { Transaction } from '../transaction_manager';
import type { MysqlType, MysqlValue } from '../types/value_type';
import type {
  Join,
  Binary,
  Function,
  Unary,
  FulltextSearch,
  ColumnRef,
  BaseFrom,
  From,
  SetList,
  ExpressionValue,
} from 'node-sql-parser/build/mysql';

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
  hasNoDefault?: boolean;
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
export type FromJoin = BaseFrom & Partial<Join>;
export interface ColumnDirection {
  column: string;
  direction: 'ASC' | 'DESC';
}
export type OrderBySpec = ColumnDirection[];
export interface RowListParams {
  dynamodb: DynamoDBClient;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction | null;
  list: FromJoin[];
  where?: Binary | Function | Unary | FulltextSearch | ColumnRef | null;
  requestSets: Map<From, Set<string>>;
  requestAll: Map<From, boolean>;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  subqueryValues?: SubqueryValues;
  orderBy?: Map<From, OrderBySpec>;
  nullableFroms?: Set<From>;
}
export type CellValue = MysqlValue;
export type CellRow = Record<string, CellValue>;
export type Row = CellRow;
export type EngineValue = CellValue;
export type SourceMap = Map<From, AsyncIterable<Row[]>>;
export type QueryColumnInfo = Omit<Partial<ColumnDef>, 'name'> & {
  name: string;
  name_lc: string;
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
export interface CommitParams<T = Row> {
  engine: Engine;
  dynamodb: DynamoDBClient;
  session: Session;
  transaction: Transaction;
  data: Record<string, TableData<T>>;
}
export interface TableListParams {
  dynamodb: DynamoDBClient;
  session: Session;
  signal?: AbortSignal;
}
export interface TableListEntry {
  database: string;
  table: string;
}
export interface TableInfoParams {
  dynamodb: DynamoDBClient;
  database: string;
  table: string;
  session: Session;
  signal?: AbortSignal;
}
export interface CreateTableParams {
  dynamodb: DynamoDBClient;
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
  signal?: AbortSignal;
  comment?: string;
  autoIncrementStart?: bigint;
}
export interface UniqueDefParam {
  name: string;
  key_list: KeyDef[];
  type: IndexType;
}
export interface DropTableParams {
  dynamodb: DynamoDBClient;
  table: string;
  session: Session;
  database: string;
  signal?: AbortSignal;
}
export interface KeyDef {
  name: string;
  mysqlType: MysqlType;
}
export interface ColumnPosition {
  first?: boolean;
  after?: string;
}
export type SortDirection = 'ASC' | 'DESC';
export type IndexKeyPart =
  | { column: string; prefixLength: number | null; direction: SortDirection }
  | { expression: ExpressionValue; direction: SortDirection };
export interface IndexChange {
  name: string | null;
  kind: 'index' | 'unique' | 'fulltext' | 'spatial';
  key_list: IndexKeyPart[];
  type: IndexType;
  visible: boolean;
  comment: string | null;
}
export type ReferenceAction =
  'RESTRICT' | 'CASCADE' | 'SET NULL' | 'NO ACTION' | 'SET DEFAULT';
export interface ForeignKeyChange {
  name: string | null;
  columns: string[];
  refDatabase: string | null;
  refTable: string;
  refColumns: string[];
  onDelete: ReferenceAction | null;
  onUpdate: ReferenceAction | null;
}
export interface TableOptions {
  engine?: string;
  comment?: string;
  autoIncrement?: bigint;
  charset?: string;
  collation?: COLLATIONS;
  rowFormat?: string;
  encryption?: boolean;
}
export interface PartitionDefinition {
  name: string;
  values: ExpressionValue[] | 'MAXVALUE' | null;
}
export interface PartitionSpec {
  method: 'HASH' | 'KEY' | 'RANGE' | 'LIST';
  expression: ExpressionValue | null;
  columns: string[];
  count: number | null;
  definitions: PartitionDefinition[];
}
export type PartitionOperation =
  | 'DROP'
  | 'DISCARD'
  | 'IMPORT'
  | 'TRUNCATE'
  | 'ANALYZE'
  | 'CHECK'
  | 'OPTIMIZE'
  | 'REBUILD'
  | 'REPAIR';
export type TableChange =
  | { type: 'addColumn'; column: ColumnDefParam; position: ColumnPosition }
  | {
      type: 'changeColumn';
      name: string;
      column: ColumnDefParam;
      position: ColumnPosition | null;
    }
  | { type: 'renameColumn'; from: string; to: string }
  | { type: 'dropColumn'; name: string }
  | {
      type: 'setColumnDefault';
      name: string;
      default: MysqlValue | null;
      defaultExpr: ExpressionValue | null;
    }
  | { type: 'dropColumnDefault'; name: string }
  | { type: 'setColumnVisibility'; name: string; visible: boolean }
  | { type: 'addIndex'; index: IndexChange }
  | { type: 'dropIndex'; name: string }
  | { type: 'renameIndex'; from: string; to: string }
  | { type: 'setIndexVisibility'; name: string; visible: boolean }
  | { type: 'addPrimaryKey'; key_list: IndexKeyPart[]; indexType: IndexType }
  | { type: 'dropPrimaryKey' }
  | { type: 'addForeignKey'; foreignKey: ForeignKeyChange }
  | { type: 'dropForeignKey'; name: string }
  | {
      type: 'addCheck';
      name: string | null;
      expression: ExpressionValue;
      enforced: boolean;
    }
  | { type: 'dropCheck'; name: string }
  | { type: 'dropConstraint'; name: string }
  | { type: 'setConstraintEnforced'; name: string; enforced: boolean }
  | { type: 'renameTable'; database: string | null; table: string }
  | { type: 'setTableOptions'; options: TableOptions }
  | { type: 'convertCharset'; charset: string; collation: COLLATIONS | null }
  | { type: 'orderBy'; columns: { column: string; direction: SortDirection }[] }
  | { type: 'force' }
  | { type: 'toggleKeys'; enabled: boolean }
  | { type: 'setTablespaceImport'; operation: 'DISCARD' | 'IMPORT' }
  | {
      type: 'setAlgorithm';
      algorithm: 'DEFAULT' | 'INSTANT' | 'INPLACE' | 'COPY';
    }
  | { type: 'setLock'; lock: 'DEFAULT' | 'NONE' | 'SHARED' | 'EXCLUSIVE' }
  | { type: 'setValidation'; enabled: boolean }
  | { type: 'partitionBy'; spec: PartitionSpec }
  | { type: 'removePartitioning' }
  | { type: 'addPartition'; definitions: PartitionDefinition[] }
  | {
      type: 'reorganizePartition';
      names: string[];
      definitions: PartitionDefinition[];
    }
  | { type: 'coalescePartition'; count: number }
  | {
      type: 'exchangePartition';
      name: string;
      database: string | null;
      table: string;
      validation: boolean;
    }
  | {
      type: 'partitionOperation';
      operation: PartitionOperation;
      partitions: string[] | 'ALL';
    };
export interface ModifyTableParams {
  dynamodb: DynamoDBClient;
  session: Session;
  database: string;
  table: string;
  transaction: Transaction | null;
  changes: TableChange[];
  signal: AbortSignal;
}
export interface ModifyTableResult {
  affectedRows?: number;
}
export interface DeleteChange {
  database: string;
  table: string;
  key_list: string[];
  delete_list: EngineValue[][];
}
export interface DeleteParams {
  dynamodb: DynamoDBClient;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction;
  from: BaseFrom;
  where: Binary | Function | Unary | FulltextSearch | null;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
}
export interface MultiDeleteParams {
  dynamodb: DynamoDBClient;
  session: Session;
  transaction: Transaction;
  list: DeleteChange[];
}
export interface SetClause {
  column: string;
  value: CellValue;
}
export interface UpdateItem {
  key: EngineValue[];
  set_list: SetClause[];
}
export interface UpdateChange {
  database: string;
  table: string;
  key_list: string[];
  update_list: UpdateItem[];
}
export interface UpdateParams {
  dynamodb: DynamoDBClient;
  session: Session;
  signal: AbortSignal;
  transaction: Transaction;
  set: SetList[];
  from: BaseFrom;
  where: Binary | Function | Unary | FulltextSearch | null;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
}
export interface MultiUpdateParams {
  dynamodb: DynamoDBClient;
  session: Session;
  transaction: Transaction;
  list: UpdateChange[];
  ignore?: boolean;
}
export interface InsertParams {
  dynamodb: DynamoDBClient;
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
  dynamodb: DynamoDBClient;
  session: Session;
  database: string;
  table: string;
  signal: AbortSignal;
}
export interface OptimizeMessage {
  msgType: string;
  msgText: string;
}

export interface Engine {
  commit(params: CommitParams): Promise<void>;
  rollback(params: CommitParams): Promise<void>;
  getTableList(params: TableListParams): Promise<TableListEntry[]>;
  createTable(params: CreateTableParams): Promise<void>;
  dropTable(params: DropTableParams): Promise<void>;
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
  getTableList: async () => {
    throw new Error('unsupported');
  },
  createTable: async () => {
    throw new Error('unsupported');
  },
  dropTable: async () => {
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
    getTableList: async () => {
      throw error;
    },
    createTable: async () => {
      throw error;
    },
    dropTable: async () => {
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
    getTableList: async () => {
      throw error;
    },
    createTable: async () => {
      throw error;
    },
    dropTable: async () => {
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
