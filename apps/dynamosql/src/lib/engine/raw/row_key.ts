import type { KeyAttribute } from '@/lib/helpers/convert_dynamo_expression/extract_key';
import type { ItemRecord } from '@/tools/dynamodb';

import type { RowKey } from '..';
import type {
  AttributeValue,
  TableDescription,
} from '@aws-sdk/client-dynamodb';

type EncodedAttribute = { S: string } | { N: string } | { B: string };

export function baseKeyNames(table: TableDescription): string[] {
  return (table.KeySchema ?? []).map((key) => key.AttributeName ?? '');
}

export function keySchema(table: TableDescription): KeyAttribute[] {
  return (table.KeySchema ?? []).flatMap((key) => {
    const type = (table.AttributeDefinitions ?? []).find(
      (def) => def.AttributeName === key.AttributeName
    )?.AttributeType;
    return key.AttributeName && (type === 'S' || type === 'N' || type === 'B')
      ? [{ name: key.AttributeName, type }]
      : [];
  });
}

export function encodeRowKey(
  key_names: string[],
  item: Record<string, AttributeValue | undefined>
): RowKey {
  const encoded = key_names.map((name): EncodedAttribute => {
    const attr: AttributeValue = item[name] ?? { NULL: true };
    if (attr.B !== undefined) {
      return { B: Buffer.from(attr.B).toString('base64') };
    }
    if (attr.N !== undefined) {
      return { N: attr.N };
    }
    return { S: attr.S ?? '' };
  });
  return JSON.stringify(encoded);
}

export function decodeRowKey(row_key: RowKey): AttributeValue[] {
  const encoded = JSON.parse(String(row_key)) as EncodedAttribute[];
  return encoded.map((attr) =>
    'B' in attr ? { B: Buffer.from(attr.B, 'base64') } : attr
  );
}

export function decodeRowKeyRecord(
  key_names: string[],
  row_key: RowKey
): ItemRecord {
  const values = decodeRowKey(row_key);
  const record: ItemRecord = {};
  key_names.forEach((name, i) => {
    const value = values[i];
    if (value === undefined) {
      throw new TypeError('missing value for key ' + name);
    }
    record[name] = value;
  });
  return record;
}
