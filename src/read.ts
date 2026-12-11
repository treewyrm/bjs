import { fromBytes, getKind, getWidth, isKind } from './binary.js'
import BufferView from './bufferview.js'
import { inflate } from './compression.js'
import crc32 from './crc32.js'
import { DICTIONARY, getDictionaryId, readKey } from './dictionary.js'
import { getExtensions } from './extension.js'
import { decodeFilter, isStrided, resolveFilter, revertFilter } from './filter.js'
import { assign } from './record.js'
import { decodeUTF16, decodeUTF8, MIN_SHARED_LENGTH } from './string.js'
import { decodeStrings, MAX_SCALE } from './table.js'
import {
  type Binary,
  type BJSRecord,
  type BJSValue,
  Column,
  type Dictionary,
  type Extension,
  Kind,
  MAGIC,
  Method,
  type ReadOptions,
  Tag,
  VERSION,
} from './types.js'

/** Default {@link ReadOptions.maxDepth}. */
const MAX_DEPTH = 256

/** Header bytes before the blocks: magic, version and flags. */
const HEADER_LENGTH = MAGIC.length + 2

/** A block's decoded bytes, and whether they are a fresh buffer of their own. */
interface Decoded {
  bytes: Uint8Array
  owned: boolean
}

/** Kinds a {@link Column.Number} holds. */
const NUMBERS: ReadonlySet<Kind> = new Set([
  Kind.Int8,
  Kind.Uint8,
  Kind.Int16,
  Kind.Uint16,
  Kind.Int32,
  Kind.Uint32,
  Kind.BigInt64,
  Kind.BigUint64,
  Kind.Float16,
  Kind.Float32,
  Kind.Float64,
])

/** Kinds a {@link Column.Decimal} holds. */
const INTEGERS: ReadonlySet<Kind> = new Set([
  Kind.Int8,
  Kind.Uint8,
  Kind.Int16,
  Kind.Uint16,
  Kind.Int32,
  Kind.Uint32,
  Kind.BigInt64,
  Kind.BigUint64,
])

/** Kinds a {@link Column.BigInt} holds. */
const BIGINTS: ReadonlySet<Kind> = new Set([Kind.BigInt64, Kind.BigUint64])

/** Kinds of string lengths and dictionary indices. */
const UNSIGNED: ReadonlySet<Kind> = new Set([Kind.Uint8, Kind.Uint16, Kind.Uint32])

/** Kinds of a {@link Column.Boolean} and of string bytes. */
const BYTES: ReadonlySet<Kind> = new Set([Kind.Uint8])

/**
 * Numbers of a 64-bit integer column, each checked to be a safe integer: a number column reads
 * back as numbers, and one past 2^53 would come back as another.
 */
function toSafeNumbers(values: BigInt64Array | BigUint64Array): Float64Array {
  const result = new Float64Array(values.length)

  for (let i = 0; i < values.length; i++) {
    const value = values[i]!

    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
      throw new RangeError(`Number column holds ${value}, past a safe integer`)

    result[i] = Number(value)
  }

  return result
}

/**
 * Reads a block header and starts decoding its bytes. Both declared lengths are bounded before
 * anything is allocated: a stored length by the bytes that remain, an inflated one by what
 * deflate could make of them.
 */
function readBlock(view: BufferView): Promise<Decoded> {
  const offset = view.offset
  const method = view.readUint8()
  const byteLength = view.readVarint()

  switch (method) {
    case Method.Stored:
      return Promise.resolve({ bytes: view.readBytes(byteLength), owned: false })
    case Method.Deflate: {
      const packed = view.readBytes(view.readVarint())
      return inflate(packed, byteLength).then((bytes) => ({ bytes, owned: true }))
    }
    default:
      throw new TypeError(`Unknown block method ${method} at offset ${offset}`)
  }
}

/**
 * Reads the payload table and decodes every payload out of the data blocks. Payloads lie back to
 * back in each block in table order, and must fill it: a block with bytes no payload claims is as
 * malformed as a payload that runs past its block.
 */
