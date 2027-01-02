// Declarations for src/optimizer-hints.js. The reader returns the public OptimizerHint shape from
// types/mysql.d.ts. The fast parser and the grammar both use readHintBody.

import type { OptimizerGenericHint, OptimizerHint, OptimizerHintTable, OptimizerHintValue } from '../types/mysql'

/** Alias of the public OptimizerHintValue. */
export type HintValue = OptimizerHintValue

/** Alias of the public OptimizerHintTable. */
export type HintTableRef = OptimizerHintTable

/** A structured hint, or the generic `{ name, raw }` form for a name without a structured reader. */
export type OptimizerHintItem = OptimizerHint | OptimizerGenericHint

export function readHintBody(input: string, start: number, end: number): OptimizerHintItem[] | null
