import { pseudoDatabases } from './engine_meta';

import type { COLLATIONS } from '../constants/mysql';

export interface TableEntry {
  table: string;
  tableEngine: string;
}
export interface SchemaEntry {
  database: string;
  collation: COLLATIONS;
  createdLocal: boolean;
  tables: Map<string, TableEntry>;
}

export interface SchemaCatalog {
  schemaMap: Map<string, SchemaEntry>;
  engineVersion: Map<string, number>;
}

export function createSchemaCatalog(options?: {
  includeDynamoDB?: boolean;
}): SchemaCatalog {
  const includeDynamoDB = options?.includeDynamoDB ?? true;
  const all = pseudoDatabases();
  const seeds = includeDynamoDB
    ? [
        ...all.filter((d) => d.engine !== 'raw'),
        ...all.filter((d) => d.engine === 'raw'),
      ]
    : all.filter((d) => d.engine !== 'raw');
  const schemaMap = new Map<string, SchemaEntry>(
    seeds.map((d) => [
      d.database,
      {
        database: d.database,
        collation: d.collation,
        createdLocal: true,
        tables: new Map(),
      },
    ])
  );
  return { schemaMap, engineVersion: new Map<string, number>() };
}

const g_schemaCatalogs = new Map<string, SchemaCatalog>();

export const MEMORY_SCHEMA_KEY = '\u0000memory';

export function getSchemaCatalog(
  clientKey: string | undefined,
  transactionDomain: string,
  includeDynamoDB = true
): SchemaCatalog {
  if (clientKey === undefined) {
    return createSchemaCatalog({ includeDynamoDB });
  }
  const key = `${clientKey}\u0000${transactionDomain}`;
  let catalog = g_schemaCatalogs.get(key);
  if (catalog === undefined) {
    catalog = createSchemaCatalog({ includeDynamoDB });
    g_schemaCatalogs.set(key, catalog);
  }
  return catalog;
}
