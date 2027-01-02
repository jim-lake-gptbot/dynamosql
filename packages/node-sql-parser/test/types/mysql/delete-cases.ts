// Data shared by the parser tests and bench/delete-prepare.mts. Keep expectations independent
// of the two parsers. The server check prepares each statement without executing any DELETE.
export type Form = 'single' | 'explicit' | 'using';
interface Expected {
  targets?: string[];
  form?: Form;
  alias?: string;
  modifiers?: string[];
  hint?: string;
  hints?: { name: string; queryBlock?: string; raw?: string }[];
  where?: boolean;
  operator?: string;
  subtract?: boolean;
  limit?: string;
  ordered?: boolean;
  partitions?: string[];
  params?: number;
  cte?: string;
  db?: string;
}

export type DeleteCase = { group: string; sql: string; valid: boolean } & Expected;
export const cases: DeleteCase[] = [];
const seen = new Set<string>();

function add(group: string, sql: string, valid: boolean, expected: Expected = {}) {
  if (seen.has(sql)) throw new Error('Duplicate DELETE case ' + sql);
  seen.add(sql);
  cases.push({ group, sql, valid, ...expected });
}

function reject(group: string, statements: string[]) {
  for (const sql of statements) add(group, sql, false);
}

function accept(group: string, sql: string, expected: Expected = {}) {
  add(group, sql, true, expected);
}

// Exercise every form at each vulnerable slot, including aliases that look like keywords.
function forms(name: string, spelling = name) {
  const targets = [name];
  accept('name', 'DELETE FROM ' + spelling + ' WHERE id=7', { targets, where: true });
  accept('name', 'DELETE ' + spelling + ' FROM ' + spelling, { targets, form: 'explicit' });
  accept('name', 'DELETE FROM ' + spelling + '.* USING ' + spelling, { targets, form: 'using' });
  accept('alias', 'DELETE ' + spelling + '.* FROM a AS ' + spelling, { targets, form: 'explicit' });
  accept('alias', 'DELETE FROM ' + spelling + ' USING a AS ' + spelling, { targets, form: 'using' });
}

for (const name of [
  'dual_log', 'dual1', 'Duality', 'dual$abc', 'dualx', '1abc', 'книги', '名字', 'café',
  'quick1x', 'quick2', 'quick$abc', 'ignore1', 'ignore1abc', 'low_priority9', 'low_priority1abc',
  'quickabc', 'ignore_log', 'where1', 'using1', 'limit1',
]) forms(name);
for (const name of ['dual', 'select', '@a', 'a-b', 'a b', 'a.b']) forms(name, '`' + name + '`');

for (const name of ['quick1x', 'ignore1abc', 'low_priority1abc', 'dual1', 'dual_log', '1abc', '名字']) {
  accept('qualified', 'DELETE zz_delete_probe.' + name + '.* FROM zz_delete_probe.' + name,
    { targets: [name], form: 'explicit', db: 'zz_delete_probe' });
  accept('qualified', 'DELETE FROM zz_delete_probe.' + name + ' USING zz_delete_probe.' + name,
    { targets: [name], form: 'using', db: 'zz_delete_probe' });
}

// LOW_PRIORITY, QUICK and IGNORE are repeatable and reorderable in the server grammar.
const modifiers = ['LOW_PRIORITY', 'QUICK', 'IGNORE'];
for (const x of modifiers) {
  for (const y of ['', ...modifiers]) {
    for (const z of y ? ['', ...modifiers] : ['']) {
      const words = [x, y, z].filter(Boolean);
      const start = 'DELETE /*+ QB_NAME( d ) */ ' + words.join(' ');
      for (const [form, body] of [
        ['single', 'FROM a'], ['explicit', 'a.* FROM a'], ['using', 'FROM a USING a'],
      ] as const) {
        accept('modifier', start + ' ' + body + ' WHERE id=?',
          { form, modifiers: words, hint: 'd', where: true, params: 1 });
      }
    }
  }
}

