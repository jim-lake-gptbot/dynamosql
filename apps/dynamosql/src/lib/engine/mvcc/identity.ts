import { zstdDecompressSync } from 'node:zlib';

import type { ItemRecord } from '@/tools/dynamodb_helper';

import { tableEncoders } from './storage';
import { keyText } from './write';

import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { SchemaCatalog } from '@dynamodb/mvcc-types';

export const BTREE_SUFFIX_BYTES = 12;

export interface Change {
  txId: number;
  kind: 'row' | 'create_table' | 'retire_table';
  deleted: boolean;
  dynamodbTable: string;
  pk: ItemRecord;
  values: ItemRecord | undefined;
}

export interface Target {
  table: string;
  family: 'partition' | 'sequence' | 'prefix';
  partName: string;
  columns: string[];
  targets: string[];
  unique: boolean;
}

export type Scope =
  | { kind: 'partition'; attr: AttributeValue }
  | { kind: 'prefix'; bytes: Uint8Array };

export interface Identity {
  id: string;
  scope: Scope;
  texts: string[] | undefined;
}

export function identityTargets(catalog: SchemaCatalog): Map<string, Target> {
  const targets = new Map<string, Target>();
  for (const def of catalog.databases.flatMap((db) => db.tables)) {
    const encoders = tableEncoders.get(def);
    if (encoders === undefined) {
      throw new Error(`mvcc table ${def.name} has no loaded encoders`);
    }
    const declared = encoders.primary.columns.map((col) => col.dynamodb_name);
    const keyName = encoders.primary.key.name;
    const targetNames =
      declared.length === 0 ? ['DB_ROW_ID'] : [...declared, keyName];
    targets.set(def.dynamodb_table, {
      table: `_${def.dynamodb_table}`,
      family: 'partition',
      partName: keyName,
      columns: [],
      targets: [],
      unique: true,
    });
    for (const encoder of encoders.secondary) {
      const base = {
        table: `_${encoder.index.dynamodb_table}`,
        columns: encoder.columns.map((col) => col.dynamodb_name),
        targets: targetNames,
        unique: encoder.index.unique,
      };
      targets.set(
        encoder.index.dynamodb_table,
        encoder.indexType === 'BTREE'
          ? { ...base, family: 'prefix', partName: 'INDEX_TX_ID' }
          : {
              ...base,
              family: encoder.unique ? 'partition' : 'sequence',
              partName: encoder.key.name,
            }
      );
    }
  }
  return targets;
}

export function changeIdentity(
  target: Target,
  pk: ItemRecord,
  values: ItemRecord | undefined
): Identity | undefined {
  const scope = scopeOf(target, pk);
  if (scope === undefined) {
    return undefined;
  }
  const nullable = target.columns.some((name) => values?.[name]?.NULL === true);
  const unique = target.unique && !nullable;
  const texts = unique ? undefined : textsOf(target.targets, values);
  if (!unique && texts === undefined) {
    return undefined;
  }
  return {
    id: JSON.stringify([target.table, scopeText(scope), texts ?? null]),
    scope,
    texts,
  };
}

export function dedupeChanges(
  targets: Map<string, Target>,
  changes: Change[]
): Change[] {
  const seen = new Set<string>();
  const kept: Change[] = [];
  for (const change of [...changes].reverse()) {
    const target =
      change.kind === 'row' ? targets.get(change.dynamodbTable) : undefined;
    if (target === undefined) {
      kept.push(change);
      continue;
    }
    const id = physicalId(
      change.dynamodbTable,
      keyOf(target, {
        ...change.pk,
        TX_ID: { N: String(change.txId) },
        INDEX_PARTITION: { S: 'ALL' },
      })
    );
    if (!seen.has(id)) {
      seen.add(id);
      kept.push(change);
    }
  }
  return kept.reverse();
}

export function physicalId(table: string, key: ItemRecord): string {
  return JSON.stringify([
    table,
    Object.entries(key).map(([name, attr]) => [name, identityText(attr)]),
  ]);
}

