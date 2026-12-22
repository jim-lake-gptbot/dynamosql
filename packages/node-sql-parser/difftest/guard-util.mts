// Returns the statement nodes to run through a shape guard. Peggy and the fast path return a
// one-element array for a statement ending in `;`, and a bare node otherwise. An empty array
// yields [undefined], so it fails any guard instead of passing vacuously.
export function eachAst(ast: unknown): unknown[] {
  if (Array.isArray(ast)) return ast.length >= 1 ? ast : [undefined]
  return [ast]
}

// Like eachAst, for a check that returns true, false or null (null: no guard for that statement).
// Returns false if any node is false, true if every node is true, otherwise null.
export function holdsForAll(ast: unknown, check: (node: any) => boolean | null): boolean | null {
  const results = eachAst(ast).map(check)
  if (results.includes(false)) return false
  return results.every((r) => r === true) ? true : null
}