for (const name of ['@a', '@@version', '@`a`', "@'a'", '?']) {
  reject('source', [
    'DELETE FROM ' + name, 'DELETE FROM ' + name + ' PARTITION (p0)',
    'DELETE FROM ' + name + ' x PARTITION (p0)', 'DELETE ' + name + ' FROM a',
    'DELETE FROM ' + name + ' USING a', 'DELETE a FROM ' + name, 'DELETE FROM a USING ' + name,
    'DELETE a FROM a, ' + name, 'DELETE a FROM a JOIN ' + name + ' x ON TRUE',
    'DELETE FROM a USING (a JOIN ' + name + ' x ON TRUE)',
    'DELETE a FROM a, (b JOIN ' + name + ' ON TRUE)',
    'DELETE FROM a WHERE EXISTS (SELECT 1 FROM ' + name + ')',
    'DELETE FROM a USING a JOIN (SELECT 1 FROM ' + name + ') b ON TRUE',
    'WITH q AS (SELECT id FROM ' + name + ') DELETE FROM a WHERE id IN (SELECT id FROM q)',
    'DELETE a FROM a AS ' + name, 'DELETE FROM a PARTITION (' + name + ')',
    'DELETE FROM a JOIN b USING (' + name + ')',
  ]);
}
for (const expr of ['id=@a', 'id=@@version', 'id=@`a`', "s='@a'", 'id=?', 'id IN (SELECT @a FROM DUAL)']) {
  accept('variable expression', 'DELETE FROM a WHERE ' + expr, { where: true });
}

for (const count of ['0', '1', '01', '?', '9007199254740993', '18446744073709551615']) {
  const limit = count === '01' ? '1' : count;
  accept('row count', 'DELETE FROM a ORDER BY id LIMIT ' + count, { limit, ordered: true });
  for (const offset of ['0', '2', '?']) {
    for (const separator of [',', ' OFFSET ', '/**/OFFSET/**/']) {
      reject('offset', ['DELETE FROM a WHERE id>? LIMIT ' + count + separator + offset]);
    }
  }
}
for (const count of ['-1', '+1', '1.0', '1e2', '0x1', '18446744073709551616', '@a', 'NULL', 'ALL', '(1)', '1+1', "'1'", '1,', '1 OFFSET', '1 LIMIT 1']) {
  reject('bad count', ['DELETE FROM a LIMIT ' + count]);
}
for (const body of [
  'a FROM a', 'a.* FROM a JOIN b ON a.id=b.id', 'a,b FROM a JOIN b USING(id)',
  'FROM a USING a', 'FROM a.* USING a JOIN b USING(id)', 'FROM a,b USING (a JOIN b ON a.id=b.id)',
]) {
  for (const tail of [' ORDER BY a.id', ' LIMIT ?', ' ORDER BY a.id DESC LIMIT 1', ' LIMIT 1,2']) {
    reject('multi tail', ['DELETE ' + body + ' WHERE a.id>0' + tail]);
  }
}

// An invalid keyword boundary must never split an identifier into a verb, predicate or limit.
for (const suffix of ['1', '1x', '$x', 'é', '_x']) {
  reject('boundary', [
    'DELETE' + suffix + ' FROM a', 'DELETE a FROM' + suffix + ' a',
    'DELETE FROM a USING' + suffix + ' a JOIN b ON a.id=b.id',
    'DELETE FROM a WHERE id=1 LIMIT' + suffix,
    'DELETE FROM a ORDER BY id LIMIT' + suffix,
    'DELETE FROM a WHERE 1 IS' + suffix + ' NULL',
  ]);
  for (const word of ['OR', 'AND', 'XOR', 'LIKE', 'DIV', 'MOD']) {
    reject('operator boundary', ['DELETE FROM a WHERE 1 ' + word + suffix]);
  }
}
for (const alias of ['LIMIT1', 'ORDER1', 'WHERE1', 'USING1', 'PARTITION1', 'QUICK1']) {
  accept('alias boundary', 'DELETE FROM a ' + alias + ' WHERE ' + alias + '.id=?', { alias, where: true, params: 1 });
}

for (const prefix of ['DELETE FROM a', 'DELETE a FROM a', 'DELETE FROM a USING a']) {
  const form = prefix.startsWith('DELETE a') ? 'explicit' : prefix.endsWith('USING a') ? 'using' : 'single';
  for (const tail of ['--oops WHERE id=1', '--2 WHERE id=1', '/* unterminated WHERE id=1', ' WHERE id=1 OR1=1']) {
    reject('comment or predicate loss', [prefix + tail]);
  }
  for (const comment of ['-- comment\n', '--\tcomment\r\n', '# comment\n', '/* ? ; DELETE FROM b */', '/*+ QB_NAME(misplaced) */']) {
    accept('comment', prefix + ' ' + comment + ' WHERE id=?', { form, where: true, operator: '=', params: 1 });
  }
  for (const gap of ['--', ' - -', '-/**/-']) {
    accept('subtraction', prefix + ' WHERE id=1' + gap + '2 AND id>7', { form, where: true, operator: 'AND', subtract: true });
  }
  for (const [gate, operator] of [['80000', 'AND'], ['99999', '=']]) {
    accept('version comment', prefix + ' WHERE id=1 /*!' + gate + ' AND id=2 */', { form, where: true, operator });
  }
  accept('literal', prefix + " WHERE s='--?/*x*/' OR id=?", { form, where: true, operator: 'OR', params: 1 });
}

