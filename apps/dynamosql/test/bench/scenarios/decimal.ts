import { loopCount, TABLE_SIZES } from '../seed';

import type { RoundCtx } from '../metrics';
import type { Target } from '../target';
import type { CaseDef } from '../types';

const GROUPS = 10;
const NULL_EVERY = 17;
const BATCH = 1000;
const SCAN_ROWS = 200_000;
const CTL = 'bench_ctl';
const DEC = 'bench_dec';
const WIDE = 'bench_dec_w';
const SINK = 'bench_dec_sink';

function decimalText(value: bigint, scale: number): string {
  const sign = value < 0n ? '-' : '';
  const digits = (value < 0n ? -value : value)
    .toString()
    .padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  if (scale === 0) {
    return `${sign}${whole}`;
  }
  return `${sign}${whole}.${digits.slice(digits.length - scale)}`;
}

// Deterministic cents in -10000.00..10000.00, spread across the range.
function cents(id: number): bigint {
  return BigInt(((id * 7919) % 2000001) - 1000000);
}

async function insertRows(
  t: Target,
  table: string,
  n: number,
  rowOf: (id: number) => string
) {
  for (let base = 0; base < n; base += BATCH) {
    const end = Math.min(base + BATCH, n);
    const rows: string[] = [];
    for (let id = base; id < end; id++) {
      rows.push(rowOf(id));
    }
    await t.exec(`INSERT INTO ${table} VALUES ${rows.join(', ')}`);
  }
}

async function seedControl(t: Target, n: number) {
  await t.exec(`DROP TABLE IF EXISTS ${CTL}`);
  await t.exec(
    `CREATE TEMPORARY TABLE ${CTL} (id INT PRIMARY KEY, grp INT NOT NULL, i INT NOT NULL, b BIGINT NOT NULL, d DOUBLE NOT NULL) ${t.tableOptions}`
  );
  await insertRows(t, CTL, n, (id) => {
    const i = ((id * 7919) % 2000001) - 1000000;
    return `(${id}, ${id % GROUPS}, ${i}, ${id * 1000003}, ${i / 100})`;
  });
}

async function seedSmall(t: Target, n: number) {
  await t.exec(`DROP TABLE IF EXISTS ${DEC}`);
  await t.exec(`DROP TABLE IF EXISTS ${SINK}`);
  await t.exec(
    `CREATE TEMPORARY TABLE ${DEC} (id INT PRIMARY KEY, grp INT NOT NULL, q4 DECIMAL(4,0) NOT NULL, c10 DECIMAL(10,2), c15 DECIMAL(15,2), KEY idx_c10 (c10)) ${t.tableOptions}`
  );
  await t.exec(
    `CREATE TEMPORARY TABLE ${SINK} (id INT PRIMARY KEY, c10 DECIMAL(10,2), c15 DECIMAL(15,2)) ${t.tableOptions}`
  );
  await insertRows(t, DEC, n, (id) => {
    const isNull = id % NULL_EVERY === 0;
    const q4 = ((id * 37) % 199) - 99;
    const c10 = isNull ? 'NULL' : decimalText(cents(id), 2);
    const c15 = isNull ? 'NULL' : decimalText(cents(id) * 1000003n, 2);
    return `(${id}, ${id % GROUPS}, ${q4}, ${c10}, ${c15})`;
  });
}

async function seedWide(t: Target, n: number) {
  await t.exec(`DROP TABLE IF EXISTS ${WIDE}`);
  await t.exec(
    `CREATE TEMPORARY TABLE ${WIDE} (id INT PRIMARY KEY, grp INT NOT NULL, c16 DECIMAL(16,2), c30 DECIMAL(30,10)) ${t.tableOptions}`
  );
  await insertRows(t, WIDE, n, (id) => {
    const isNull = id % NULL_EVERY === 0;
    const c16 = isNull ? 'NULL' : decimalText(cents(id) * 1000003n, 2);
    const c30 = isNull
      ? 'NULL'
      : decimalText(
          cents(id) * 100000000n + BigInt((id * 104729) % 100000000),
          10
        );
    return `(${id}, ${id % GROUPS}, ${c16}, ${c30})`;
  });
}

async function scan(ctx: RoundCtx, n: number, sql: string) {
  const passes = Math.max(1, Math.round(SCAN_ROWS / n));
  for (let pass = 0; pass < passes; pass++) {
    await ctx.stream(sql);
  }
  ctx.rowsRead += passes * n;
}

