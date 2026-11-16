/**
 * The standard reflected CRC-32 table, polynomial `0xEDB88320` — the one zlib, PNG and gzip use,
 * so a document can be checked by any tool at hand.
 */
const table = new Uint32Array(256)

for (let index = 0; index < 256; index++) {
  let value = index

  for (let round = 0; round < 8; round++)
    value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1

  table[index] = value
}

/**
 * CRC-32 (IEEE 802.3).
 * @param bytes Bytes to hash.
 * @param crc Running value, to continue a previous call.
 * @returns Unsigned 32-bit integer.
 */
export default function crc32(bytes: Uint8Array, crc = 0): number {
  crc = ~crc

  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ table[(crc ^ bytes[i]!) & 0xff]!

  return ~crc >>> 0
}