for (const ref of [
  'a JOIN b USING(id)', 'a LEFT JOIN b ON a.id=b.id', 'a RIGHT JOIN b ON a.id=b.id',
  'a NATURAL JOIN b', 'a NATURAL LEFT JOIN b', 'a STRAIGHT_JOIN b ON a.id=b.id',
  'a CROSS JOIN b', 'a, b', '(a JOIN b ON a.id=b.id)', '((a JOIN b USING(id)))',
  '(a JOIN b USING(id)) JOIN c USING(id)', 'a JOIN (b JOIN c USING(id)) USING(id)',
  'a PARTITION(p0) JOIN b ON a.id=b.id', 'a USE INDEX (PRIMARY) JOIN b ON a.id=b.id',
  'a JOIN b FORCE INDEX FOR JOIN (PRIMARY) USING(id)', '{ OJ a LEFT JOIN b ON a.id=b.id }',
  'a JOIN (SELECT id FROM b LIMIT 1 OFFSET 0) d USING(id)',
  'a JOIN (SELECT id FROM b UNION ALL SELECT id FROM c) d USING(id)',
  'a JOIN (TABLE b) d USING(id)', 'a JOIN (VALUES ROW(1), ROW(2)) d(id) USING(id)',
  'a JOIN LATERAL (SELECT a.id AS x) d ON d.x=a.id',
  "a JOIN JSON_TABLE(a.j, '$[*]' COLUMNS(x INT PATH '$')) d ON a.id=d.x",
]) {
  for (const form of ['using', 'explicit'] as const) {
    const start = form === 'using' ? 'FROM a.* USING ' : 'a.* FROM ';
    accept('source tree', 'DELETE /*+ QB_NAME( d ) */ ' + start + ref + ' WHERE a.id=?',
      { form, hint: 'd', where: true, params: 1 });
  }
}

for (const query of [
  'id IN (TABLE b)', 'id = ANY (TABLE b)', 'id IN (VALUES ROW(1),ROW(2))',
  'id NOT IN (SELECT id FROM b UNION ALL SELECT id FROM c)',
  'EXISTS (SELECT 1 FROM DUAL WHERE a.id=?)',
  'EXISTS (SELECT 1 FROM b ORDER BY id LIMIT 1 OFFSET 0)',
  'id=(SELECT MAX(id) FROM b)', 'id IN (WITH q AS (SELECT id FROM b) SELECT id FROM q)',
  'EXISTS (SELECT 1 FROM b WHERE b.id=a.id AND EXISTS (SELECT 1 FROM c WHERE c.id=b.id))',
  '(id, v) IN ((1, 2), (3, 4))', 'id BETWEEN 1 AND 2 OR v IS NOT NULL',
  'NOT (id <=> ?)', 'id IS NOT UNKNOWN', 'id IS FALSE', 'id IS NOT TRUE', 'id NOT BETWEEN -2 AND -1',
  'id DIV 2 MOD 3 = 0', 'id & 3 = 0', 'id << 2 > 8', 'id XOR v', 'id=1 AND@a',
  'id=1 OR/**/0', "s LIKE 'a!_%' ESCAPE '!'", "s REGEXP '^a'", 's=_utf8mb4"abc"',
  "s=_utf8mb4'abc' COLLATE utf8mb4_0900_ai_ci", "j->>'$.x' = 'x'", "id MEMBER OF(j->'$.ids')",
  "JSON_CONTAINS(j,'1')", 'CASE WHEN v IS NULL THEN id ELSE v END > 0',
  'id IN (1,2,3)', 'id=CAST(? AS UNSIGNED)', 'id=- -1', 'id=0x01', "id=b'10'",
]) {
  accept('predicate', 'DELETE FROM a WHERE ' + query,
    { where: true, params: query.split('?').length - 1 });
}

for (const alias of ['', ' AS x', ' x']) {
  for (const partition of ['p0', '`p0`,p1', 'p0,`p1`']) {
    const name = alias ? 'x' : 'a';
    accept('partition', 'DELETE FROM a' + alias + ' PARTITION (' + partition + ') WHERE ' + name + '.id=? ORDER BY id DESC LIMIT ?',
      { alias: alias ? 'x' : undefined, partitions: partition.includes(',') ? ['p0', 'p1'] : ['p0'],
        where: true, ordered: true, limit: '?', params: 2 });
  }
}