function readPayloads(view: BufferView, blocks: readonly Decoded[]): Binary[] {
  const offsets = blocks.map(() => 0)
  const payloads: Binary[] = []

  for (let count = view.readVarint(); count > 0; count--) {
    const offset = view.offset
    const kind = view.readUint8()

    if (!isKind(kind)) throw new TypeError(`Unknown binary kind ${kind} at offset ${offset}`)

    const flags = view.readUint8()
    const filter = decodeFilter(flags, isStrided(flags) ? view.readVarint() : 1)
    const number = view.readVarint()
    const byteLength = view.readVarint()
    const width = getWidth(kind)
    const block = blocks[number]

    if (block === undefined)
      throw new RangeError(`Block ${number} out of range at offset ${offset}`)

    if (byteLength % width)
      throw new RangeError(`${Kind[kind]} payload of ${byteLength} bytes is not whole elements`)

    // The writer's checks, so that a document the writer could not have produced is refused here.
    resolveFilter(filter, width, byteLength)

    const start = offsets[number]!
    if (byteLength > block.bytes.byteLength - start)
      throw new RangeError(`Payload at offset ${offset} runs past the end of block ${number}`)

    offsets[number] = start + byteLength

    // Not when empty: two empty payloads of one empty block would share a buffer.
    const whole = byteLength > 0 && byteLength === block.bytes.byteLength
    let bytes = block.bytes.subarray(start, start + byteLength) as Uint8Array<ArrayBuffer>

    // A copy that owns its buffer, aligned for the typed array and free of the document, unless
    // the payload is a whole inflated block, which already is one. Not left to the filter: an
    // element shuffle of single bytes does nothing, and so copies nothing.
    if (!(whole && block.owned)) bytes = bytes.slice()

    payloads.push(fromBytes(kind, revertFilter(bytes, width, filter)))
  }

  offsets.forEach((offset, number) => {
    if (offset !== blocks[number]!.bytes.byteLength)
      throw new RangeError(`Block ${number} holds bytes no payload claims`)
  })

  return payloads
}

/**
 * One synchronous pass over the root value. Every payload is decoded by now, so a binary is a
 * lookup like a key or a string.
 */
class Reader {
  depth = 0

  /** Every inline string value of {@link MIN_SHARED_LENGTH} bytes or more, in document order. */
  readonly strings: string[]

  /**
   * Every array, record, map, set, date and extension value, in the order their tags are met.
   * An extension value's slot stays empty until it has been decoded.
   */
  readonly objects: (object | undefined)[] = []

  constructor(
    readonly view: BufferView,
    readonly keys: readonly string[],
    strings: readonly string[],
    readonly payloads: readonly Binary[],
    readonly extensions: ReadonlyMap<number, Extension>,
    readonly maxDepth: number,
    readonly version: number,
  ) {
    this.strings = [...strings]
  }

  read(): BJSValue {
    const { view } = this
    const tag = view.readUint8()

    if (tag >= Tag.PositiveFixInt) return tag - Tag.PositiveFixInt
    if (tag >= Tag.NegativeFixInt) return tag - 0x80
    if (tag >= Tag.FixString) return this.readString(view.readBytes(tag - Tag.FixString), false)
    if (tag >= Tag.FixRecord) return this.readRecord(tag - Tag.FixRecord)
    if (tag >= Tag.FixArray) return this.readArray(tag - Tag.FixArray)

    switch (tag) {
      case Tag.Null:
        return null
      case Tag.False:
        return false
      case Tag.True:
        return true
      case Tag.Int8:
        return view.readInt8()
      case Tag.Uint8:
        return view.readUint8()
      case Tag.Int16:
        return view.readInt16()
      case Tag.Uint16:
        return view.readUint16()
      case Tag.Int32:
        return view.readInt32()
      case Tag.Uint32:
        return view.readUint32()
      case Tag.Float16:
        return view.readFloat16()
      case Tag.Float32:
        return view.readFloat32()
      case Tag.Float64:
        return view.readFloat64()
      case Tag.BigInt64:
        return view.readBigInt64()
      case Tag.BigUint64:
        return view.readBigUint64()
      case Tag.BigInt:
        return this.readBigInt()
      case Tag.String8:
        return this.readString(view.readBytes(view.readVarint()), false)
      case Tag.String16:
        return this.readString(view.readBytes(view.readVarint() * 2), true)
      case Tag.Array:
        return this.readArray(view.readVarint())
      case Tag.Record:
        return this.readRecord(view.readVarint())
      case Tag.Binary:
        return this.readIndex(this.payloads, 'Payload')
      case Tag.Ref:
        return this.readRef()
      case Tag.StringRef:
        return this.readIndex(this.strings, 'String reference')
      case Tag.Date:
        return this.readDate()
      case Tag.Map:
        return this.readMap(view.readVarint())
      case Tag.Set:
        return this.readSet(view.readVarint())
      case Tag.Extension:
        return this.readExtension()
      case Tag.Table:
        if (this.version > 1) return this.readTable()
      // falls through: version 1 has no tables
      default:
        throw new TypeError(`Unknown tag 0x${tag.toString(16)} at offset ${view.offset - 1}`)
    }
  }

