import { SQLError } from '../../../error';

import type { ChangedResult, AffectedResult, OptimizeMessage } from '../index';

export * from './ddl';
export * from './select';

export async function commit(_params: unknown): Promise<void> {}
export async function rollback(_params: unknown): Promise<void> {}
export async function createTable() {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function dropTable() {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function createIndex(): Promise<AffectedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function deleteIndex(): Promise<AffectedResult> {
  throw new SQLError({
    code: 'ER_DBACCESS_DENIED_ERROR',
    args: ['user', 'information_schema'],
  });
}
export async function addColumn(): Promise<never> {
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
