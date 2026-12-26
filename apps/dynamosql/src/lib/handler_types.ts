import type { Session } from '../session';
import type { createDynamoDB } from './dynamodb';
import type { Row } from './engine';
import type { MysqlValue } from './types/value_type';
import type { From } from 'node-sql-parser/build/mysql';

export type { SelectResult } from './select_handler';
export type { ShowResult } from './show_handler';

export type DynamoDBClient = ReturnType<typeof createDynamoDB>;

type SourceMap = Map<From, Row | null>;

export interface SourceRow {
  source: SourceMap;
  group: null | SourceRow[];
  result: null | MysqlValue[];
  aggValues?: MysqlValue[];
  windowValues?: MysqlValue[];
}
export interface SourceRowResult {
  source: SourceMap;
  group: null | SourceRow[];
  result: MysqlValue[];
}
export interface SourceRowGroup {
  source: SourceMap;
  group: SourceRow[];
  result: null | MysqlValue[];
}
export interface SourceRowResultGroup {
  source: SourceMap;
  group: SourceRow[];
  result: MysqlValue[];
}

export interface HandlerParams<T> {
  ast: T;
  dynamodb: DynamoDBClient | null;
  session: Session;
  signal: AbortSignal;
}
export interface AffectedResult {
  affectedRows: number;
  insertId?: bigint;
}
export interface ChangedResult extends AffectedResult {
  changedRows: number;
}
