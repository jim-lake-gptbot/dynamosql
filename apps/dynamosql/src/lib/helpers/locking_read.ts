export interface RowLock {
  mode: 'update' | 'share';
  wait: 'wait' | 'nowait' | 'skip';
}

export interface LockClause extends RowLock {
  of?: string[];
}

const LOCKING_TOKEN =
  /\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bSKIP\s+LOCKED\b|\bNOWAIT\b|\bOF\b|[^\s,]+/gi;

export function parseLockingRead(text: string | null): LockClause[] {
  const clauses: LockClause[] = [];
  let current: LockClause | null = null;
  let inOf = false;
  for (const token of text?.match(LOCKING_TOKEN) ?? []) {
    const word = token.toUpperCase().replaceAll(/\s+/g, ' ');
    if (word.startsWith('FOR ') || word.startsWith('LOCK ')) {
      current = {
        mode: word.endsWith('UPDATE') ? 'update' : 'share',
        wait: 'wait',
      };
      clauses.push(current);
      inOf = false;
    } else if (current && word === 'NOWAIT') {
      current.wait = 'nowait';
      inOf = false;
    } else if (current && word === 'SKIP LOCKED') {
      current.wait = 'skip';
      inOf = false;
    } else if (current && word === 'OF') {
      current.of = [];
      inOf = true;
    } else if (current?.of && inOf) {
      current.of.push(token.replaceAll('`', ''));
    }
  }
  return clauses;
}