  /** An entry of a table by its varint index. */
  readIndex<T>(table: readonly T[], name: string): T {
    const offset = this.view.offset
    const value = table[this.view.readVarint()]
    if (value === undefined) throw new RangeError(`${name} out of range at offset ${offset}`)
    return value
  }

  /** Decodes an inline string value and enters it in the string table if it is long enough. */
  readString(bytes: Uint8Array, utf16: boolean): string {
    const value = utf16 ? decodeUTF16(bytes) : decodeUTF8(bytes)
    if (bytes.byteLength >= MIN_SHARED_LENGTH) this.strings.push(value)
    return value
  }

  /** Little-endian two's complement of the declared length. Zero bytes is zero. */
  readBigInt(): bigint {
    const bytes = this.view.readBytes(this.view.readVarint())
    let value = 0n

    for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!)

    return BigInt.asIntN(bytes.length * 8, value)
  }

  /** An object already read. The writer never refers into an extension value it is still in. */
  readRef(): BJSValue {
    const offset = this.view.offset
    const index = this.view.readVarint()

    if (index >= this.objects.length)
      throw new RangeError(`Object reference out of range at offset ${offset}`)

    const value = this.objects[index]
    if (value === undefined)
      throw new TypeError(`Reference into an extension value from inside it at offset ${offset}`)

    return value as BJSValue
  }

  /**
   * Enters a value that can be referred to, refusing to nest past {@link maxDepth}, and numbers it
   * before its contents are read, as the writer does: that is what lets a cycle close.
   */
  enter<T extends object | undefined>(value: T): T {
    if (++this.depth > this.maxDepth)
      throw new RangeError(`Nesting deeper than ${this.maxDepth} at offset ${this.view.offset}`)

    this.objects.push(value)
    return value
  }

  // Containers are filled by pushing rather than preallocated: the count is the document's word,
  // and running out of bytes stops a lie about it long before memory would.

  readArray(count: number): BJSValue[] {
    const result = this.enter<BJSValue[]>([])

    for (let index = 0; index < count; index++) result.push(this.read())

    this.depth--
    return result
  }

  readRecord(count: number): BJSRecord {
    const result = this.enter<BJSRecord>({})

    for (let index = 0; index < count; index++)
      assign(result, this.readIndex(this.keys, 'Key'), this.read())

    this.depth--
    return result
  }

  readMap(count: number): Map<BJSValue, BJSValue> {
    const result = this.enter(new Map<BJSValue, BJSValue>())

    for (let index = 0; index < count; index++) result.set(this.read(), this.read())

    this.depth--
    return result
  }

  readSet(count: number): Set<BJSValue> {
    const result = this.enter(new Set<BJSValue>())

    for (let index = 0; index < count; index++) result.add(this.read())

    this.depth--
    return result
  }

  readDate(): Date {
    const offset = this.view.offset
    const result = this.enter(new Date(NaN))
    const time = this.read()

    if (typeof time !== 'number') throw new TypeError(`Date at offset ${offset} is not a number`)

    result.setTime(time)
    this.depth--
    return result
  }

  /**
   * A column's payload, by its index, checked to be one of the kinds the column takes and, unless
   * `count` is left out, to hold that many elements.
   */
  readPart(kinds: ReadonlySet<Kind>, count?: number) {
    const offset = this.view.offset
    const value = this.readIndex(this.payloads, 'Payload')
    const kind = getKind(value as object)!

    if (!kinds.has(kind))
      throw new TypeError(`Table column at offset ${offset} cannot hold a ${Kind[kind]} payload`)

    const array = value as Exclude<Binary, ArrayBufferLike | DataView>

    if (count !== undefined && array.length !== count)
      throw new RangeError(
        `Table column at offset ${offset} holds ${array.length} cells, not ${count}`,
      )

    return array
  }

  /** Strings of a column: a payload of lengths and one of bytes. */
  readStrings(count?: number): string[] {
    const lengths = this.readPart(UNSIGNED, count)
    return decodeStrings(lengths as ArrayLike<number>, this.readPart(BYTES) as Uint8Array)
  }

  /**
   * A column's validity bitmap, one bit a row from the low bit of the first byte, set where the
   * cell is present. Bits past the last row must be clear, as the writer leaves them.
   * @returns The bitmap and how many cells it marks present.
   */
  readValidity(count: number): [bitmap: Uint8Array, present: number] {
    const offset = this.view.offset
    const bitmap = this.readPart(BYTES, Math.ceil(count / 8)) as Uint8Array
    let present = 0

    for (let i = 0; i < count; i++) present += (bitmap[i >> 3]! >> (i & 7)) & 1

    if (count & 7 && bitmap[count >> 3]! >> (count & 7))
      throw new TypeError(`Validity bitmap at offset ${offset} marks cells past the last row`)

    return [bitmap, present]
  }

  /**
   * Cells of one column, `count` of them. A nullable column's values hold only its present cells,
   * and the others read as `null`.
   */
  readColumn(count: number): ArrayLike<BJSValue> {
    const { view } = this
    const offset = view.offset
    const type = view.readUint8()
    const base = type & ~Column.Nullable

    if (base > Column.Dictionary)
      throw new TypeError(`Unknown table column type ${type} at offset ${offset}`)

    const scale = base === Column.Decimal ? view.readUint8() : 0

    if (base === Column.Decimal && (scale < 1 || scale > MAX_SCALE))
      throw new RangeError(`Decimal column at offset ${offset} has a scale of ${scale}`)

    if (!(type & Column.Nullable)) return this.readCells(base, count, scale, offset)

    const [bitmap, present] = this.readValidity(count)
    const cells = this.readCells(base, present, scale, offset)
    const result: BJSValue[] = []

    for (let i = 0, next = 0; i < count; i++)
      result.push((bitmap[i >> 3]! >> (i & 7)) & 1 ? cells[next++]! : null)

    return result
  }

  /** `count` cells of a column type, out of its payloads. */
  readCells(type: Column, count: number, scale: number, offset: number): ArrayLike<BJSValue> {
    switch (type) {
      case Column.Number: {
        const values = this.readPart(NUMBERS, count)
        return values instanceof BigInt64Array || values instanceof BigUint64Array
          ? toSafeNumbers(values)
          : (values as ArrayLike<number>)
      }
      case Column.Decimal: {
        const values = this.readPart(INTEGERS, count)
        const integers =
          values instanceof BigInt64Array || values instanceof BigUint64Array
            ? toSafeNumbers(values)
            : (values as ArrayLike<number>)

        // Divided, not multiplied by 10^-scale, which is not exact: the writer checked that this
        // very division gives back each value.
        const power = 10 ** scale
        return Float64Array.from(integers, (integer) => integer / power)
      }
      case Column.BigInt:
        return this.readPart(BIGINTS, count) as ArrayLike<bigint>
      case Column.Boolean: {
        const values = this.readPart(BYTES, count) as Uint8Array

        return Array.from(values, (value) => {
          if (value > 1) throw new TypeError(`Boolean column at offset ${offset} holds ${value}`)
          return value === 1
        })
      }
      case Column.String:
        return this.readStrings(count)
      default: {
        const strings = this.readStrings()
        const indices = this.readPart(UNSIGNED, count) as ArrayLike<number>

        return Array.from(indices, (index) => {
          const value = strings[index]
          if (value === undefined)
            throw new RangeError(`Dictionary index out of range at offset ${offset}`)
          return value
        })
      }
    }
  }

  /**
   * An array of records stored by column. The array takes its object index first and its rows the
   * ones after, before anything else is read, as the writer numbers them.
   *
   * Every column must hold exactly as many cells as the table has rows, or present cells as its
   * validity bitmap marks, and its payload's bytes
   * are bounded like any other's, so a row count is never taken on trust: rows are only made once
   * every column has been read, and a table without columns, which nothing would bound, is refused.
   */
  readTable(): BJSValue[] {
    const { view } = this
    const offset = view.offset
    const count = view.readVarint()
    const width = view.readVarint()

    if (width === 0) throw new TypeError(`Table at offset ${offset} has no columns`)

    const result = this.enter<BJSValue[]>([])

    if (count > 0 && this.depth >= this.maxDepth)
      throw new RangeError(`Nesting deeper than ${this.maxDepth} at offset ${offset}`)

    const keys: string[] = []
    const columns: ArrayLike<BJSValue>[] = []

    for (let column = 0; column < width; column++) {
      const key = this.readIndex(this.keys, 'Key')

      if (keys.includes(key))
        throw new TypeError(`Table at offset ${offset} has two columns ${JSON.stringify(key)}`)

      keys.push(key)
      columns.push(this.readColumn(count))
    }

    for (let row = 0; row < count; row++) {
      const record: BJSRecord = {}

      for (let column = 0; column < width; column++)
        assign(record, keys[column]!, columns[column]![row]!)

      this.objects.push(record)
      result.push(record)
    }

    this.depth--
    return result
  }

  /** Reserves the value's slot, reads what it encoded to, and decodes it into the slot. */
  readExtension(): BJSValue {
    const offset = this.view.offset
    const type = this.view.readVarint()
    const extension = this.extensions.get(type)

    if (extension === undefined)
      throw new TypeError(`Unknown extension type ${type} at offset ${offset}`)

    const index = this.objects.length
    this.enter(undefined)

    const value = extension.decode(this.read())

    this.objects[index] = value
    this.depth--
    return value as BJSValue
  }
}