for (const [form, body] of [
  ['single', 'FROM a'], ['explicit', 'a.* FROM a JOIN b USING(id)'], ['using', 'FROM a.* USING a JOIN b USING(id)'],
] as const) {
  const cte = 'WITH q AS (SELECT id FROM c) ';
  accept('cte', cte + 'DELETE /*+ QB_NAME( d ) */ ' + body + ' WHERE a.id IN (SELECT id FROM q)',
    { form, cte: 'q', where: true, hint: 'd' });
  for (const [opening, hint] of [
    ['DELETE/*+ QB_NAME(d) */', 'd'], ['DeLeTe\n/*+ qB_nAmE( d ) */', 'd'],
    ['DELETE /*+ QB_NAME(d) */ /*+ QB_NAME(extra) */', 'd'],
    ['DELETE /* ordinary */ /*+ QB_NAME(late) */', undefined],
    ['DELETE -- gap\n /*+ QB_NAME(late) */', undefined],
    ['DELETE /*+ BAD( */', undefined],
  ] as const) {
    accept('hint window', opening + ' ' + body + ' WHERE a.id=?', { form, hint, where: true, params: 1 });
  }
  accept('hint window', 'DELETE /*+ QB_NAME(d) UNKNOWN(x) QB_NAME(extra) */ ' + body + ' WHERE a.id=?', {
    form, hints: [{ name: 'QB_NAME', queryBlock: 'd' }, { name: 'UNKNOWN', raw: 'x' }, { name: 'QB_NAME', queryBlock: 'extra' }],
    where: true, params: 1,
  });
}

for (const name of ['(a,b)', '(a)', 'a x', 'a AS x', 'a PARTITION(p0)', 'a USE INDEX (PRIMARY)',
  '(SELECT id FROM b) d', 'a JOIN b USING(id)', 'a.*.*', 'a..*', 'a.', 'a,', ',a', '*', 'a+b', '1', 'dual']) {
  reject('invalid target', ['DELETE ' + name + ' FROM a,b', 'DELETE FROM ' + name + ' USING a,b']);
}
for (const item of ['()', '(p0,)', '(,p0)', '(1+1)', "('p0')", '(a.p0)', '(p0 p1)', '(p0) AS x', '(p0) x', '(p0) PARTITION(p1)']) {
  reject('bad partition', ['DELETE FROM a PARTITION ' + item]);
}
for (const tail of ['WHERE', 'WHERE ()', 'WHERE id=', 'WHERE id=1 WHERE id=2', 'WHERE id IN ()', 'ORDER', 'ORDER BY',
  'ORDER BY id,', 'ORDER BY id DESC ASC', 'LIMIT', 'LIMIT 1 WHERE id=1', 'LIMIT 1 ORDER BY id',
  'GROUP BY id', 'HAVING id', 'RETURNING id', 'FOR UPDATE', 'LOCK IN SHARE MODE', 'UNION SELECT 1',
  'USING', 'USING a USING b', 'USE INDEX (PRIMARY)', 'JOIN b USING(id)', 'AS x AS y', 'WHERE id=1 /*+ x']) {
  reject('invalid tail', ['DELETE FROM a ' + tail]);
}
reject('bad source', [
  'DELETE FROM (a JOIN b USING(id))', 'DELETE FROM (SELECT id FROM b) d',
  'DELETE a FROM a JOIN dual ON TRUE', 'DELETE FROM a USING (a JOIN dual ON TRUE)',
  'DELETE a FROM (a, dual)', 'DELETE FROM a USING (a, dual)', 'DELETE FROM a USING (a JOIN b ON TRUE',
  'DELETE FROM a USING a LEFT JOIN b', 'DELETE a FROM a JOIN b USING()', 'DELETE FROM a USING a,',
  'DELETE FROM a WHERE EXISTS (SELECT FROM b)', 'DELETE a FROM a WHERE id=1 USING b',
  'DELETE FROM a, b USING a, b ORDER BY a.id', 'DELETE FROM a USING a ORDER BY id',
  'DELETE FROM a.* WHERE id=1', 'DELETE HIGH_PRIORITY a FROM a', 'DELETE DELAYED FROM a USING a',
]);

