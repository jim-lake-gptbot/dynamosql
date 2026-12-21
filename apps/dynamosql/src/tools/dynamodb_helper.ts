import type {
  AttributeValue,
  ScalarAttributeType,
} from '@aws-sdk/client-dynamodb';

export type ItemRecord = Record<string, AttributeValue>;

export interface NativeObject {
  [key: string]: NativeType | undefined;
}
export type NativeType =
  string | number | boolean | null | NativeObject | Uint8Array | NativeType[];

export class NativeObjectClass {
  toString(): string {
    return JSON.stringify(this);
  }
}
export function mapToObject(obj: ItemRecord): NativeObject {
  const ret = new NativeObjectClass() as unknown as NativeObject;
  for (const [key, value] of Object.entries(obj)) {
    ret[key] = valueToNative(value);
  }
  return ret;
}
export function valueToNative(value: AttributeValue | null): NativeType {
  if (value === null) {
    return null;
  } else if (typeof value === 'object') {
    if (value.NULL) {
      return null;
    } else if (value.N) {
      return parseFloat(value.N);
    } else if (Array.isArray(value.L)) {
      return value.L.map(valueToNative);
    } else if (value.M) {
      return mapToObject(value.M);
    } else {
      return value.S ?? value.B ?? value.BOOL ?? null;
    }
  }
  return null;
}
export function nativeToValue(obj: NativeType): AttributeValue {
  if (obj === null) {
    return { NULL: true };
  } else if (obj instanceof Uint8Array) {
    return { B: obj };
  } else if (Array.isArray(obj)) {
    return { L: obj.map(nativeToValue) };
  } else if (typeof obj === 'object') {
    const M: ItemRecord = {};
    for (const key in obj) {
      if (obj[key] !== undefined) {
        M[key] = nativeToValue(obj[key]);
      }
    }
    return { M };
  } else if (typeof obj === 'number') {
    return { N: String(obj) };
  } else if (typeof obj === 'boolean') {
    return { BOOL: obj };
  } else {
    return { S: String(obj) };
  }
}

interface DynamoDBError {
  name?: string;
  Code?: string;
  message?: string;
  Message?: string;
  Item?: ItemRecord;
}

type ConvertErrorResult = Error | DynamoDBError;

export function convertError(err: DynamoDBError): ConvertErrorResult {
  if (err.name === 'ConditionalCheckFailedException' && err.Item) {
    return new Error('cond_fail');
  }
  if (err.Code === 'ConditionalCheckFailed') {
    return new Error('cond_fail');
  }
  if (
    err.name === 'ResourceNotFoundException' ||
    err.Code === 'ResourceNotFound' ||
    (err.message && String(err.message).includes('resource not found'))
  ) {
    return new Error('resource_not_found');
  }
  if (
    err.name === 'ResourceInUseException' ||
    (err.message && String(err.message).includes('resource in use'))
  ) {
    return new Error('resource_in_use');
  }
  if (err.Code === 'ValidationError' || err.name === 'ValidationError') {
    if (err.Message?.match(/expected: [^\s]* actual: NULL/)) {
      return new Error('ER_BAD_NULL_ERROR');
    }
    if (err.Message?.match(/expected: [^\s]* actual:/)) {
      return new Error('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD');
    }
    return new Error('validation');
  }
  return err;
}

function isDynamoDBError(value: unknown): value is DynamoDBError {
  return value !== null && typeof value === 'object';
}

export function safeConvertError(err: unknown): ConvertErrorResult {
  if (!isDynamoDBError(err)) {
    return err as Error;
  }
  return convertError(err);
}

export function dynamoType(type: string): ScalarAttributeType {
  let ret = type as ScalarAttributeType;
  if (type === 'string') {
    ret = 'S';
  } else if (type === 'VARCHAR') {
    ret = 'S';
  } else if (type === 'INT') {
    ret = 'N';
  } else if (type === 'number') {
    ret = 'N';
  } else if (type === 'buffer') {
    ret = 'B';
  }
  return ret;
}
