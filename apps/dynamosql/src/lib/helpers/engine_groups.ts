import * as SchemaManager from '../schema_manager';

import type { Session } from '../../session';
import type { Engine } from '../engine';
import type { DynamoDBClient } from '../handler_types';

interface DatabaseTableObject {
  database: string | null | undefined;
  table: string;
}
interface EngineGroup<T> {
  engine: Engine;
  list: T[];
}
export async function makeEngineGroups<T extends DatabaseTableObject>(
  params: { dynamodb: DynamoDBClient; session: Session; signal: AbortSignal },
  list: T[]
): Promise<EngineGroup<T>[]> {
  const ret: EngineGroup<T>[] = [];
  for (const obj of list) {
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
