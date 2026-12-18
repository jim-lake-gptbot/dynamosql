import * as Storage from './storage';

import type { RowKey, RowTrackParams, RowTrackResult } from '../index';

interface TableTrack {
  database: string;
  table: string;
  rowKeys: Set<RowKey>;
}

const g_tableTracks = new WeakMap<Storage.TableData, Set<TableTrack>>();

export function startRowTrack(params: RowTrackParams): () => RowTrackResult[] {
  const { session, tables } = params;
  const active = new Map<Storage.TableData, TableTrack>();
  for (const { database, table } of tables) {
    if (session.getTempTable(database, table)) {
      continue;
    }
    const data = Storage.getTable(database, table, session);
    if (!data || active.has(data)) {
      continue;
    }
    const track: TableTrack = { database, table, rowKeys: new Set() };
    const tracks = g_tableTracks.get(data) ?? new Set<TableTrack>();
    tracks.add(track);
    g_tableTracks.set(data, tracks);
    active.set(data, track);
  }
  return () => {
    const results: RowTrackResult[] = [];
    for (const [data, track] of active) {
      g_tableTracks.get(data)?.delete(track);
      if (track.rowKeys.size > 0) {
        results.push({
          database: track.database,
          table: track.table,
          rowKeys: [...track.rowKeys],
        });
      }
    }
    active.clear();
    return results;
  };
}

export function recordRowTrack(
  data: Storage.TableData,
  delta: Storage.Delta
): void {
  const tracks = g_tableTracks.get(data);
  if (!tracks) {
    return;
  }
  for (const track of tracks) {
    for (const key of delta.rows.keys()) {
      track.rowKeys.add(key);
    }
    for (const key of delta.removed) {
      track.rowKeys.add(key);
    }
  }
}