// Combine the fragile slots rather than testing one at a time. Differentiate a modifier
// from a following alias with the same prefix. Check the EXPLAIN child separately.
for (const name of ['quick1x', 'ignore1abc', 'low_priority1abc', 'dual1', 'dual_log', '名字']) {
  for (const [form, body] of [
    ['explicit', name + '.* FROM a AS ' + name + ' JOIN b USING(id)'],
    ['using', 'FROM ' + name + '.* USING a AS ' + name + ' JOIN b USING(id)'],
  ] as const) {
    const sql = 'DELETE /*+ QB_NAME( d ) */ QUICK IGNORE ' + body + ' WHERE ' + name + '.id=?';
    const expected = { form, targets: [name], modifiers: ['QUICK', 'IGNORE'], hint: 'd', where: true, params: 1 };
    accept('combined', sql, expected);
    accept('explain', 'EXPLAIN FORMAT=JSON ' + sql, expected);
    reject('combined negative', [sql + ' LIMIT 1', 'EXPLAIN ' + sql + ' ORDER BY b.id']);
  }
}

for (const [form, body] of [
  ['single', 'FROM a'], ['explicit', 'a FROM a JOIN b USING(id)'], ['using', 'FROM a USING a JOIN b USING(id)'],
] as const) {
  const start = 'DELETE ' + body;
  for (const gap of [' ', '\t', '\r\n', '/**/', '# ?\n', '-- ?\n']) {
    accept('separators', start + gap + 'WHERE' + gap + 'a.id=?', { form, where: true, operator: '=', params: 1 });
  }
  for (const op of ['--', ' - -', '-/**/-']) {
    accept('parameter arithmetic', start + ' WHERE a.id=1' + op + '? AND a.v>7',
      { form, where: true, params: 1, operator: 'AND', subtract: true });
  }
  accept('executable filter', start + ' /*!80000 WHERE a.id=1 */', { form, where: true, operator: '=' });
  accept('executable filter', start + ' /*!99999 WHERE a.id=1 */', { form });
  accept('explain', 'EXPLAIN ' + start + ' WHERE a.id=?', { form, where: true, params: 1 });
  reject('bad comment', [start + '--x\nWHERE id=1', start + ' WHERE a.id=? /* unterminated']);
}

for (const source of ['a', 'a AS x', 'a PARTITION(p0)']) {
  for (const end of ['2,?', '? OFFSET 1', '1/**/,/**/2', '1 OFFSET ?', '?,?', '1.5', '0x10']) {
    reject('combined limit', ['DELETE /*+ QB_NAME( d ) */ FROM ' + source + ' WHERE id=? ORDER BY id DESC LIMIT ' + end]);
  }
}
for (const q of [
  'DELETE FROM a WHERE id IN (SELECT id FROM @a)',
  'DELETE a FROM a JOIN (SELECT id FROM @a) x ON x.id=a.id',
  'DELETE FROM a USING (a JOIN (b JOIN @a ON TRUE) ON TRUE)',
  'DELETE FROM a WHERE id IN (SELECT id FROM b UNION SELECT id FROM @a)',
  'EXPLAIN DELETE FROM a USING @a', 'EXPLAIN DELETE FROM a LIMIT 1,2',
  'DELETE FROM a WHERE 0 AND$abc', 'DELETE FROM a WHERE 0 OR1=1',
  'DELETE FROM a WHERE id=1--oops WHERE id=2',
  'DELETE FROM a WHERE id=1 ORDER BY id LIMIT? OFFSET?',
]) reject('nested negative', [q]);

// Move the difficult name through all three positions. The USING form changes AST
// representation at two targets. A later bad name must invalidate the whole list.
for (const form of ['explicit', 'using'] as const) {
  function statement(list: string, refs: string) {
    const body = form === 'explicit' ? list + ' FROM ' : 'FROM ' + list + ' USING ';
    return 'DELETE /*+ QB_NAME(d) */ ' + body + refs + ' WHERE a.id=?';
  }
  for (const name of ['dual_log', 'quick1x', '1abc', '名字', 'a`b', 'constructor', '__proto__']) {
    const spelling = name === 'a`b' ? '`a``b`' : name;
    const refs = 'a JOIN b AS ' + spelling + ' USING(id) JOIN c USING(id)';
    for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
      const list = order.map(i => ['a.*', spelling + '.*', 'c'][i]).join(', ');
      const targets = order.map(i => ['a', name, 'c'][i]);
      accept('target order', statement(list, refs), { form, targets, hint: 'd', where: true, params: 1 });
    }
  }
  for (const bad of ['@b', '?', 'b x', 'b AS x', 'b PARTITION(p0)', '(b)', 'b.*.*', 'DUAL', 'b+1', '']) {
    reject('later target', [statement('a, ' + bad + ', c', 'a,b,c'), statement('a, c, ' + bad, 'a,b,c')]);
  }
}
