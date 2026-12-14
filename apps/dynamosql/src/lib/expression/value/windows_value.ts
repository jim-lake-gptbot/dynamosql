import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { assertArgCount } from '@/lib/helpers/arg_count';
import type { MysqlValue } from '@/lib/types/value_type';

import { resolveFrame } from './frame';
import { getValue, getValueAsync } from './get_value';

import type { EvaluationState } from '../evaluate';
import type { CompileState, WindowFunction } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

type RowReader = (state: EvaluationState, row: SourceRow) => MysqlValue;

function literalInteger(node: unknown, name: string, minimum: number): number {
  const literal = node as { type?: string; value?: unknown };
  const text = String(literal.value);
  if (literal.type !== 'number' || !/^\d+$/.test(text)) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: [name] });
  }
  const value = Number(text);
  if (value < minimum) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: [name] });
  }
  return value;
}

function valueReader(node: unknown, state: CompileState): RowReader {
  const value = getValue(node, state);
  return value.kind === 'static' ? () => value.value : value.func;
}

function defaultReader(node: unknown, state: CompileState): RowReader {
  if (node === undefined) {
    return () => null;
  }
  const result = getValueAsync(node, state);
  if (result.kind === 'async') {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  return result.kind === 'static' ? () => result.value : result.func;
}

function lagLead(name: 'lag' | 'lead'): WindowFunction {
  return (expr, state) => {
    const call = expr as FunctionExpr;
    assertArgCount(call, 1, 3);
    const [valueNode] = call.args.value;
    const offsetNode = call.args.value.at(1);
    const defaultNode = call.args.value.at(2);
    const offset =
      offsetNode === undefined ? 1 : literalInteger(offsetNode, name, 0);
    const readValue = valueReader(valueNode, state);
    const readDefault = defaultReader(defaultNode, state);
    const shift = name === 'lag' ? -offset : offset;
    return {
      frame: { start: shift, end: shift },
      create: () => {
        let target: { value: MysqlValue } | undefined;
        return {
          add(runState, row) {
            target = { value: readValue(runState, row) };
          },
          remove() {
            target = undefined;
          },
          result(runState, row) {
            return target === undefined
              ? readDefault(runState, row)
              : target.value;
          },
        };
      },
    };
  };
}

function firstOrNth(name: 'first_value' | 'nth_value'): WindowFunction {
  return (expr, state) => {
    const call = expr as FunctionExpr;
    assertArgCount(call, name === 'nth_value' ? 2 : 1);
    const frame = resolveFrame(call);
    if (!frame) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const [valueNode] = call.args.value;
    const positionNode = call.args.value.at(1);
    const position =
      positionNode === undefined ? 1 : literalInteger(positionNode, name, 1);
    const readValue = valueReader(valueNode, state);
    const sliding = frame.start !== 'unbounded';
    return {
      frame,
      create: () => {
        const values: MysqlValue[] = [];
        let head = 0;
        return {
          add(runState, row) {
            const value = readValue(runState, row);
            if (sliding || values.length < position) {
              values.push(value);
            }
          },
          remove() {
            head++;
            if (head * 2 > values.length) {
              values.splice(0, head);
              head = 0;
            }
          },
          result() {
            return values[head + position - 1] ?? null;
          },
        };
      },
    };
  };
}

function lastValue(): WindowFunction {
  return (expr, state) => {
    const call = expr as FunctionExpr;
    assertArgCount(call, 1);
    const frame = resolveFrame(call);
    if (!frame) {
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
    }
    const readValue = valueReader(call.args.value[0], state);
    return {
      frame,
      create: () => {
        let latest: MysqlValue = null;
        let live = 0;
        return {
          add(runState, row) {
            latest = readValue(runState, row);
            live++;
          },
          remove() {
            live--;
          },
          result() {
            return live === 0 ? null : latest;
          },
        };
      },
    };
  };
}

export const WindowValueFunctions: Record<string, WindowFunction> = {
  lag: lagLead('lag'),
  lead: lagLead('lead'),
  first_value: firstOrNth('first_value'),
  nth_value: firstOrNth('nth_value'),
  last_value: lastValue(),
};
