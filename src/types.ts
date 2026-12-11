/**
 * Format version written into every header. A reader also accepts version 1, which is version 2
 * without {@link Tag.Table}, and refuses any other.
 */
export const VERSION = 2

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

  /** A binary value, by its index in the payload table. */
  Binary = 0x13,

  /** An object already written, by its index in the object table. */
  Ref = 0x14,

  /** A string value already written, by its index in the string table. */
  StringRef = 0x15,

  /** A `Date`: one number value, milliseconds since the epoch. */
  Date = 0x16,

  /** A `Map`: a count, then that many key and value pairs. */
  Map = 0x17,

  /** A `Set`: a count, then that many values. */
  Set = 0x18,

  /** A value of a registered {@link Extension}: its type, then the value it encodes to. */
  Extension = 0x19,

  /**
   * An array of records that share their keys, stored by column: a row count, then each column's
   * key, {@link Column} type and payloads. Reads back as the array of records.
   */
  Table = 0x1a,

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

/** How a block is stored. */
export enum Method {
  Stored = 0,

  /** Raw deflate, RFC 1951. */
  Deflate = 1,
}

/** Binary payload kind, the first byte of a payload descriptor. */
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

/** How a {@link Tag.Table} column stores its cells, the byte after its key. */
export enum Column {
  /** One payload of any integer or float kind; 64-bit kinds hold safe integers. */
  Number = 0,

  /**
   * A scale byte, then one payload of integers: each cell is the integer divided by ten to the
   * scale. Prices and measurements written with a few decimals compress as integers, where their
   * floats are noise below the last digit.
   */
  Decimal = 1,

  /** One payload of `BigInt64` or `BigUint64`. */
  BigInt = 2,

  /** One `Uint8` payload of 0 or 1. */
  Boolean = 3,

  /** UTF-8 byte lengths, then the strings' UTF-8 bytes back to back. */
  String = 4,

  /**
   * Lengths and bytes of the distinct strings, as for {@link String}, then each row's index
   * among them.
   */
  Dictionary = 5,

  /**
   * A flag on any type: the column may hold `null`. A validity bitmap payload comes first among
   * its payloads, one bit a row, and the type's own payloads hold only the cells it marks present.
   */
  Nullable = 0x80,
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

export type BJSValue =
  null | boolean | number | bigint | string | Binary | Date | BJSArray | BJSRecord | BJSMap | BJSSet

export type BJSArray = BJSValue[]

export type BJSMap = Map<BJSValue, BJSValue>

export type BJSSet = Set<BJSValue>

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

/** Key or index path from the root record to a value. A `Map` or `Set` entry is its position. */
export type Path = readonly (string | number)[]

/**
 * Per-payload compression choice.
 * - `undefined` or `true` — the default filter for the type, or with `search` its candidates.
 * - `false` — store raw.
 * - a {@link Filter} — that filter.
 * - a list of filters — try each and keep whichever compresses the payload smallest.
 *
 * It is asked once per payload: a binary value referenced again is the same payload.
 */
export type PackCallback = (
  value: Binary,
  path: Path,
) => Filter | readonly Filter[] | boolean | undefined

/**
 * A type the format does not know, stored as a value it does.
 *
 * `type` is the number written into the document; reader and writer must agree on it. `encode` may
 * return anything storable, other extension values included. A value is matched against
 * extensions after arrays and plain objects and before `Map`, `Set` and `Date`, so an extension can
 * take over those three.
 *
 * A reader calls `decode` once the encoded value has been read whole. A reference cycle back
 * through an extension value can therefore not be stored: the writer refuses it.
 */
export interface Extension<T extends object = object> {
  type: number
  is(value: object): value is T
  encode(value: T): unknown
  decode(value: BJSValue): T
}

/**
 * Keys and string values agreed on beforehand, so that a document using them carries an index
 * instead of the text. Worth it for many small messages of the same shape. Reader and writer must
 * hold the same one: a document records a checksum of it and is refused by any other.
 */
export interface Dictionary {
  keys?: readonly string[]
  strings?: readonly string[]
}

export interface WriteOptions {
  /** `false` stores every payload raw; a function chooses per payload. Default `true`. */
  pack?: boolean | PackCallback

  /**
   * Whether the default for a type tries several filters and keeps the smallest, rather than
   * taking a fixed one. Slower to write by a deflate per candidate. Default `false`.
   */
  search?: boolean

  /** Types to store beyond the built-in ones. */
  extensions?: readonly Extension<any>[]

  /** Preset keys and strings. */
  dictionary?: Dictionary

  /**
   * Whether an array of records that share their keys, holding only numbers, bigints, booleans
   * and strings, is stored by column. Its number columns are payloads, asked of `pack` at the
   * array's path and the column key. Default `true`.
   */
  tables?: boolean
}

export interface ReadOptions {
  /** Deepest nesting of arrays, records, maps, sets and extension values. Default 256. */
  maxDepth?: number

  /** Types to decode beyond the built-in ones: the writer's, by `type`. */
  extensions?: readonly Extension<any>[]

  /** The writer's preset keys and strings, if it used any. */
  dictionary?: Dictionary
}