/**
 * Decodes a BJS document.
 *
 * The checksum is verified before anything is parsed, so a damaged document fails as one, not as
 * whatever its first damaged byte happens to look like. Every block then inflates in parallel
 * behind one `await`, and the rest is synchronous.
 *
 * Throws `TypeError` for bytes that are not a valid document (wrong magic, checksum mismatch,
 * unknown tag, kind, method or extension, malformed UTF-8, a root that is not a record, another
 * dictionary) and `RangeError` for values out of bounds (truncation, unsupported version, an index
 * past its table, nesting depth, payload and block lengths).
 * @param source Document bytes. Not retained: every value read is a copy.
 * @param options Limits, extensions and preset dictionary.
 * @returns Root record.
 */
export default async function read(
  source: ArrayBufferLike | ArrayBufferView,
  options: ReadOptions = {},
): Promise<BJSRecord> {
  const { maxDepth = MAX_DEPTH, dictionary } = options
  const extensions = getExtensions(options.extensions ?? [])

  const bytes = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source)

  const end = bytes.byteLength - Uint32Array.BYTES_PER_ELEMENT

  if (end < HEADER_LENGTH || MAGIC.some((byte, index) => bytes[index] !== byte))
    throw new TypeError('Not a BJS document')

  // Version 1 is version 2 without tables: every version 1 document reads the same way.
  if (bytes[MAGIC.length]! < 1 || bytes[MAGIC.length]! > VERSION)
    throw new RangeError(`Unsupported BJS version ${bytes[MAGIC.length]}`)

  const checksum = new DataView(bytes.buffer, bytes.byteOffset + end).getUint32(0, true)
  if (crc32(bytes.subarray(0, end)) !== checksum)
    throw new TypeError('Checksum mismatch: the document is damaged')

  const view = BufferView.from(bytes.subarray(0, end))
  view.offset = MAGIC.length + 1

  const flags = view.readUint8()
  if (flags & ~DICTIONARY) throw new TypeError(`Unknown document flags 0x${flags.toString(16)}`)

  // A document that used no dictionary is read without one, whatever the caller holds.
  let preset: Dictionary = {}

  if (flags & DICTIONARY) {
    const id = view.readUint32()

    if (dictionary === undefined) throw new TypeError('The document was written with a dictionary')
    if (getDictionaryId(dictionary) !== id)
      throw new TypeError('The document was written with another dictionary')

    preset = dictionary
  }

  const pending: Promise<Decoded>[] = []

  do {
    const block = readBlock(view)

    // Marks the rejection handled, so a throw later in this walk does not also report it unhandled.
    block.catch(() => {})
    pending.push(block)
  } while (view.byteRemain > 0)

  const [structure, ...blocks] = await Promise.all(pending)
  const body = BufferView.from(structure!.bytes)

  const keys = [...(preset.keys ?? [])]
  for (let count = body.readVarint(); count > 0; count--) keys.push(readKey(body))

  const payloads = readPayloads(body, blocks)
  const tag = body.bytes[body.offset]

  if (tag !== Tag.Record && (tag === undefined || tag < Tag.FixRecord || tag >= Tag.FixString))
    throw new TypeError('Root of a document must be a record')

  const reader = new Reader(
    body,
    keys,
    preset.strings ?? [],
    payloads,
    extensions,
    maxDepth,
    bytes[MAGIC.length]!,
  )
  const root = reader.read() as BJSRecord

  if (body.byteRemain > 0) throw new RangeError(`${body.byteRemain} bytes after the root record`)

  return root
}
