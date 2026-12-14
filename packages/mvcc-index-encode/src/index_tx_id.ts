const TWO_POW_32 = 0x100000000;

export const INDEX_TX_ID_BYTES = 12;

export function indexTxId(
  txId: number | bigint,
  changeOrdinal: number
): Buffer {
  const out = Buffer.allocUnsafe(INDEX_TX_ID_BYTES);
  writeIndexTxId(out, 0, txId, changeOrdinal);
  return out;
}

export function writeIndexTxId(
  buf: Buffer,
  at: number,
  txId: number | bigint,
  changeOrdinal: number
): number {
  if (typeof txId === 'number') {
    buf.writeUInt32BE(Math.floor(txId / TWO_POW_32), at);
    buf.writeUInt32BE(txId % TWO_POW_32, at + 4);
  } else {
    buf.writeBigUInt64BE(txId, at);
  }
  buf.writeUInt32BE(changeOrdinal, at + 8);
  return at + INDEX_TX_ID_BYTES;
}
