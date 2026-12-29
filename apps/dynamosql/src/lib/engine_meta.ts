import { COLLATIONS } from '../constants/mysql';

export interface EngineMeta {
  serves: 'user' | 'pseudo';
  pseudo?: { database: string; collation: COLLATIONS };
}

export const ENGINE_META: Readonly<Record<string, EngineMeta>> = {
  raw: {
    serves: 'pseudo',
    pseudo: { database: '_dynamodb', collation: COLLATIONS.UTF8MB4_0900_BIN },
  },
  information_schema: {
    serves: 'pseudo',
    pseudo: {
      database: 'information_schema',
      collation: COLLATIONS.UTF8MB4_0900_AI_CI,
    },
  },
  performance_schema: {
    serves: 'pseudo',
    pseudo: {
      database: 'performance_schema',
      collation: COLLATIONS.UTF8MB4_0900_AI_CI,
    },
  },
  memory: { serves: 'user' },
  mvcc: { serves: 'user' },
};

export function engineForPseudoDatabase(
  database_lc: string
): string | undefined {
  const lc = database_lc.toLowerCase();
  for (const [name, meta] of Object.entries(ENGINE_META)) {
    if (meta.pseudo?.database === lc) {
      return name;
    }
  }
  return undefined;
}

export function isPseudoDatabase(database_lc: string): boolean {
  return engineForPseudoDatabase(database_lc) !== undefined;
}

export function userEngines(active: readonly string[]): string[] {
  return active.filter((name) => ENGINE_META[name]?.serves === 'user');
}

export function enginesForDatabase(
  active: readonly string[],
  database_lc: string
): string[] {
  const pseudoEngine = engineForPseudoDatabase(database_lc);
  if (pseudoEngine !== undefined) {
    return active.includes(pseudoEngine) ? [pseudoEngine] : [];
  }
  return userEngines(active);
}

export function pseudoDatabases(): {
  engine: string;
  database: string;
  collation: COLLATIONS;
}[] {
  const out: { engine: string; database: string; collation: COLLATIONS }[] = [];
  for (const [engine, meta] of Object.entries(ENGINE_META)) {
    if (meta.pseudo !== undefined) {
      out.push({
        engine,
        database: meta.pseudo.database,
        collation: meta.pseudo.collation,
      });
    }
  }
  return out;
}
