import { assert } from 'chai';
import {
  addSessionTest,
  type Session,
  type SessionContext,
} from '../helpers/multi_session';

interface ModelRow {
  u: number;
  g: number;
  v: string;
}

interface Slot {
  session: Session;
  inTx: boolean;
  committed: Record<number, ModelRow>;
  working: Record<number, ModelRow>;
}

const SEED_AB = `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1'), (2, 2, 2, 'a2'), (101, 101, 1, 'b1'), (102, 102, 3, 'b2')`;

async function createMain(ctx: SessionContext, seed?: string) {
  const s = await ctx.open('setup');
  await s.run(
    `CREATE TABLE t (id INT PRIMARY KEY, u INT, g INT, v VARCHAR(20), UNIQUE KEY uk (u), KEY gk (g)) ENGINE=${ctx.engine}`
  );
  if (seed !== undefined) {
    await s.run(seed);
  }
}

async function begin(...sessions: Session[]) {
  for (const s of sessions) {
    await s.run('START TRANSACTION');
  }
}

async function commit(...sessions: Session[]) {
  for (const s of sessions) {
    await s.run('COMMIT');
  }
}

function bulkValues(from: number, to: number) {
  const rows: string[] = [];
  for (let id = from; id <= to; id++) {
    rows.push(`(${id}, ${id}, ${(id % 3) + 1}, 'x${id}')`);
  }
  return rows.join(', ');
}

async function readThrough(
  ctx: SessionContext,
  s: Session,
  label: string,
  probes: number[]
) {
  ctx.log(`${label} all`, await s.run('SELECT id, u, g, v FROM t ORDER BY id'));
  ctx.log(`${label} by u`, await s.run('SELECT id, u FROM t ORDER BY u'));
  ctx.log(
    `${label} by u desc`,
    await s.run('SELECT id, u FROM t ORDER BY u DESC')
  );
  ctx.log(`${label} by g`, await s.run('SELECT id, g FROM t ORDER BY g, id'));
  for (const g of [1, 2, 3]) {
    ctx.log(
      `${label} g=${g}`,
      await s.run(`SELECT id FROM t WHERE g = ${g} ORDER BY id`)
    );
  }
  for (const probe of probes) {
    ctx.log(
      `${label} id=${probe}`,
      await s.run(`SELECT id, v FROM t WHERE id = ${probe}`)
    );
    ctx.log(
      `${label} u=${probe}`,
      await s.run(`SELECT id, v FROM t WHERE u = ${probe}`)
    );
  }
}

async function finalState(ctx: SessionContext, probes: number[]) {
  const s = await ctx.open('final');
  await readThrough(ctx, s, 'final', probes);
}

function bothOrders(
  name: string,
  body: (ctx: SessionContext, aFirst: boolean) => Promise<void>
) {
  addSessionTest(`${name}, commit A then B`, (ctx) => body(ctx, true));
  addSessionTest(`${name}, commit B then A`, (ctx) => body(ctx, false));
}

