// Declarations for src/version-comments.js. The expander and the mark check are shared by the
// Peggy grammar (scripts/grammar.js inlines the module) and the native fast parser.

/** Expands top-level `/*!NNNNN ... */` executable comments, length-preservingly, and records the
 * blanked-delimiter offsets for versionMarkBetween. Returns the input unchanged when it has no
 * `/*!`. */
export function expandVersionComments(sql: string): string

/** True when a blanked version-comment delimiter starts in [from, to) of the latest expansion. */
export function versionMarkBetween(from: number, to: number): boolean
