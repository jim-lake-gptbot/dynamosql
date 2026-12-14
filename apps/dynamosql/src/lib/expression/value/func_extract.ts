import {
  convertDateTimeOrDate,
  convertTime,
} from '@/lib/helpers/sql_conversion';
import type { SQLDateTime } from '@/lib/types/sql_datetime';
import type { MysqlValue } from '@/lib/types/value_type';

import { weekOf, wallDay } from './func_date_calc';
import { getValue } from './get_value';

import type { GetValueResult } from '../evaluate';
import type { CompileState } from './types';
import type { ExtractFunc } from 'node-sql-parser/build/mysql';

type Part = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'micro';

const PART_WIDTH: Record<Part, number> = {
  year: 4,
  month: 2,
  day: 2,
  hour: 2,
  minute: 2,
  second: 2,
  micro: 6,
};

const UNIT_PARTS: Record<string, Part[]> = {
  microsecond: ['micro'],
  second: ['second'],
  minute: ['minute'],
  hour: ['hour'],
  day: ['day'],
  month: ['month'],
  year: ['year'],
  second_microsecond: ['second', 'micro'],
  minute_microsecond: ['minute', 'second', 'micro'],
  minute_second: ['minute', 'second'],
  hour_microsecond: ['hour', 'minute', 'second', 'micro'],
  hour_second: ['hour', 'minute', 'second'],
  hour_minute: ['hour', 'minute'],
  day_microsecond: ['day', 'hour', 'minute', 'second', 'micro'],
  day_second: ['day', 'hour', 'minute', 'second'],
  day_minute: ['day', 'hour', 'minute'],
  day_hour: ['day', 'hour'],
  year_month: ['year', 'month'],
};

const TIME_UNITS = new Set([
  'microsecond',
  'second',
  'minute',
  'hour',
  'second_microsecond',
  'minute_microsecond',
  'minute_second',
  'hour_microsecond',
  'hour_second',
  'hour_minute',
]);

export function extractHandler(
  expr: ExtractFunc,
  state: CompileState
): GetValueResult {
  const unit = expr.args.field.toLowerCase();
  const { timeZone } = state.session;
  const source = expr.args.source;
  const isTimeUnit = TIME_UNITS.has(unit);
  const parts = UNIT_PARTS[unit] ?? [];
  function compute(value: MysqlValue): MysqlValue {
    if (isTimeUnit) {
      const time = convertTime({ value });
      if (time === null) {
        return null;
      }
      const abs = Math.abs(time.getTime());
      const whole = Math.floor(abs);
      const fields = {
        year: 0,
        month: 0,
        day: 0,
        hour: Math.floor(whole / 3600),
        minute: Math.floor((whole % 3600) / 60),
        second: whole % 60,
        micro: Math.round((abs - whole) * 1000000),
      };
      const sign = time.getTime() < 0 ? -1 : 1;
      return sign * composeUnit(parts, fields);
    }
    const date = convertDateTimeOrDate({ value, timeZone });
    if (date === null) {
      return null;
    }
    if (unit === 'week') {
      return weekOf(wallDay(date as SQLDateTime, timeZone), 0).week;
    }
    const wall = (date as SQLDateTime).toDate(timeZone);
    const fields = {
      year: wall.getUTCFullYear(),
      month: wall.getUTCMonth() + 1,
      day: wall.getUTCDate(),
      hour: wall.getUTCHours(),
      minute: wall.getUTCMinutes(),
      second: wall.getUTCSeconds(),
      micro: Math.round((date as SQLDateTime).getFraction() * 1000000),
    };
    if (unit === 'quarter') {
      return Math.ceil(fields.month / 3);
    }
    return composeUnit(parts, fields);
  }
  function composeUnit(
    unitParts: Part[],
    fields: Record<Part, number>
  ): number {
    let value = 0;
    unitParts.forEach((part, index) => {
      const width = index === 0 ? 0 : PART_WIDTH[part];
      value = value * 10 ** width + fields[part];
    });
    return value;
  }
  const result = getValue(source, state);
  if (result.kind === 'static') {
    return { kind: 'static', value: compute(result.value) };
  }
  const { func } = result;
  return { kind: 'row', func: (runState, row) => compute(func(runState, row)) };
}
