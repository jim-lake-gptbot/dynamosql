import { COLLATIONS } from '@/constants/mysql';
import {
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
  TEMPORAL_FAMILIES,
} from '@/constants/mysql_type';
import type { Session } from '@/session';

import { convertNum, convertString } from './sql_conversion';

import type { MysqlTypeInfo } from '../expression/mysql_type';
import type { MysqlType, MysqlValue } from '../types/value_type';

export interface UserVariable {
  value: null | string | Buffer | number | bigint;
  collation: COLLATIONS;
  mysqlType: MysqlType;
}

export function toUserVariable(
  value: MysqlValue | undefined,
  info: MysqlTypeInfo,
  collation: COLLATIONS | null,
  session: Session
): UserVariable {
  if (value === null || value === undefined) {
    return {
      value: null,
      collation: collation ?? COLLATIONS.BINARY,
      mysqlType: 'LONGBLOB',
    };
  }
  if (Buffer.isBuffer(value)) {
    return { value, collation: COLLATIONS.BINARY, mysqlType: 'LONGBLOB' };
  }
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (family && INTEGER_FAMILIES.has(family)) {
    return {
      value: typeof value === 'bigint' ? value : Number(value),
      collation: COLLATIONS.BINARY,
      mysqlType: 'BIGINT',
    };
  }
  if (family === 'double' || family === 'decimal') {
    return {
      value: convertNum(value),
      collation: COLLATIONS.BINARY,
      mysqlType: family === 'double' ? 'DOUBLE' : 'DECIMAL',
    };
  }
  if (family && TEMPORAL_FAMILIES.has(family)) {
    return {
      value: convertString({
        value,
        decimals: info.scale,
        timeZone: session.timeZone,
      }),
      collation: COLLATIONS.LATIN1_SWEDISH_CI,
      mysqlType: 'MEDIUMTEXT',
    };
  }
  return {
    value: String(value),
    collation: collation ?? session.collationConnection,
    mysqlType: 'LONGTEXT',
  };
}