export const cases: CaseDef[] = [
  {
    name: 'control_int_arith',
    sizes: TABLE_SIZES,
    setup: seedControl,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id, i + 7, i * 3 - 5, (i + grp) * 2 FROM ${CTL}`
      );
    },
  },
  {
    name: 'control_bigint_arith',
    sizes: TABLE_SIZES,
    setup: seedControl,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id, b + 7, b * 3 - 5, (b + grp) * 2 FROM ${CTL}`
      );
    },
  },
  {
    name: 'control_double_arith',
    sizes: TABLE_SIZES,
    setup: seedControl,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id, d + 0.5, d * 3 - 5, (d + grp) * 2 FROM ${CTL}`
      );
    },
  },
  {
    name: 'small_projection',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c10 FROM ${DEC}`);
    },
  },
  {
    name: 'small_predicate',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id, c10 FROM ${DEC} WHERE c10 >= -100.00 AND c10 < 100.00`
      );
    },
  },
  {
    name: 'small_indexed_lookup',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      const count = loopCount(n, 300);
      let lookups = 0;
      for (let i = 0; i < count; i++) {
        const id = (i * 7919) % n;
        if (id % NULL_EVERY === 0) {
          continue;
        }
        const value = decimalText(cents(id), 2);
        await ctx.stream(`SELECT id, c10 FROM ${DEC} WHERE c10 = ${value}`);
        lookups++;
      }
      ctx.rowsRead += lookups;
    },
  },
  {
    name: 'small_addition',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c10 + c10, c10 + 1.25 FROM ${DEC}`);
    },
  },
  {
    name: 'small_multiply_qty',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c10 * q4 FROM ${DEC}`);
    },
  },
  {
    name: 'small_sum_avg',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT grp, SUM(c10), AVG(c10) FROM ${DEC} GROUP BY grp`
      );
    },
  },
  {
    name: 'small_cutoff15',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c15, c15 + 1.25 FROM ${DEC}`);
    },
  },
  {
    name: 'small_insert',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    reset: async (t) => {
      await t.exec(`DELETE FROM ${SINK}`);
    },
    round: async (ctx, n) => {
      await ctx.exec(
        `INSERT INTO ${SINK} SELECT id, c10, c15 FROM ${DEC}`,
        'insert'
      );
      ctx.rowsRead += n;
    },
  },
  {
    name: 'small_update',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    reset: async (t) => {
      await t.exec(`UPDATE ${DEC} SET c10 = c10 - 1.00 WHERE grp = 7`);
    },
    round: async (ctx, n) => {
      await ctx.exec(
        `UPDATE ${DEC} SET c10 = c10 + 1.00 WHERE grp = 7`,
        'update'
      );
      ctx.rowsRead += n;
    },
  },
  {
    name: 'widen_product',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c10 * c10 FROM ${DEC}`);
    },
  },
  {
    name: 'widen_nested',
    sizes: TABLE_SIZES,
    setup: seedSmall,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id, (c10 * q4) + (c10 * q4 * 0.0825) - (c10 * 0.10) FROM ${DEC}`
      );
    },
  },
  {
    name: 'wide_projection',
    sizes: TABLE_SIZES,
    setup: seedWide,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c16, c30 FROM ${WIDE}`);
    },
  },
  {
    name: 'wide_comparison',
    sizes: TABLE_SIZES,
    setup: seedWide,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT id FROM ${WIDE} WHERE c30 >= -5000.5 AND c16 <> c30`
      );
    },
  },
  {
    name: 'wide_arithmetic',
    sizes: TABLE_SIZES,
    setup: seedWide,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c16 + c16, c30 * 2, c16 * c30 FROM ${WIDE}`);
    },
  },
  {
    name: 'wide_grouped_sum',
    sizes: TABLE_SIZES,
    setup: seedWide,
    round: async (ctx, n) => {
      await scan(
        ctx,
        n,
        `SELECT grp, SUM(c16), SUM(c30) FROM ${WIDE} GROUP BY grp`
      );
    },
  },
  {
    name: 'wide_sort',
    sizes: TABLE_SIZES,
    setup: seedWide,
    round: async (ctx, n) => {
      await scan(ctx, n, `SELECT id, c30 FROM ${WIDE} ORDER BY c30 DESC, id`);
    },
  },
];
