import { getKind, getWidth, toBytes } from './binary.js'
import BufferView, { getVarintLength } from './bufferview.js'
import { deflate } from './compression.js'
import crc32 from './crc32.js'
import {
  applyFilter,
  encodeFilter,
  getFilter,
  type ResolvedFilter,
  resolveFilter,
} from './filter.js'
import { encodeString, MIN_SHARED_LENGTH } from './string.js'
import {
  type Binary,
  type BJSRecord,
  Kind,
  MAGIC,
  type PackCallback,
  Tag,
  VERSION,
  type WriteOptions,
} from './types.js'

/** Default {@link WriteOptions.minPackLength}: below it, deflate's own overhead rarely pays. */
const MIN_PACK_LENGTH = 64

/** Largest count a {@link Tag.FixArray} or {@link Tag.FixRecord} holds. */
const FIX_COUNT = 0x0f

/** Largest byte length a {@link Tag.FixString} holds. */
const FIX_LENGTH = 0x1f

/**
 * Largest magnitude, in bytes of two's complement, for which the variable {@link Tag.BigInt} beats
 * the fixed eight bytes of {@link Tag.BigInt64}: two bytes of tag and length plus six is eight.
 */
const BIGINT_LENGTH = 6

const MIN_INT64 = -(2n ** 63n)
const MAX_UINT64 = 2n ** 64n - 1n

/** A payload whose bytes are not known until its compression settles, and where they go. */
interface Insertion {
  offset: number
  bytes: Promise<Uint8Array>
}

/** Whether a value is skipped in a record and written as `null` in an array, as JSON does. */
const isSkipped = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

/**
 * Whether an object is stored as a record: a plain object only. Anything with a prototype of its
 * own — a `Date`, a `Map`, a class instance — would not read back as what it was, so it is
 * refused rather than flattened into its fields.
 */
