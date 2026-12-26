import type { Session } from '@/session';

import * as SchemaManager from '../schema_manager';

import type { Engine } from '../engine';
import type { DynamoDBClient } from '../handler_types';
import type { Transaction } from '../transaction_manager';

interface DatabaseTableObject {
  database: string | null | undefined;
  table: string;
}
interface EngineGroup<T> {
  engine: Engine;
  list: T[];
}
export async function makeEngineGroups<T extends DatabaseTableObject>(
  params: {
    dynamodb: DynamoDBClient | null;
    session: Session;
    signal: AbortSignal;
  },
  list: T[]
): Promise<EngineGroup<T>[]> {
  const ret: EngineGroup<T>[] = [];
  for (const obj of list) {
    params.signal.throwIfAborted();
    const { database, table } = obj;
    const engine = await SchemaManager.getEngine({
      ...params,
      database: database ?? undefined,
      table,
    });
    const found = ret.find((group) => group.engine === engine);
    if (found) {
      found.list.push(obj);
    } else {
      ret.push({ engine, list: [obj] });
    }
  }
  return ret;
}
export async function beginWriteTables(
  params: {
    dynamodb: DynamoDBClient | null;
    session: Session;
    transaction: Transaction;
    signal: AbortSignal;
  },
  list: { database: string; table: string }[]
): Promise<void> {
  const groups = await makeEngineGroups(params, list);
  for (const group of groups) {
    params.signal.throwIfAborted();
    await group.engine.beginWrite({ ...params, list: group.list });
  }
}