export function scopeOf(target: Target, record: ItemRecord): Scope | undefined {
  const attr = record[target.partName];
  if (attr === undefined) {
    return undefined;
  }
  if (target.family !== 'prefix') {
    return { kind: 'partition', attr };
  }
  if (attr.B === undefined || attr.B.length < BTREE_SUFFIX_BYTES) {
    return undefined;
  }
  return {
    kind: 'prefix',
    bytes: attr.B.subarray(0, attr.B.length - BTREE_SUFFIX_BYTES),
  };
}

export function scopeText(scope: Scope): string {
  return scope.kind === 'partition'
    ? identityText(scope.attr)
    : keyText({ B: scope.bytes });
}

export function textsOf(
  names: string[],
  record: ItemRecord | undefined
): string[] | undefined {
  if (record === undefined) {
    return undefined;
  }
  const texts: string[] = [];
  for (const name of names) {
    const attr = record[name];
    if (attr === undefined) {
      return undefined;
    }
    texts.push(identityText(attr));
  }
  return texts;
}

export function keyOf(target: Target, record: ItemRecord): ItemRecord {
  const names =
    target.family === 'prefix'
      ? ['INDEX_PARTITION', 'INDEX_TX_ID']
      : target.family === 'sequence'
        ? [target.partName, 'INDEX_TX_ID']
        : [target.partName, 'TX_ID'];
  const key: ItemRecord = {};
  for (const name of names) {
    const attr = record[name];
    if (attr === undefined) {
      throw new Error(`mvcc ${target.table} record is missing ${name}`);
    }
    key[name] = attr;
  }
  return key;
}

export function decodePayload(
  txId: number,
  bytes: Uint8Array
): { overflow: boolean; changes: Change[] } {
  const parsed: {
    overflow?: boolean;
    changes?: {
      kind: string;
      dynamodb_table: string;
      pk?: Record<string, unknown>;
      values?: Record<string, unknown>;
    }[];
  } = JSON.parse(
    zstdDecompressSync(bytes).toString('utf8'),
    (_key: string, value: unknown, context?: { source?: string }) => {
      return typeof value === 'number' && context?.source !== undefined
        ? { N: context.source }
        : value;
    }
  );
  const changes: Change[] = [];
  for (const raw of parsed.changes ?? []) {
    changes.push({
      txId,
      kind:
        raw.kind === 'create_table' || raw.kind === 'retire_table'
          ? raw.kind
          : 'row',
      deleted: raw.kind === 'delete',
      dynamodbTable: raw.dynamodb_table,
      pk: decodeRecord(raw.pk ?? {}),
      values: raw.values === undefined ? undefined : decodeRecord(raw.values),
    });
  }
  return { overflow: parsed.overflow === true, changes };
}

function identityText(attr: AttributeValue): string {
  const match =
    attr.N === undefined
      ? null
      : /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(attr.N);
  if (match === null) {
    return keyText(attr);
  }
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match;
  let digits = `${whole}${fraction}`.replace(/^0+/, '');
  let scale = Number(exponent) - fraction.length;
  if (digits === '') {
    return 'N0';
  }
  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    scale += 1;
  }
  return `N${sign === '-' ? '-' : ''}${digits}e${scale}`;
}

function decodeRecord(record: Record<string, unknown>): ItemRecord {
  const item: ItemRecord = {};
  for (const [name, value] of Object.entries(record)) {
    if (value === null) {
      item[name] = { NULL: true };
    } else if (typeof value === 'string') {
      item[name] = { S: value };
    } else if (typeof value === 'boolean') {
      item[name] = { BOOL: value };
    } else if (typeof value === 'object' && 'N' in value) {
      item[name] = { N: String(value.N) };
    } else if (typeof value === 'object' && 'base64' in value) {
      item[name] = { B: Buffer.from(String(value.base64), 'base64') };
    } else {
      throw new Error('mvcc payload has an unsupported attribute value');
    }
  }
  return item;
}