export function isRecord(value: unknown): value is BJSRecord {
  if (typeof value !== 'object' || value === null) return false

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Human-readable path, for error messages: `$.mesh.groups[2]`. */
const formatPath = (path: readonly (string | number)[]): string =>
  path.reduce<string>((text, key) => text + (typeof key === 'number' ? `[${key}]` : `.${key}`), '$')

const writeRaw = (view: BufferView, kind: Kind, bytes: Uint8Array): BufferView =>
  view.writeUint8(Tag.Binary).writeUint8(kind).writeVarint(bytes.byteLength).writeBytes(bytes)

/**
 * Encodes a payload packed, or raw if packing did not make it smaller.
 *
 * The filter runs before the first `await`, so it copies the caller's bytes synchronously; only
 * the raw fallback reads them after compression settles.
 */
async function pack(kind: Kind, bytes: Uint8Array, filter: ResolvedFilter): Promise<Uint8Array> {
  const packed = await deflate(applyFilter(bytes, getWidth(kind), filter))
  const { byteLength } = bytes

  const packedSize =
    3 +
    getVarintLength(filter.stride) +
    getVarintLength(byteLength) +
    getVarintLength(packed.byteLength) +
    packed.byteLength
  const rawSize = 2 + getVarintLength(byteLength) + byteLength

  if (packedSize >= rawSize) return writeRaw(BufferView.allocate(rawSize), kind, bytes).bytes

  return BufferView.allocate(packedSize)
    .writeUint8(Tag.Packed)
    .writeUint8(kind)
    .writeUint8(encodeFilter(filter))
    .writeVarint(filter.stride)
    .writeVarint(byteLength)
    .writeVarint(packed.byteLength)
    .writeBytes(packed).bytes
}

/**
 * One synchronous pass over the tree. Keys are numbered in the order they are first met, and every
 * payload chosen for packing is left as a hole in the body, with its compression already running.
 */
class Writer {
  readonly view = BufferView.allocate(1024)
  readonly keys = new Map<string, number>()
  readonly insertions: Insertion[] = []

  /** First table index of every string value written inline, for {@link Tag.StringRef}. */
  readonly strings = new Map<string, number>()

  /** Entries in the reader's string table so far: every inline string of the shared length. */
  stringCount = 0

  /** Path to the value being written. */
  readonly path: (string | number)[] = []

  /** Containers being written, to catch a cycle before it overflows the stack. */
  readonly stack = new Set<object>()

  constructor(
    readonly pack: boolean | PackCallback,
    readonly minPackLength: number,
  ) {}

  write(value: unknown): void {
    const { view } = this

    switch (typeof value) {
      case 'boolean':
        view.writeUint8(value ? Tag.True : Tag.False)
        break
      case 'number':
        this.writeNumber(value)
        break
      case 'bigint':
        this.writeBigInt(value)
        break
      case 'string':
        this.writeString(value)
        break
      case 'object':
        if (value === null) view.writeUint8(Tag.Null)
        else this.writeObject(value)
        break
      default:
        view.writeUint8(Tag.Null)
    }
  }

  /**
   * Integers take the smallest integer tag that holds them. Everything else — fractions, integers
   * past 32 bits, −0, NaN and the infinities — takes the narrowest float that holds it exactly,
   * which keeps `0.5` to three bytes and `2 ** 40` to five.
   */
  writeNumber(value: number): void {
    const { view } = this

    if (Number.isInteger(value) && !Object.is(value, -0)) {
      if (value >= 0) {
        if (value <= 0x7f) return void view.writeUint8(Tag.PositiveFixInt + value)
        if (value <= 0xff) return void view.writeUint8(Tag.Uint8).writeUint8(value)
        if (value <= 0xffff) return void view.writeUint8(Tag.Uint16).writeUint16(value)
        if (value <= 0xffffffff) return void view.writeUint8(Tag.Uint32).writeUint32(value)
      } else {
        if (value >= -0x20) return void view.writeUint8(0x80 + value)
        if (value >= -0x80) return void view.writeUint8(Tag.Int8).writeInt8(value)
        if (value >= -0x8000) return void view.writeUint8(Tag.Int16).writeInt16(value)
        if (value >= -0x80000000) return void view.writeUint8(Tag.Int32).writeInt32(value)
      }
    }

    if (Object.is(Math.f16round(value), value)) view.writeUint8(Tag.Float16).writeFloat16(value)
    else if (Object.is(Math.fround(value), value)) view.writeUint8(Tag.Float32).writeFloat32(value)
    else view.writeUint8(Tag.Float64).writeFloat64(value)
  }

  /** Small bigints as minimal two's complement bytes, then the fixed 64-bit tags, then bytes again. */
  writeBigInt(value: bigint): void {
    const { view } = this

    // Bits of magnitude plus one of sign. A negative value has the magnitude of `-value - 1`.
    const bits = (value < 0n ? -value - 1n : value).toString(2).length + 1
    const length = Math.ceil(bits / 8)

    if (length > BIGINT_LENGTH) {
      if (value >= MIN_INT64 && value <= -MIN_INT64 - 1n)
        return void view.writeUint8(Tag.BigInt64).writeBigInt64(value)
      if (value >= 0n && value <= MAX_UINT64)
        return void view.writeUint8(Tag.BigUint64).writeBigUint64(value)
    }

    view.writeUint8(Tag.BigInt).writeVarint(length)

    for (let rest = BigInt.asUintN(length * 8, value), i = 0; i < length; i++, rest >>= 8n)
      view.writeUint8(Number(rest & 0xffn))
  }

  /**
   * Writes a string inline, or as a reference to an earlier copy when that is strictly shorter.
   *
   * The reader numbers every inline string of {@link MIN_SHARED_LENGTH} bytes or more as it meets
   * it, and so this counts every one it writes — a string written inline twice, because its first
   * index had grown too long to be worth referring to, takes a second number too.
   */
  writeString(value: string): void {
    const { view } = this
    const { bytes, length, utf16 } = encodeString(value)
    const index = this.strings.get(value)

    const size =
      1 + (!utf16 && length <= FIX_LENGTH ? 0 : getVarintLength(length)) + bytes.byteLength

    if (index !== undefined && 1 + getVarintLength(index) < size)
      return void view.writeUint8(Tag.StringRef).writeVarint(index)

    if (utf16) view.writeUint8(Tag.String16).writeVarint(length)
    else if (length <= FIX_LENGTH) view.writeUint8(Tag.FixString + length)
    else view.writeUint8(Tag.String8).writeVarint(length)

    view.writeBytes(bytes)

    if (bytes.byteLength < MIN_SHARED_LENGTH) return
    if (index === undefined) this.strings.set(value, this.stringCount)
    this.stringCount++
  }

  writeObject(value: object): void {
    if (this.stack.has(value)) throw new TypeError(`Circular reference at ${formatPath(this.path)}`)

    const kind = getKind(value)
    if (kind !== undefined) return this.writeBinary(value as Binary, kind)

    if (!Array.isArray(value) && !isRecord(value))
      throw new TypeError(
        `Cannot store ${value.constructor?.name ?? 'object'} at ${formatPath(this.path)}: only plain objects, arrays and binary values are records`,
      )

    this.stack.add(value)

    if (Array.isArray(value)) this.writeArray(value)
    else this.writeRecord(value)

    this.stack.delete(value)
  }

  writeCount(count: number, fix: Tag, tag: Tag): void {
    if (count <= FIX_COUNT) this.view.writeUint8(fix + count)
    else this.view.writeUint8(tag).writeVarint(count)
  }

  writeArray(value: readonly unknown[]): void {
    this.writeCount(value.length, Tag.FixArray, Tag.Array)

    for (let index = 0; index < value.length; index++) {
      this.path.push(index)
      this.write(value[index])
      this.path.pop()
    }
  }

  writeRecord(value: BJSRecord): void {
    const keys = Object.keys(value).filter((key) => !isSkipped(value[key]))

    this.writeCount(keys.length, Tag.FixRecord, Tag.Record)

    for (const key of keys) {
      let index = this.keys.get(key)
      if (index === undefined) this.keys.set(key, (index = this.keys.size))

      this.view.writeVarint(index)
      this.path.push(key)
      this.write(value[key])
      this.path.pop()
    }
  }

  writeBinary(value: Binary, kind: Kind): void {
    const bytes = toBytes(value)
    const filter = this.getFilter(value, kind, bytes.byteLength)

    if (filter === undefined) {
      writeRaw(this.view, kind, bytes)
      return
    }

    const insertion = { offset: this.view.offset, bytes: pack(kind, bytes, filter) }

    // Marks the rejection handled, so a throw later in this pass does not also report it unhandled.
    insertion.bytes.catch(() => {})
    this.insertions.push(insertion)
  }

  /** Filter to pack a payload with, or `undefined` to store it raw. See {@link PackCallback}. */
  getFilter(value: Binary, kind: Kind, byteLength: number): ResolvedFilter | undefined {
    const { pack, minPackLength } = this
    if (pack === false) return

    const choice = typeof pack === 'function' ? pack(value, [...this.path]) : undefined
    if (choice === false) return
    if (choice === undefined && byteLength < minPackLength) return

    // Resolved here so that a bad filter throws at its path, not from inside the compression.
    return resolveFilter(
      typeof choice === 'object' ? choice : getFilter(kind),
      getWidth(kind),
      byteLength,
    )
  }
}

/**
 * Encodes a record as a BJS document.
 *
 * Asynchronous because compression is: the platform's deflate is a stream. Binary values must not
 * change until the returned promise settles.
 * @param record Root record.
 * @param options Compression policy.
 * @returns Document bytes.
 */
export default async function write(
  record: BJSRecord,
  options: WriteOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const { pack = true, minPackLength = MIN_PACK_LENGTH } = options

  if (!isRecord(record)) throw new TypeError('Root of a document must be a plain object')

  const writer = new Writer(pack, minPackLength)
  writer.write(record)

  const header = BufferView.allocate()
    .writeBytes(Uint8Array.from(MAGIC))
    .writeUint8(VERSION)
    .writeVarint(writer.keys.size)

  for (const key of writer.keys.keys()) {
    const { bytes, length, utf16 } = encodeString(key)
    header.writeVarint(length * 2 + (utf16 ? 1 : 0)).writeBytes(bytes)
  }

  const segments = await Promise.all(writer.insertions.map(({ bytes }) => bytes))
  const body = writer.view.bytes

  const result = new Uint8Array(
    header.byteLength +
      body.byteLength +
      segments.reduce((total, { byteLength }) => total + byteLength, 0) +
      Uint32Array.BYTES_PER_ELEMENT,
  )

  let offset = 0
  let start = 0

  const append = (bytes: Uint8Array) => {
    result.set(bytes, offset)
    offset += bytes.byteLength
  }

  append(header.bytes)

  writer.insertions.forEach(({ offset: end }, index) => {
    append(body.subarray(start, end))
    append(segments[index]!)
    start = end
  })

  append(body.subarray(start))

  new DataView(result.buffer).setUint32(offset, crc32(result.subarray(0, offset)), true)
  return result
}
