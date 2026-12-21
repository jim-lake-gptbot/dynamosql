import { createBtreeWriters, type Writer } from './btree_encoder';
import { MAX_BTREE_TUPLE_BYTES, type BtreePlan } from './index_plan';
import { writeIndexTxId } from './index_tx_id';
import { selectLikePrefix } from './weight_string';

export interface KeyRange {
  readonly low: Buffer;
  readonly high: Buffer;
}

export interface ScanBound {
  readonly values: readonly unknown[];
  readonly inclusive: boolean;
}

export interface BtreeScannerImpl {
  range: (
    lower: ScanBound,
    upper: ScanBound,
    snapshotTxId?: number | bigint
  ) => KeyRange | null;
  like: (leading: readonly unknown[], prefixText: string) => KeyRange;
}

type LikeSelector = (prefixText: string) => readonly [Uint8Array, Uint8Array];

const MAX_ORDINAL = 0xffffffff;

export function createBtreeScanner(plan: BtreePlan): BtreeScannerImpl {
  if (plan.tupleBytes > MAX_BTREE_TUPLE_BYTES) {
    throw new RangeError(
      `BTREE tuple exceeds ${String(MAX_BTREE_TUPLE_BYTES)} bytes`
    );
  }
  const writers = createBtreeWriters(plan);
  const arity = plan.columns.length;
  const maxBytes = plan.maxBytes;
  const workspace = Buffer.allocUnsafe(maxBytes);
  const likeSelectors: readonly (LikeSelector | undefined)[] = plan.columns.map(
    (column) =>
      column.collation === undefined
        ? undefined
        : selectLikePrefix(column.collation)
  );

  function encode(values: readonly unknown[]): number {
    let at = 0;
    for (let i = 0; i < values.length; i++) {
      at = (writers[i] as Writer)(workspace, at, values[i]);
    }
    return at;
  }

  function lowerBound(bound: ScanBound): Buffer | null {
    const n = encode(bound.values);
    if (bound.inclusive) {
      if (n === 0) return Buffer.from([0]);
      return Buffer.from(workspace.subarray(0, n));
    }
    let j = n - 1;
    while (j >= 0 && workspace[j] === 0xff) j--;
    if (j < 0) return null;
    const out = Buffer.from(workspace.subarray(0, j + 1));
    out[j] = (out[j] as number) + 1;
    return out;
  }

  function upperBound(
    bound: ScanBound,
    snapshotTxId: number | bigint | undefined
  ): Buffer | null {
    const n = encode(bound.values);
    if (bound.inclusive) {
      if (snapshotTxId !== undefined && bound.values.length === arity) {
        const end = writeIndexTxId(workspace, n, snapshotTxId, MAX_ORDINAL);
        return Buffer.from(workspace.subarray(0, end));
      }
      workspace.fill(0xff, n, maxBytes);
      return Buffer.from(workspace);
    }
    if (n === 0) return null;
    if (workspace[n - 1] === 0) {
      if (n === 1) return null;
      return Buffer.from(workspace.subarray(0, n - 1));
    }
    workspace[n - 1] = (workspace[n - 1] as number) - 1;
    workspace.fill(0xff, n, maxBytes);
    return Buffer.from(workspace);
  }

  return {
    range(lower, upper, snapshotTxId) {
      const low = lowerBound(lower);
      if (low === null) return null;
      const high = upperBound(upper, snapshotTxId);
      if (high === null) return null;
      return Buffer.compare(low, high) > 0 ? null : { low, high };
    },
    like(leading, prefixText) {
      const select = likeSelectors[leading.length] as LikeSelector;
      const n = encode(leading);
      const prefix = Buffer.from(workspace.subarray(0, n));
      const [lo, hi] = select(prefixText);
      const high = Buffer.alloc(maxBytes, 0xff);
      prefix.copy(high, 0);
      Buffer.from(hi).copy(high, n);
      return { low: Buffer.concat([prefix, lo]), high };
    },
  };
}
