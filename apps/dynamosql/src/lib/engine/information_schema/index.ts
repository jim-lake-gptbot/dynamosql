import { SQLError } from '@/error';

import type {
  ChangedResult,
  AffectedResult,
  OptimizeMessage,
  RowTrackResult,
} from '../index';

export * from './ddl';
export * from './select';

export async function commit(_params: unknown): Promise<void> {}
export async function rollback(_params: unknown): Promise<void> {}
export async function beginWrite(_params: unknown): Promise<void> {}
export function startRowTrack(_params: unknown): () => RowTrackResult[] {
  return () => [];
}
export async function createTable() {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function dropTables() {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function modifyTable(): Promise<never> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function singleDelete(): Promise<AffectedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function multipleDelete(): Promise<AffectedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function singleUpdate(): Promise<ChangedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function multipleUpdate(): Promise<ChangedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function insertRowList(): Promise<AffectedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function optimizeTable(): Promise<OptimizeMessage[]> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
