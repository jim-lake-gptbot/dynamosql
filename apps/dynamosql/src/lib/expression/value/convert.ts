import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
} from '@/lib/helpers/exact_decimal';
import {
  convertDate,
  convertDateTime,
  convertNum,
  convertString,
  convertTime,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import type { MysqlValue } from '@/lib/types/value_type';

import type { MysqlTypeInfo } from '../mysql_type';

export function coerceValue(
  value: MysqlValue,
  from: MysqlTypeInfo,
  to: MysqlTypeInfo,
  timeZone: string
): MysqlValue {
  if (value === null) {
    return null;
  }
  const family = FAMILY_BY_MYSQL_TYPE[to.type];
  if (family && INTEGER_FAMILIES.has(family)) {
    return typeof value === 'bigint' ? value : convertNum(value);
  }
  switch (family) {
    case 'decimal': {
      if (
        to.precision !== undefined &&
        to.scale !== undefined &&
        to.precision > MAX_NARROW_PRECISION
      ) {
        return decimalFromValue(value, to.precision, to.scale, false);
      }
      const num = convertNum(value);
      return num === null || to.scale === undefined
        ? num
        : roundDecimalText(num, to.scale);
    }
    case 'double':
      return convertNum(value);
    case 'char':
    case 'varchar':
    case 'text':
    case 'binary':
      return convertString({
        value,
        decimals:
          FAMILY_BY_MYSQL_TYPE[from.type] === 'decimal'
            ? from.scale
            : undefined,
        timeZone,
      });
    case 'datetime':
      return convertDateTime({ value, decimals: to.scale, timeZone });
    case 'date':
      return convertDate({ value, timeZone });
    case 'time':
      return convertTime({ value, decimals: to.scale, timeZone });
    default:
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
}
