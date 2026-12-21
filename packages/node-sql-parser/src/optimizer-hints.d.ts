// Declarations for src/optimizer-hints.js. The reader returns the public OptimizerHint shape from
// types/mysql.d.ts. The fast parser and the grammar both use readHintBody.

export type HintValue =
  | { type: 'number'; value: number; scale?: 'K' | 'M' | 'G' }
  | { type: 'large_number'; value: string; scale?: 'K' | 'M' | 'G' }
  | { type: 'decimal'; value: string }
  | { type: 'string'; value: string }
  | { type: 'identifier'; value: string }

export interface HintTableRef {
  table: string
  queryBlock?: string
}

export type OptimizerHintItem =
  | { name: string; queryBlock?: string; tables: HintTableRef[] }
  | { name: string; queryBlock?: string; table: HintTableRef; indexes: string[] }
  | { name: string; queryBlock?: string }
  | { name: string; queryBlock?: string; strategies: string[] }
  | { name: string; queryBlock?: string; strategy: string }
  | { name: string; queryBlock: string }
  | { name: string; group: string }
  | { name: string; value: number }
  | { name: string; variable: string; value: HintValue }

export function readHintBody(input: string, start: number, end: number): OptimizerHintItem[] | null
