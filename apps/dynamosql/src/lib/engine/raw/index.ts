import type {
  BeginWriteParams,
  CommitParams,
  OptimizeMessage,
  OptimizeTableParams,
  RowTrackParams,
  RowTrackResult,
} from '../index';

export * from './ddl';
export * from './delete';
export * from './insert';
export * from './select';
export * from './update';

export async function commit(_params: CommitParams): Promise<void> {}

export async function rollback(_params: CommitParams): Promise<void> {}

export async function beginWrite(_params: BeginWriteParams): Promise<void> {}

export function startRowTrack(_params: RowTrackParams): () => RowTrackResult[] {
  return () => [];
}

export async function optimizeTable(
  _params: OptimizeTableParams
): Promise<OptimizeMessage[]> {
  return [
    {
      msgType: 'note',
      msgText:
        'Table does not support optimize, doing recreate + analyze instead',
    },
    { msgType: 'status', msgText: 'OK' },
  ];
}
