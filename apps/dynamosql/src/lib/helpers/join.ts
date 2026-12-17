import { SQLError } from '@/error';
import type { Session } from '@/session';
import { drainBoth } from '@/tools/drain_both';

import { compileAsync } from '../expression/value';

import { getSourceName, isOuterGroupLeader } from './ast_helper';
import { bindRefs, bindingsFor } from './lateral';
import { convertTruthValue } from './sql_conversion';

import type { Row, SourceMap, TableInfoMap } from '../engine';
import type { EvaluationState, GetValueResult } from '../expression';
import type { DynamoDBClient, SourceRow } from '../handler_types';
import type { InternalQueryParams, IterQueryResults } from '../select_handler';
import type { Transaction } from '../transaction_manager';
import type { LateralSource } from './lateral';
import type {
  From,
  Binary,
  Function,
  ColumnRef,
  Unary,
  FulltextSearch,
} from 'node-sql-parser/build/mysql';

export interface FormJoinParams {
  transaction: Transaction | null;
  sourceMap: SourceMap;
  from: From[];
  where: Binary | Function | Unary | FulltextSearch | ColumnRef | null;
  state: EvaluationState;
  laterals: Map<From, LateralSource>;
  tableInfoMap: TableInfoMap;
  runQuery: (params: InternalQueryParams) => Promise<IterQueryResults>;
  session: Session;
  signal: AbortSignal;
  dynamodb: DynamoDBClient;
}
export async function* formJoin(
  params: FormJoinParams
): AsyncIterableIterator<SourceRow[]> {
  const { sourceMap, from, where, state } = params;
  const [first, ...rest] = from;
  if (!first) {
    return;
  }
  let upstream = _firstRowIter(first, sourceMap);
  const lefts: From[] = [first];
  let previous = first;
  for (let index = 0; index < rest.length; index++) {
    const next = rest[index];
    if (next === undefined) {
      continue;
    }
    if (isOuterGroupLeader(next)) {
      const { members, join, on } = next.outerGroup;
      const child = formJoin({ ...params, from: members, where: null });
      upstream = _groupJoin(
        upstream,
        [...lefts],
        members,
        child,
        join,
        on,
        state
      );
      lefts.push(...members);
      previous = members.at(-1) ?? previous;
      index += members.length - 1;
      continue;
    }
    const lateral = params.laterals.get(next);
    upstream = lateral
      ? _lateralJoin(upstream, next, lateral, params)
      : _join(upstream, [...lefts], previous, next, sourceMap, state);
    lefts.push(next);
    previous = next;
  }

  const filter = where ? compileAsync(where, state) : null;
  for await (const batch of upstream) {
    const kept: SourceRow[] = [];
    for (const row of batch) {
      if (
        !filter ||
        convertTruthValue(
          filter.kind === 'static'
            ? filter.value
            : filter.kind === 'row'
              ? filter.func(state, row)
              : await filter.func(state, row)
        ) === 1
      ) {
        kept.push(row);
      }
    }
    if (kept.length > 0) {
      yield kept;
    }
  }
}
async function* _firstRowIter(
  from: From,
  sourceMap: Map<From, AsyncIterable<Row[]>>
): AsyncIterable<SourceRow[]> {
  const iter = sourceMap.get(from);
  if (!iter) {
    throw new Error('bad from');
  }
  for await (const batch of iter) {
    const rows = batch.map((row) => {
      const source = new Map();
      source.set(from, row);
      return { source, result: null, group: null };
    });
    if (rows.length > 0) {
      yield rows;
    }
  }
}
async function* _lateralJoin(
  upstream: AsyncIterable<SourceRow[]>,
  from: From,
  lateral: LateralSource,
  params: FormJoinParams
): AsyncIterable<SourceRow[]> {
  const { state, runQuery, session, signal, dynamodb, transaction } = params;
  const isLeft = 'join' in from && from.join?.includes('LEFT');
  const on = 'on' in from ? from.on : undefined;
  const onFilter = on ? compileAsync(on, state) : null;
  for await (const batch of upstream) {
    signal.throwIfAborted();
    const outputs: SourceRow[] = [];
    for (const parent of batch) {
      const bindings = bindingsFor(lateral.refs, (ref) => {
        const outer = parent.source.get(ref.from);
        return outer?.[ref.spec.name_lc] ?? null;
      });
      const { resultIter } = await runQuery({
        ast: bindRefs(lateral.ast, bindings) as InternalQueryParams['ast'],
        session,
        signal,
        dynamodb,
        transaction,
      });
      let matched = false;
      for await (const childBatch of resultIter) {
        for (const child of childBatch) {
          const cells: Row = {};
          lateral.columns.forEach((name, index) => {
            cells[name] = child.result[index] ?? null;
          });
          const source = new Map(parent.source);
          source.set(from, cells);
          const row = { source, result: null, group: null };
          const keep =
            !onFilter ||
            convertTruthValue(
              onFilter.kind === 'static'
                ? onFilter.value
                : onFilter.kind === 'row'
                  ? onFilter.func(state, row)
                  : await onFilter.func(state, row)
            ) === 1;
          if (keep) {
            matched = true;
            outputs.push(row);
          }
        }
      }
      if (!matched && isLeft) {
        const source = new Map(parent.source);
        source.set(from, null);
        outputs.push({ source, result: null, group: null });
      }
    }
    if (outputs.length > 0) {
      yield outputs;
    }
  }
}
function _groupJoin(
  upstream: AsyncIterable<SourceRow[]>,
  lefts: From[],
  members: From[],
  child: AsyncIterable<SourceRow[]>,
  join: string,
  on: Binary | undefined,
  state: EvaluationState
): AsyncIterable<SourceRow[]> {
  const isLeft = join.includes('LEFT');
  const isRight = join.includes('RIGHT');
  const compiled = on ? compileAsync(on, state) : null;
  if (compiled?.kind === 'async') {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const matchedFragments = isRight ? new Set<SourceRow>() : null;
  const parentFlags = new Map<SourceRow, boolean>();
  let parentRows: SourceRow[] = [];
  const fragmentRows: SourceRow[] = [];

  function matches(parent: SourceRow, fragment: SourceRow): boolean {
    if (!compiled) {
      return true;
    }
    const source = new Map([...parent.source, ...fragment.source]);
    const row = { source, result: null, group: null };
    const value =
      compiled.kind === 'static'
        ? compiled.value
        : compiled.kind === 'row'
          ? compiled.func(state, row)
          : null;
    return convertTruthValue(value) === 1;
  }

  return drainBoth(
    upstream,
    child,
    (parentBatch, childBatch, parentDone, childDone) => {
      const outputs: SourceRow[] = [];
      const pairs: [SourceRow, SourceRow][] = [];
      if (parentBatch) {
        for (const parent of parentBatch) {
          parentRows.push(parent);
          for (const fragment of fragmentRows) {
            pairs.push([parent, fragment]);
          }
        }
      }
      if (childBatch) {
        for (const fragment of childBatch) {
          fragmentRows.push(fragment);
          for (const parent of parentRows) {
            pairs.push([parent, fragment]);
          }
        }
      }
      for (const [parent, fragment] of pairs) {
        if (matches(parent, fragment)) {
          parentFlags.set(parent, true);
          matchedFragments?.add(fragment);
          const source = new Map([...parent.source, ...fragment.source]);
          outputs.push({ source, result: null, group: null });
        }
      }
      if (childDone && isLeft && parentRows.length > 0) {
        for (const parent of parentRows) {
          if (!parentFlags.has(parent)) {
            const source = new Map(parent.source);
            for (const member of members) {
              source.set(member, null);
            }
            outputs.push({ source, result: null, group: null });
          }
        }
        parentRows = [];
      }
      if (parentDone && childDone && matchedFragments) {
        for (const fragment of fragmentRows) {
          if (!matchedFragments.has(fragment)) {
            const source = new Map<From, Row | null>();
            for (const left of lefts) {
              source.set(left, null);
            }
            for (const [member, row] of fragment.source) {
              source.set(member, row);
            }
            outputs.push({ source, result: null, group: null });
          }
        }
      }
      return outputs.length > 0 ? outputs : undefined;
    }
  );
}
function _join(
  upstream: AsyncIterable<SourceRow[]>,
  lefts: From[],
  previous: From,
  from: From,
  sourceMap: Map<From, AsyncIterable<Row[]>>,
  state: EvaluationState
): AsyncIterable<SourceRow[]> {
  const isLeft = 'join' in from && from.join?.includes('LEFT');
  const isRight = 'join' in from && from.join?.includes('RIGHT');
  const using_cols =
    'using' in from ? from.using?.map((item) => item.value) : undefined;
  let on = 'on' in from ? from.on : undefined;
  const columnRefMap = state.columnRefMap;
  const matchedChildren = isRight ? new Set<Row>() : null;
  const childIter =
    sourceMap.get(from) ??
    (async function* () {
      yield [];
    })();

  let onFilter: Exclude<GetValueResult, { kind: 'async' }> | null = null;
  let parentRows: SourceRow[] = [];
  let childRows: Row[] = [];

  return drainBoth(
    upstream,
    childIter,
    (parentBatch, childBatch, parentDone, childDone) => {
      const outputs: SourceRow[] = [];

      const first_parent = parentBatch?.[0];
      if (using_cols && !on && first_parent && columnRefMap) {
        const conditions = using_cols.map((column): Binary => {
          const owner =
            lefts.find((left) => {
              const left_row = first_parent.source.get(left);
              return (
                Boolean(left_row) &&
                (Object.hasOwn(left_row as object, column) ||
                  Object.hasOwn(left_row as object, column.toLowerCase()))
              );
            }) ?? previous;
          const left_ref = {
            type: 'column_ref' as const,
            table: getSourceName(owner),
            column,
          };
          const right_ref = {
            type: 'column_ref' as const,
            table: getSourceName(from),
            column,
          };
          columnRefMap.set(left_ref, { from: owner });
          columnRefMap.set(right_ref, { from });
          return {
            type: 'binary_expr',
            operator: '=',
            left: left_ref,
            right: right_ref,
          } satisfies Binary;
        });
        on = conditions.reduce(
          (acc, condition) =>
            ({
              type: 'binary_expr',
              operator: 'AND',
              left: acc,
              right: condition,
            }) satisfies Binary
        );
      }

      if (on && !onFilter) {
        const compiled = compileAsync(on, state);
        if (compiled.kind === 'async') {
          throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
        }
        onFilter = compiled;
      }
      function _handleParentChild(parent: SourceRow, child: Row) {
        if (onFilter) {
          const source = new Map(parent.source);
          source.set(from, child);
          const row = { source, result: null, group: null };
          const matched =
            onFilter.kind === 'static'
              ? onFilter.value
              : onFilter.func(state, row);
          if (convertTruthValue(matched) === 1) {
            // send vigin constructed row
            outputs.push(row);
            // set sent flag to supress left finalization
            parent.source.set(from, child);
            matchedChildren?.add(child);
          }
        } else {
          matchedChildren?.add(child);
          if (parent.source.has(from)) {
            // amplifing parent, need to dup to mutate
            const source = new Map(parent.source);
            source.set(from, child);
            outputs.push({ source, result: null, group: null });
          } else {
            // not sent yet, so mutate, send and set sent flag
            parent.source.set(from, child);
            outputs.push(parent);
          }
        }
      }

      if (parentBatch && childRows.length === 0) {
        // we handle the starting condition on incoming children
        if (parentRows.length === 0) {
          parentRows = parentBatch;
        } else {
          if (parentBatch.length > 10_000) {
            parentRows = parentRows.concat(parentBatch);
          } else {
            parentRows.push(...parentBatch);
          }
        }
      } else if (parentBatch) {
        // check existing children against incoming batch
        for (const parent of parentBatch) {
          parentRows.push(parent);
          for (const child of childRows) {
            _handleParentChild(parent, child);
          }
        }
      }

      if (childBatch && parentRows.length === 0) {
        // other starting condition, will handle on incoming parents
        if (childBatch.length > 10_000) {
          childRows = childRows.concat(childBatch);
        } else {
          childRows.push(...childBatch);
        }
      } else if (childBatch) {
        // iterate over all previous parents (including this callback)
        for (const child of childBatch) {
          childRows.push(child);
          for (const parent of parentRows) {
            _handleParentChild(parent, child);
          }
        }
      }

      if (childDone && isLeft && parentRows.length > 0) {
        for (const parent of parentRows) {
          if (!parent.source.has(from)) {
            // never flaged so mutate and send
            parent.source.set(from, null);
            outputs.push(parent);
          }
        }
        // all sent so dont keep track
        parentRows = [];
      }
      if (parentDone && childDone && matchedChildren) {
        for (const child of childRows) {
          if (!matchedChildren.has(child)) {
            const source = new Map<From, Row | null>();
            for (const left of lefts) {
              source.set(left, null);
            }
            source.set(from, child);
            outputs.push({ source, result: null, group: null });
          }
        }
      }
      return outputs.length > 0 ? outputs : undefined;
    }
  );
}
