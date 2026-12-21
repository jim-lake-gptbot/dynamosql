import { execFileSync } from 'node:child_process';
import { getCollation, type CollationName } from '../src/collations';
import { primaryCodes, primaryLengths } from '../src/primary_bits';
import { weightString } from '../src/weight_string';

const ALPHABET = [
  'a',
  'A',
  'b',
  's',
  'S',
  'e',
  'E',
  ' ',
  '\u0000',
  '\u0009',
  '-',
  "'",
  '%',
  '_',
  '\\',
  '\u00e1',
  'a\u0301',
  '\u0301',
  '\u0323',
  '\u00e6',
  'ae',
  '\u00df',
  'ss',
  '\u1e9e',
  '\u00ad',
  '\u200b',
  '\ufeff',
  '\ufb01',
  'fi',
  '\u01c6',
  'd\u017e',
  '\u00c5',
  '\u212b',
  '\u4e00',
  '\u3400',
  '\u{20000}',
  '\uac00',
  '\u1100\u1161',
  '\u0e40',
  '\u0e01',
  '\u0419',
  '\u0418\u0306',
  '\u00f8',
  '\u0153',
  '\u2163',
  'IV',
  '\u{1f600}',
  '\u02bc',
  'l\u00b7',
  '\u0140',
  'ch',
  'll',
  '\u00f1',
  'n\u0303',
  '\u3131',
  '\u32ac',
  '\u2057',
];

let seed = 0x1234567;
function rand(n: number): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % n;
}
function word(max: number): string {
  let s = '';
  const len = rand(max + 1);
  for (let i = 0; i < len; i++) s += ALPHABET[rand(ALPHABET.length)];
  return s;
}

function primaryBits(value: string, collation: CollationName): string {
  const info = getCollation(collation);
  if (info.kind !== 'multi-level') throw new Error('not uca');
  const units = new Uint8Array(64);
  let bits = '1';
  for (const ch of value) {
    const len = info.writeLevel(ch.codePointAt(0) ?? 0, 1, units, 0);
    for (let j = 0; j < len; j += 2) {
      const unit = ((units[j] ?? 0) << 8) | (units[j + 1] ?? 0);
      bits += (primaryCodes[unit] ?? 0)
        .toString(2)
        .padStart(primaryLengths[unit] ?? 0, '0');
    }
  }
  return bits;
}

function frameBits(frame: Uint8Array): string {
  return [...frame].map((b) => b.toString(2).padStart(8, '0')).join('');
}

function inRange(
  value: string,
  pre: string,
  collation: CollationName
): boolean {
  const frame = weightString(value, collation);
  if (getCollation(collation).kind !== 'multi-level') {
    const p = weightString(pre, collation);
    const body = p.subarray(0, p.length - 1);
    return Buffer.from(frame.subarray(0, body.length)).equals(
      Buffer.from(body)
    );
  }
  return frameBits(frame).startsWith(primaryBits(pre, collation));
}

const hex = (s: string): string => Buffer.from(s, 'utf8').toString('hex');
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => '\\' + c);

function mysqlMatches(
  values: string[],
  pres: string[],
  collation: CollationName
): Set<string> {
  const charset = collation.startsWith('ascii') ? 'ascii' : 'utf8mb4';
  const lit = (s: string): string =>
    s.length === 0
      ? `CONVERT('' USING ${charset}) COLLATE ${collation}`
      : `CONVERT(X'${hex(s)}' USING ${charset}) COLLATE ${collation}`;
  const vRows = values
    .map((v, i) => `SELECT ${String(i)} AS i, ${lit(v)} AS v`)
    .join(' UNION ALL ');
  const pRows = pres
    .map((p, j) => `SELECT ${String(j)} AS j, ${lit(escapeLike(p) + '%')} AS p`)
    .join(' UNION ALL ');
  const sql = `SELECT s.i, t.j FROM (${vRows}) s JOIN (${pRows}) t ON s.v LIKE t.p;`;
  const out = execFileSync('mysql', ['-N', '-B'], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
  });
  return new Set(
    out
      .split('\n')
      .filter(Boolean)
      .map((l) => l.replace('\t', ','))
  );
}

const COLLATIONS: CollationName[] = [
  'ascii_bin',
  'ascii_general_ci',
  'utf8mb4_0900_bin',
  'utf8mb4_0900_ai_ci',
  'utf8mb4_0900_as_ci',
  'utf8mb4_0900_as_cs',
];

for (const collation of COLLATIONS) {
  const ascii = collation.startsWith('ascii');
  const keep = (s: string): boolean => !ascii || /^[\x00-\x7f]*$/.test(s);
  const values: string[] = [];
  const pres: string[] = [''];
  while (values.length < 400) {
    const v = word(6);
    if (keep(v)) values.push(v);
  }
  while (pres.length < 160) {
    const p =
      rand(2) === 0
        ? word(3)
        : [...(values[rand(values.length)] ?? '')]
            .slice(0, 1 + rand(3))
            .join('');
    if (keep(p)) pres.push(p);
  }
  const matches = mysqlMatches(values, pres, collation);
  let missed = 0;
  let extra = 0;
  for (let i = 0; i < values.length; i++) {
    for (let j = 0; j < pres.length; j++) {
      const v = values[i] ?? '';
      const p = pres[j] ?? '';
      const m = matches.has(`${String(i)},${String(j)}`);
      const r = inRange(v, p, collation);
      if (m && !r) {
        missed++;
        if (missed <= 10)
          console.log(
            `MISS ${collation} value=${JSON.stringify(v)} pre=${JSON.stringify(p)}`
          );
      }
      if (!m && r) extra++;
    }
  }
  console.log(
    `${collation}: pairs=${String(values.length * pres.length)} matches=${String(matches.size)} missed=${String(missed)} extraInRange=${String(extra)}`
  );
}
