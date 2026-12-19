import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Parser } from '../build/mysql.mjs';

const VALUE_TYPES = new Set([
  'single_quote_string', 'double_quote_string', 'number', 'bigint', 'bool', 'null',
  'hex_string', 'full_hex_string', 'bit_string', 'natural_string', 'date', 'time',
  'timestamp', 'star', 'origin', 'default',
]);

const dir = join(process.cwd(), 'test/types/mysql');
const parser = new Parser();
const counts = new Map<string, number>();
const samples = new Map<string, string>();
let statements = 0;
let parseFailures = 0;

function record(key: string, sample: unknown) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  if (!samples.has(key)) {
    samples.set(key, JSON.stringify(sample).slice(0, 160));
  }
}

function walk(node: unknown, parentField: string) {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, parentField);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (typeof obj.type === 'string' && VALUE_TYPES.has(obj.type) && 'value' in obj) {
    const valueKind = obj.value === null ? 'null' : Array.isArray(obj.value) ? 'array' : typeof obj.value;
    record(`${obj.type} | value=${valueKind} | parent=${parentField}`, obj);
  }
  for (const [key, child] of Object.entries(obj)) {
    walk(child, key);
  }
}

for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  const text = readFileSync(join(dir, file), 'utf8');
  for (const chunk of text.split(';\n')) {
    const sql = chunk.trim();
    if (!sql) continue;
    statements++;
    try {
      const ast = parser.astify(sql, { database: 'mysql' });
      walk(ast, 'root');
    } catch {
      parseFailures++;
    }
  }
}

console.log(`files=35 statements=${statements} parseFailures=${parseFailures}`);
for (const key of [...counts.keys()].sort()) {
  console.log(`${String(counts.get(key)).padStart(6)}  ${key}`);
  console.log(`        e.g. ${samples.get(key)}`);
}