describe('memory engine concurrent commits', () => {
  bothOrders('01 both sessions insert own rows', async (ctx, aFirst) => {
    await createMain(ctx);
    const a = await ctx.open('a');
    const b = await ctx.open('b');
    await begin(a, b);
    await a.run(
      `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1'), (2, 2, 2, 'a2'), (3, 3, 3, 'a3')`
    );
    await b.run(
      `INSERT INTO t (id, u, g, v) VALUES (101, 101, 1, 'b1'), (102, 102, 2, 'b2')`
    );
    await commit(...(aFirst ? [a, b] : [b, a]));
    await finalState(ctx, [1, 101]);
  });

  addSessionTest('03 three sessions insert, commit B, C, A', async (ctx) => {
    await createMain(ctx);
    const a = await ctx.open('a');
    const b = await ctx.open('b');
    const c = await ctx.open('c');
    await begin(a, b, c);
    await a.run(
      `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1'), (2, 2, 2, 'a2')`
    );
    await b.run(`INSERT INTO t (id, u, g, v) VALUES (101, 101, 1, 'b1')`);
    await c.run(
      `INSERT INTO t (id, u, g, v) VALUES (201, 201, 3, 'c1'), (202, 202, 1, 'c2')`
    );
    await commit(b, c, a);
    await finalState(ctx, [1, 101, 202]);
  });

  addSessionTest(
    '04 one session commits, the other rolls back',
    async (ctx) => {
      await createMain(ctx);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1'), (2, 2, 2, 'a2')`
      );
      await b.run(`INSERT INTO t (id, u, g, v) VALUES (101, 101, 1, 'b1')`);
      await commit(a);
      await b.run('ROLLBACK');
      await finalState(ctx, [1, 101]);
    }
  );

  bothOrders(
    '05 both update own pre-committed rows by primary key',
    async (ctx, aFirst) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run(`UPDATE t SET v = 'a1x' WHERE id = 1`);
      await b.run(`UPDATE t SET v = 'b2x' WHERE id = 102`);
      await commit(...(aFirst ? [a, b] : [b, a]));
      await finalState(ctx, [1, 102]);
    }
  );

  bothOrders('06 both delete own rows', async (ctx, aFirst) => {
    await createMain(ctx, SEED_AB);
    const a = await ctx.open('a');
    const b = await ctx.open('b');
    await begin(a, b);
    await a.run('DELETE FROM t WHERE id = 1');
    await b.run('DELETE FROM t WHERE id = 101');
    await commit(...(aFirst ? [a, b] : [b, a]));
    await finalState(ctx, [1, 2, 101, 102]);
  });

  addSessionTest('07 A deletes while B updates', async (ctx) => {
    await createMain(ctx, SEED_AB);
    const a = await ctx.open('a');
    const b = await ctx.open('b');
    await begin(a, b);
    await a.run('DELETE FROM t WHERE id = 1');
    await b.run(`UPDATE t SET v = 'b1x' WHERE id = 101`);
    await commit(a, b);
    await finalState(ctx, [1, 101]);
  });

  addSessionTest(
    '08 A inserts while B deletes one row and updates another',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES (3, 3, 1, 'a3'), (4, 4, 2, 'a4')`
      );
      await b.run('DELETE FROM t WHERE id = 101');
      await b.run('UPDATE t SET g = 2 WHERE id = 102');
      await commit(a, b);
      await finalState(ctx, [3, 4, 101, 102]);
    }
  );

  addSessionTest(
    '09 A changes the primary key of one row while B updates its rows',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run('UPDATE t SET id = 5 WHERE id = 1');
      await b.run(`UPDATE t SET v = 'b1x' WHERE id = 101`);
      await b.run(`UPDATE t SET v = 'b2x' WHERE id = 102`);
      await commit(a, b);
      await finalState(ctx, [1, 5, 101, 102]);
    }
  );

  addSessionTest(
    '10 updates to unique and non-unique indexed columns',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run('UPDATE t SET u = 50, g = 3 WHERE id = 1');
      await b.run('UPDATE t SET u = 150, g = 2 WHERE id = 101');
      await b.run('UPDATE t SET u = 151 WHERE id = 102');
      await commit(a, b);
      await finalState(ctx, [1, 2, 50, 101, 102, 150, 151]);
    }
  );

  addSessionTest(
    '11 insert, update and delete of one row in one transaction',
    async (ctx) => {
      await createMain(ctx);
      const a = await ctx.open('a');
      await begin(a);
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'x')`);
      await a.run(`UPDATE t SET v = 'y' WHERE id = 1`);
      await a.run('DELETE FROM t WHERE id = 1');
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (2, 2, 1, 'p')`);
      await a.run(`UPDATE t SET v = 'p2' WHERE id = 2`);
      await a.run(`UPDATE t SET v = 'p3' WHERE id = 2`);
      await commit(a);
      await finalState(ctx, [1, 2]);
    }
  );

  addSessionTest(
    '12 transaction writes 2000 rows while another session commits',
    async (ctx) => {
      await createMain(ctx);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES ${bulkValues(1000, 1499)}`
      );
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES ${bulkValues(1500, 1999)}`
      );
      await begin(b);
      await b.run(`INSERT INTO t (id, u, g, v) VALUES (101, 101, 1, 'b1')`);
      await commit(b);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES ${bulkValues(2000, 2499)}`
      );
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES ${bulkValues(2500, 2999)}`
      );
      await commit(a);
      await finalState(ctx, [101, 1000, 2999]);
    }
  );

  addSessionTest(
    '13 autocommit statements on one range while a transaction on another is open',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(b);
      await b.run(`UPDATE t SET v = 'b1x' WHERE id = 101`);
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (3, 3, 1, 'a3')`);
      await a.run(`UPDATE t SET v = 'a1x' WHERE id = 1`);
      await a.run('DELETE FROM t WHERE id = 2');
      await commit(b);
      await finalState(ctx, [1, 2, 3, 101]);
    }
  );

  addSessionTest(
    '14 keyless table, both sessions insert and commit',
    async (ctx) => {
      const s = await ctx.open('setup');
      await s.run(`CREATE TABLE k (a INT, b VARCHAR(10)) ENGINE=${ctx.engine}`);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run(`INSERT INTO k (a, b) VALUES (1, 'a1'), (2, 'a2')`);
      await b.run(`INSERT INTO k (a, b) VALUES (3, 'b1'), (4, 'b2')`);
      await commit(a, b);
      const f = await ctx.open('final');
      ctx.log('count', await f.run('SELECT COUNT(*) AS c FROM k'));
      ctx.log('rows', await f.run('SELECT a, b FROM k ORDER BY a'));
    }
  );

  addSessionTest(
    '15 writer sees its uncommitted rows, the other session does not',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES (3, 3, 1, 'a3'), (4, 4, 2, 'a4'), (5, 5, 3, 'a5')`
      );
      await readThrough(ctx, a, 'a sees', [3, 4, 5]);
      await readThrough(ctx, b, 'b sees before commit', [3, 4, 5]);
      await commit(a);
      await readThrough(ctx, b, 'b sees after commit', [3, 4, 5]);
      await readThrough(ctx, a, 'a sees after commit', [3, 4, 5]);
    }
  );

  addSessionTest(
    '16 failing statement in a transaction leaves earlier statements',
    async (ctx) => {
      await createMain(
        ctx,
        `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1')`
      );
      const a = await ctx.open('a');
      await begin(a);
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (2, 2, 2, 'a2')`);
      ctx.log(
        'failed statement',
        await a.run(
          `INSERT INTO t (id, u, g, v) VALUES (3, 3, 1, 'a3'), (1, 11, 2, 'dup'), (4, 4, 2, 'a4')`
        )
      );
      ctx.log('in transaction', await a.run('SELECT id FROM t ORDER BY id'));
      await commit(a);
      await finalState(ctx, [1, 2, 3, 4]);
    }
  );

  addSessionTest(
    '17 INSERT IGNORE, REPLACE and ON DUPLICATE KEY UPDATE inside a transaction',
    async (ctx) => {
      await createMain(ctx);
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a);
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1')`);
      await commit(a);
      await begin(a);
      await a.run(
        `INSERT IGNORE INTO t (id, u, g, v) VALUES (1, 1, 2, 'ign'), (2, 2, 2, 'n2')`
      );
      await a.run(`REPLACE INTO t (id, u, g, v) VALUES (1, 1, 3, 'rep')`);
      await a.run(
        `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'odk') ON DUPLICATE KEY UPDATE v = 'upd'`
      );
      await readThrough(ctx, a, 'a in transaction', [1, 2]);
      await commit(a);
      await b.run(`INSERT INTO t (id, u, g, v) VALUES (101, 101, 1, 'b1')`);
      await finalState(ctx, [1, 2, 101]);
    }
  );

  addSessionTest(
    '18 rollback after many statements leaves the table unchanged',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      await begin(a);
      for (let id = 3; id <= 12; id++) {
        await a.run(
          `INSERT INTO t (id, u, g, v) VALUES (${id}, ${id}, 1, 'x')`
        );
      }
      await a.run(`UPDATE t SET v = 'upd' WHERE id = 1`);
      await a.run('DELETE FROM t WHERE id = 2');
      await a.run('ROLLBACK');
      await begin(a);
      await a.run(`INSERT INTO t (id, u, g, v) VALUES (3, 3, 1, 'after')`);
      await commit(a);
      await finalState(ctx, [1, 2, 3, 4]);
    }
  );

  addSessionTest(
    '19 auto_increment ids from two sessions are distinct',
    async (ctx) => {
      const s = await ctx.open('setup');
      await s.run(
        `CREATE TABLE ai (id INT AUTO_INCREMENT PRIMARY KEY, g INT) ENGINE=${ctx.engine}`
      );
      const a = await ctx.open('a');
      const b = await ctx.open('b');
      await begin(a, b);
      await a.run('INSERT INTO ai (g) VALUES (1), (2)');
      await b.run('INSERT INTO ai (g) VALUES (3), (3)');
      await a.run('INSERT INTO ai (g) VALUES (1)');
      await commit(a, b);
      const f = await ctx.open('final');
      ctx.log('count', await f.run('SELECT COUNT(*) AS c FROM ai'));
      ctx.log(
        'distinct ids',
        await f.run('SELECT COUNT(DISTINCT id) AS c FROM ai')
      );
    }
  );

  for (const finish of ['COMMIT', 'ROLLBACK'] as const) {
    addSessionTest(
      `20 one transaction writes two tables, ${finish}`,
      async (ctx) => {
        await createMain(
          ctx,
          `INSERT INTO t (id, u, g, v) VALUES (1, 1, 1, 'a1')`
        );
        const s = await ctx.open('setup2');
        await s.run(
          `CREATE TABLE t2 (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=${ctx.engine}`
        );
        const a = await ctx.open('a');
        await begin(a);
        await a.run(`INSERT INTO t (id, u, g, v) VALUES (2, 2, 2, 'a2')`);
        await a.run(`INSERT INTO t2 (id, v) VALUES (1, 'x')`);
        await a.run(finish);
        await finalState(ctx, [1, 2]);
        const f = await ctx.open('final2');
        ctx.log('t2', await f.run('SELECT id, v FROM t2 ORDER BY id'));
      }
    );
  }

  addSessionTest(
    '21 COMMIT of an empty transaction and of a read-only transaction',
    async (ctx) => {
      await createMain(ctx, SEED_AB);
      const a = await ctx.open('a');
      ctx.log('start empty', await a.run('START TRANSACTION'));
      ctx.log('commit empty', await a.run('COMMIT'));
      ctx.log('start read only', await a.run('START TRANSACTION'));
      ctx.log('read only', await a.run('SELECT COUNT(*) AS c FROM t'));
      ctx.log('commit read only', await a.run('COMMIT'));
      await finalState(ctx, [1, 101]);
    }
  );

  for (const seed of [1, 2, 3]) {
    addSessionTest(`22 randomized sessions, seed ${seed}`, async (ctx) => {
      await createMain(ctx);
      const slots: Slot[] = [];
      for (let k = 0; k < 4; k++) {
        slots.push({
          session: await ctx.open(`s${k}`),
          inTx: false,
          committed: {},
          working: {},
        });
      }

      let state = seed;
      function random(n: number) {
        state = (state * 48271) % 2147483647;
        return state % n;
      }

      for (let round = 0; round < 40; round++) {
        const k = random(4);
        const slot = slots[k];
        if (!slot) {
          throw new Error(`no session ${k}`);
        }
        const s = slot.session;
        if (!slot.inTx) {
          await s.run('START TRANSACTION');
          slot.inTx = true;
          slot.working = { ...slot.committed };
        }

        const base = k * 100;
        const id = base + random(100);
        const op = random(7);
        const existing = slot.working[id];
        const { working } = slot;
        function holds(u: number) {
          return Object.entries(working).some(
            ([key, row]) => Number(key) !== id && row.u === u
          );
        }

        if (op === 0 && !existing && !holds(id)) {
          const g = 1 + random(3);
          await s.run(
            `INSERT INTO t (id, u, g, v) VALUES (${id}, ${id}, ${g}, 'i${round}')`
          );
          slot.working[id] = { u: id, g, v: `i${round}` };
        } else if (op === 1 && existing) {
          await s.run(`UPDATE t SET v = 'r${round}' WHERE id = ${id}`);
          slot.working[id] = { ...existing, v: `r${round}` };
        } else if (op === 2 && existing) {
          await s.run(`DELETE FROM t WHERE id = ${id}`);
          delete slot.working[id];
        } else if (op === 3 && existing) {
          const u = base + random(100);
          const taken = holds(u);
          if (!taken) {
            await s.run(`UPDATE t SET u = ${u} WHERE id = ${id}`);
            slot.working[id] = { ...existing, u };
          }
        } else if (op === 4 && existing) {
          const g = 1 + random(3);
          await s.run(`UPDATE t SET g = ${g} WHERE id = ${id}`);
          slot.working[id] = { ...existing, g };
        } else if (op === 5) {
          await s.run('COMMIT');
          slot.committed = { ...slot.working };
          slot.inTx = false;
        } else if (op === 6) {
          await s.run('ROLLBACK');
          slot.working = { ...slot.committed };
          slot.inTx = false;
        }
      }

      for (const slot of slots) {
        if (slot.inTx) {
          await slot.session.run('COMMIT');
          slot.committed = { ...slot.working };
          slot.inTx = false;
        }
      }

      const expected = slots
        .flatMap((slot) =>
          Object.entries(slot.committed).map(([id, row]) => ({
            id: Number(id),
            u: row.u,
            g: row.g,
            v: row.v,
          }))
        )
        .sort((x, y) => x.id - y.id);
      const f = await ctx.open('final');
      const actual = await f.run('SELECT id, u, g, v FROM t ORDER BY id');
      assert.deepEqual(
        actual,
        expected,
        `seed ${seed}: final table differs from the model`
      );
      await readThrough(ctx, f, 'final', []);
    });
  }
});
