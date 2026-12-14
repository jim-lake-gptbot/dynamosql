import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';

import { CHARSET_DEFAULT_COLLATION_MAP, getCharset } from './charset';
import { GENERAL_CI_WEIGHTS } from './general_ci_weights';

import type { CreateColumnDefinition } from 'node-sql-parser/build/mysql';

export function makeCollation(
  def: CreateColumnDefinition,
  default_collation: COLLATIONS | null
): COLLATIONS | null {
  const mysqlType = def.definition.dataType;
  switch (mysqlType) {
    case 'VARCHAR':
    case 'CHAR':
    case 'TINYTEXT':
    case 'TEXT':
    case 'MEDIUMTEXT':
    case 'LONGTEXT':
    case 'ENUM':
    case 'SET': {
      const col_name = def.collate?.collate?.name;
      if (col_name) {
        return getCollation(col_name);
      }
      const char_name = def.character_set?.value.value;
      if (char_name) {
        const charset = getCharset(char_name);
        return CHARSET_DEFAULT_COLLATION_MAP[charset];
      }
      return default_collation;
    }
    default:
      return null;
  }
}
export function getCollation(s: string): COLLATIONS {
  const name = s.toUpperCase().replace(/^UTF8MB3_/, 'UTF8_');
  const found = (COLLATIONS as unknown as Record<string, COLLATIONS>)[name];
  if (found === undefined) {
    throw new SQLError({ err: 'ER_UNKNOWN_COLLATION', args: [s] });
  }
  return found;
}
export function collationName(collation: COLLATIONS): string {
  return COLLATIONS[collation].toLowerCase().replace(/^utf8_/, 'utf8mb3_');
}

export function isCaseInsensitive(collation: COLLATIONS): boolean {
  return COLLATIONS[collation].endsWith('_CI');
}
const TRAILING_SPACES = / +$/;
const GENERAL_CI_PAD_WEIGHT = 0x20;
const GENERAL_CI_REPLACEMENT_WEIGHT = 0xfffd;
export function isPadCollation(collation: COLLATIONS): boolean {
  return (
    collation !== COLLATIONS.BINARY && !COLLATIONS[collation].includes('_0900_')
  );
}
function isGeneralCI(collation: COLLATIONS): boolean {
  return (
    collation === COLLATIONS.UTF8MB4_GENERAL_CI ||
    collation === COLLATIONS.UTF8_GENERAL_CI
  );
}
function generalCiWeights(s: string): number[] {
  const weights: number[] = [];
  for (const char of s) {
    const cp = char.codePointAt(0) ?? 0;
    weights.push(
      cp > 0xffff
        ? GENERAL_CI_REPLACEMENT_WEIGHT
        : (GENERAL_CI_WEIGHTS[cp] ?? cp)
    );
  }
  return weights;
}
export function foldString(s: string, collation: COLLATIONS): string {
  const trimmed = isPadCollation(collation)
    ? s.replace(TRAILING_SPACES, '')
    : s;
  if (collation === COLLATIONS.UTF8MB4_0900_AS_CI) {
    return trimmed.toLowerCase();
  }
  if (isGeneralCI(collation)) {
    const weights = generalCiWeights(trimmed);
    while (weights.at(-1) === GENERAL_CI_PAD_WEIGHT) {
      weights.pop();
    }
    return weights.map((weight) => String.fromCharCode(weight)).join('');
  }
  if (isCaseInsensitive(collation)) {
    return trimmed
      .normalize('NFKD')
      .replaceAll(/\p{M}/gu, '')
      .toLowerCase()
      .replaceAll('ß', 'ss');
  }
  return trimmed;
}
export function stringCompare(
  s1: string,
  s2: string,
  collation: COLLATIONS
): number {
  if (isPadCollation(collation)) {
    s1 = s1.replace(TRAILING_SPACES, '');
    s2 = s2.replace(TRAILING_SPACES, '');
  }
  if (s1 === s2) {
    return 0;
  }
  if (collation === COLLATIONS.UTF8MB4_0900_AS_CS) {
    return s1.localeCompare(s2, 'und', {
      sensitivity: 'variant',
      ignorePunctuation: false,
      numeric: false,
      caseFirst: 'false',
      usage: 'sort',
    });
  }
  if (collation === COLLATIONS.UTF8MB4_0900_AS_CI) {
    return s1
      .toLocaleLowerCase('und')
      .localeCompare(s2.toLocaleLowerCase('und'), 'und', {
        sensitivity: 'variant',
        ignorePunctuation: false,
        numeric: false,
        caseFirst: 'false',
        usage: 'sort',
      });
  }
  if (isGeneralCI(collation)) {
    const weights1 = generalCiWeights(s1);
    const weights2 = generalCiWeights(s2);
    const length = Math.max(weights1.length, weights2.length);
    for (let i = 0; i < length; i++) {
      const w1 = weights1[i] ?? GENERAL_CI_PAD_WEIGHT;
      const w2 = weights2[i] ?? GENERAL_CI_PAD_WEIGHT;
      if (w1 !== w2) {
        return w1 > w2 ? 1 : -1;
      }
    }
    return 0;
  }
  if (isCaseInsensitive(collation)) {
    return s1.localeCompare(s2, 'und', {
      sensitivity: 'base',
      ignorePunctuation: false,
      numeric: false,
      caseFirst: 'false',
      usage: 'sort',
    });
  }
  return s1 > s2 ? 1 : -1;
}
