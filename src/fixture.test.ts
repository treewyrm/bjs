/**
 * Helpers shared by the tests: a second, independent reading of the document layout over
 * `node:zlib`, and builders for hand-made documents. No tests of its own.
 */
import { crc32, inflateRawSync } from 'node:zlib'
import { Method } from './types.js'

/** Unsigned LEB128. */
export function varint(value: number): number[] {
  const bytes: number[] = []

  for (; value >= 0x80; value = Math.floor(value / 0x80)) bytes.push((value % 0x80) | 0x80)
  bytes.push(value)

  return bytes
}

/** Recomputes the checksum of tampered bytes, so the damage reaches the parser. */
export function reseal(bytes: Uint8Array): Uint8Array {
  const end = bytes.byteLength - 4

  new DataView(bytes.buffer, bytes.byteOffset).setUint32(end, crc32(bytes.subarray(0, end)), true)
  return bytes
}

/** Bytes followed by their checksum. */
export const seal = (...bytes: number[]): Uint8Array => reseal(Uint8Array.of(...bytes, 0, 0, 0, 0))

/** A stored block of bytes. */
export const stored = (bytes: readonly number[]): number[] => [
  Method.Stored,
  ...varint(bytes.length),
  ...bytes,
]

/** A deflated block of bytes. */
export function deflated(bytes: readonly number[], packed: Uint8Array): number[] {
  return [Method.Deflate, ...varint(bytes.length), ...varint(packed.byteLength), ...packed]
}

/** A document of no dictionary, a structure and data blocks, each a block's whole bytes. */
export const document = (...blocks: number[][]): Uint8Array =>
  seal(0x42, 0x4a, 0x53, 0x02, 0x00, ...blocks.flat())

/** A document whose structure is stored, followed by stored data blocks. */
export const plain = (structure: number[], ...blocks: number[][]): Uint8Array =>
  document(stored(structure), ...blocks.map(stored))

/** A structure of the one key `v` and no payloads, holding `{ v: … }` with the value given. */
export const holding = (...value: number[]): Uint8Array =>
  plain([0x01, 0x02, 0x76, 0x00, 0x31, 0x00, ...value])

export interface Parsed {
  flags: number
  dictionary?: number
  blocks: { method: Method; bytes: number[] }[]
}

/** Splits a document into its blocks, inflating the deflated ones. */
export function parse(bytes: Uint8Array): Parsed {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.byteLength - 4
  const flags = bytes[4]!
  const result: Parsed = { flags, blocks: [] }
  let offset = 5

  const readVarint = () => {
    let value = 0

    for (let scale = 1; ; scale *= 0x80) {
      const byte = bytes[offset++]!
      value += (byte & 0x7f) * scale
      if (byte < 0x80) return value
    }
  }

  if (flags & 1) {
    result.dictionary = view.getUint32(offset, true)
    offset += 4
  }

  while (offset < end) {
    const method = bytes[offset++] as Method
    const byteLength = readVarint()
    const storedLength = method === Method.Deflate ? readVarint() : byteLength
    const data = bytes.subarray(offset, (offset += storedLength))

    result.blocks.push({ method, bytes: [...(method ? inflateRawSync(data) : data)] })
  }

  return result
}

/** The decoded structure of a document. */
export const structure = (bytes: Uint8Array): number[] => parse(bytes).blocks[0]!.bytes
