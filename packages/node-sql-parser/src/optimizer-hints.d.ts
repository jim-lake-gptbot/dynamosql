// Declarations for src/optimizer-hints.js. The reader returns the public OptimizerHint shape from
// types/mysql.d.ts. The fast parser and the grammar both use readHintBody.

import type { OptimizerHint, OptimizerHintTable, OptimizerHintValue } from '../types/mysql'

/** Alias of the public OptimizerHintValue. */
export type HintValue = OptimizerHintValue

/** Alias of the public OptimizerHintTable. */
export type HintTableRef = OptimizerHintTable

/** Alias of the public OptimizerHint. The reader element type is the same union. */
export type OptimizerHintItem = OptimizerHint

export function readHintBody(input: string, start: number, end: number): OptimizerHint[] | null
