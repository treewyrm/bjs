/** Format version written into every header. A reader refuses any other. */
export const VERSION = 1

/** Leading bytes of every document: `BJS`. */
export const MAGIC: readonly number[] = [0x42, 0x4a, 0x53]

/**
 * Value tags, one byte ahead of every value.
 *
 * The low half is the explicit tags; from `0x20` up, the tag carries its own small payload — a
 * count, a length or the value itself — so that the commonest short values cost a single byte.
 */
export enum Tag {
  Null = 0x00,
  False = 0x01,
  True = 0x02,
  Int8 = 0x03,
  Uint8 = 0x04,
  Int16 = 0x05,
  Uint16 = 0x06,
  Int32 = 0x07,
  Uint32 = 0x08,
  Float16 = 0x09,
  Float32 = 0x0a,
  Float64 = 0x0b,
  BigInt64 = 0x0c,
  BigUint64 = 0x0d,
  BigInt = 0x0e,
  String8 = 0x0f,
  String16 = 0x10,
  Array = 0x11,
  Record = 0x12,
  Binary = 0x13,
  Packed = 0x14,

  /** A string value already written, by its index in the string table. */
  StringRef = 0x15,

  /** `0x20`–`0x2f`: array of 0–15 items, count in the low nibble. */
  FixArray = 0x20,

  /** `0x30`–`0x3f`: record of 0–15 entries, count in the low nibble. */
  FixRecord = 0x30,

  /** `0x40`–`0x5f`: UTF-8 string of 0–31 bytes, length in the low five bits. */
  FixString = 0x40,

  /** `0x60`–`0x7f`: integer −32 to −1, the tag less `0x80`. */
  NegativeFixInt = 0x60,

  /** `0x80`–`0xff`: integer 0–127 in the low seven bits. */
  PositiveFixInt = 0x80,
}

/** Binary payload kind, the byte after a {@link Tag.Binary} or {@link Tag.Packed} tag. */
export enum Kind {
  ArrayBuffer = 0,
  DataView = 1,
  Int8 = 2,
  Uint8 = 3,
  Uint8Clamped = 4,
  Int16 = 5,
  Uint16 = 6,
  Int32 = 7,
  Uint32 = 8,
  BigInt64 = 9,
  BigUint64 = 10,
  Float16 = 11,
  Float32 = 12,
  Float64 = 13,
}

export type TypedArray =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | BigInt64Array
  | BigUint64Array
  | Float16Array
  | Float32Array
  | Float64Array

/** Raw bytes in any of the shapes the format stores. */
export type Binary = ArrayBufferLike | DataView | TypedArray

export type BJSValue = null | boolean | number | bigint | string | Binary | BJSArray | BJSRecord

export type BJSArray = BJSValue[]

/**
 * A record. `undefined` is accepted on write and skipped, as `JSON.stringify` skips it, so that an
 * object with optional fields can be written as it is.
 */
export type BJSRecord = { [key: string]: BJSValue | undefined }

/**
 * Compression filter for a binary payload. Lossless: both steps are undone exactly on read.
 *
 * The payload is treated as records of `stride` elements: a vertex of eight floats, a keyframe of
 * three quantized components, an RGBA pixel of four bytes. Both steps work on each element's
 * unsigned bit pattern, so they apply to floats as exactly as to integers.
 *
 * - `stride` — elements per record. Default 1.
 * - `delta` — replaces each element with its difference from the same element of the previous
 *   record, zigzag-encoded so that small steps either way are small numbers.
 * - `shuffle` — groups bytes by significance so that slowly varying high bytes sit together where
 *   deflate can find them: `'element'` groups byte *n* of every element, `'record'` byte *n* of
 *   every record, which also keeps each component of an interleaved record apart from the others.
 *
 * Interleaved vertices compress best with `{ stride, shuffle: 'record' }` and no delta; quantized
 * keyframes and index buffers with `{ stride, delta: true, shuffle: 'element' }`.
 */
export interface Filter {
  stride?: number
  delta?: boolean
  shuffle?: 'element' | 'record'
}

/** Key or index path from the root record to a value. */
export type Path = readonly (string | number)[]

/**
 * Per-payload compression choice.
 * - `undefined` — default: heuristic filter, only for payloads at least `minPackLength` long.
 * - `true` — heuristic filter regardless of size.
 * - `false` — store raw.
 * - a {@link Filter} — that filter regardless of size.
 *
 * Whatever the choice, a payload is stored packed only when that is strictly smaller.
 */
export type PackCallback = (value: Binary, path: Path) => Filter | boolean | undefined

export interface WriteOptions {
  /** `false` stores every payload raw; a function chooses per payload. Default `true`. */
  pack?: boolean | PackCallback

  /** Smallest payload, in bytes, the default policy tries to pack. Default 64. */
  minPackLength?: number
}

export interface ReadOptions {
  /** Deepest nesting of arrays and records accepted. Default 256. */
  maxDepth?: number
}
