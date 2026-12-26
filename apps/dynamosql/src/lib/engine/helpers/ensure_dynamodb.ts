import { SQLError } from '@/error';
import type { DynamoDBClient } from '@/lib/handler_types';

export function ensureDynamodb(params: {
  dynamodb: DynamoDBClient | null;
}): asserts params is { dynamodb: DynamoDBClient } {
  if (!params.dynamodb) {
    throw new SQLError('ER_UNKNOWN_ERROR', 'Engine requires DynamoDB');
  }
}
