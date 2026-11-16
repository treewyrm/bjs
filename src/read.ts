import { fromBytes, getWidth, isKind } from './binary.js'
import BufferView from './bufferview.js'
import { inflate } from './compression.js'
import crc32 from './crc32.js'
import { decodeFilter, resolveFilter, revertFilter } from './filter.js'
import { decodeUTF16, decodeUTF8, MIN_SHARED_LENGTH } from './string.js'
import {
  type Binary,
  type BJSRecord,
  type BJSValue,
  Kind,
  MAGIC,
  type ReadOptions,
  Tag,
  VERSION,
} from './types.js'

/** Default {@link ReadOptions.maxDepth}. */
const MAX_DEPTH = 256

/** Header bytes before the dictionary: magic and version. */
const HEADER_LENGTH = MAGIC.length + 1

/** A packed payload still inflating, in the slot it will fill. */
class Pending {
  constructor(readonly value: Promise<Binary>) {}
}

/**
 * Sets a record entry. `__proto__` is defined rather than assigned, which would replace the
 * prototype instead of adding a key — a document must not be able to do that to its reader.
 */
function assign(record: BJSRecord, key: string, value: BJSValue): void {
  if (key === '__proto__')
    Object.defineProperty(record, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  else record[key] = value
}

/**
 * One synchronous pass over the body. A packed payload starts inflating where it is met and leaves
 * a placeholder; {@link jobs} fill the placeholders in once they settle, so every payload inflates
 * in parallel behind a single `await`.
 */
class Reader {
  depth = 0
  readonly jobs: Promise<void>[] = []

  /** Every inline string value of {@link MIN_SHARED_LENGTH} bytes or more, in document order. */
  readonly strings: string[] = []

  constructor(
    readonly view: BufferView,
    readonly keys: readonly string[],
    readonly maxDepth: number,
  ) {}

  read(): BJSValue | Pending {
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
      case Tag.StringRef:
        return this.readStringRef()
      case Tag.Array:
        return this.readArray(view.readVarint())
      case Tag.Record:
        return this.readRecord(view.readVarint())
      case Tag.Binary:
        return this.readBinary()
      case Tag.Packed:
        return this.readPacked()
      default:
        throw new TypeError(`Unknown tag 0x${tag.toString(16)} at offset ${view.offset - 1}`)
    }
  }

  /** Decodes an inline string value and enters it in the string table if it is long enough. */
  readString(bytes: Uint8Array, utf16: boolean): string {
    const value = utf16 ? decodeUTF16(bytes) : decodeUTF8(bytes)
    if (bytes.byteLength >= MIN_SHARED_LENGTH) this.strings.push(value)
    return value
  }

  readStringRef(): string {
    const offset = this.view.offset
    const value = this.strings[this.view.readVarint()]
    if (value === undefined)
      throw new RangeError(`String reference out of range at offset ${offset}`)
    return value
  }

  /** Little-endian two's complement of the declared length. Zero bytes is zero. */
  readBigInt(): bigint {
    const bytes = this.view.readBytes(this.view.readVarint())
    let value = 0n

    for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!)

    return BigInt.asIntN(bytes.length * 8, value)
  }

  /** Resolves a slot now, or schedules it to be filled once its payload inflates. */
  settle(value: BJSValue | Pending, fill: (value: BJSValue) => void): BJSValue {
    if (!(value instanceof Pending)) return value

    const job = value.value.then(fill)

    // Marks the rejection handled, so a throw later in this pass does not also report it unhandled.
    job.catch(() => {})
    this.jobs.push(job)
    return null
  }

  enter(): void {
    if (++this.depth > this.maxDepth)
      throw new RangeError(`Nesting deeper than ${this.maxDepth} at offset ${this.view.offset}`)
  }

  readArray(count: number): BJSValue[] {
    this.enter()

    // Pushed one at a time rather than preallocated: the count is the document's word, and running
    // out of bytes stops a lie about it long before memory would.
    const result: BJSValue[] = []

    for (let index = 0; index < count; index++)
      result.push(this.settle(this.read(), (value) => void (result[index] = value)))

    this.depth--
    return result
  }

  readRecord(count: number): BJSRecord {
    this.enter()

    const result: BJSRecord = {}

    for (let index = 0; index < count; index++) {
      const offset = this.view.offset
      const key = this.keys[this.view.readVarint()]
      if (key === undefined) throw new RangeError(`Key index out of range at offset ${offset}`)

      assign(
        result,
        key,
        this.settle(this.read(), (value) => assign(result, key, value)),
      )
    }

    this.depth--
    return result
  }

  /** Reads a kind byte and a byte length, and checks the length is whole elements of the kind. */
  readLayout(): { kind: Kind; width: number } {
    const offset = this.view.offset
    const kind = this.view.readUint8()

    if (!isKind(kind)) throw new TypeError(`Unknown binary kind ${kind} at offset ${offset}`)

    return { kind, width: getWidth(kind) }
  }

  readBinary(): Binary {
    const { kind, width } = this.readLayout()
    const byteLength = this.view.readVarint()

    if (byteLength % width)
      throw new RangeError(`${Kind[kind]} payload of ${byteLength} bytes is not whole elements`)

    // A copy that owns its buffer: aligned for the typed array, and free of the document.
    return fromBytes(kind, this.view.readBytes(byteLength).slice())
  }

  readPacked(): Pending {
    const { view } = this
    const { kind, width } = this.readLayout()
    const flags = view.readUint8()
    const filter = decodeFilter(flags, view.readVarint())
    const byteLength = view.readVarint()
    const packed = view.readBytes(view.readVarint())

    if (byteLength % width)
      throw new RangeError(`${Kind[kind]} payload of ${byteLength} bytes is not whole elements`)

    // The writer's checks, so that a document the writer could not have produced is refused here.
    resolveFilter(filter, width, byteLength)

    return new Pending(
      inflate(packed, byteLength).then((bytes) =>
        fromBytes(kind, revertFilter(bytes, width, filter)),
      ),
    )
  }
}

/**
 * Decodes a BJS document.
 *
 * The checksum is verified before anything is parsed, so a damaged document fails as one, not as
 * whatever its first damaged byte happens to look like.
 *
 * Throws `TypeError` for bytes that are not a valid document (wrong magic, checksum mismatch,
 * unknown tag or kind, malformed UTF-8, a root that is not a record) and `RangeError` for values out
 * of bounds (truncation, unsupported version, key index, nesting depth, payload length).
 * @param source Document bytes. Not retained: every value read is a copy.
 * @param options Limits.
 * @returns Root record.
 */
export default async function read(
  source: ArrayBufferLike | ArrayBufferView,
  options: ReadOptions = {},
): Promise<BJSRecord> {
  const { maxDepth = MAX_DEPTH } = options

  const bytes = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source)

  const end = bytes.byteLength - Uint32Array.BYTES_PER_ELEMENT

  if (end < HEADER_LENGTH || MAGIC.some((byte, index) => bytes[index] !== byte))
    throw new TypeError('Not a BJS document')

  if (bytes[MAGIC.length] !== VERSION)
    throw new RangeError(`Unsupported BJS version ${bytes[MAGIC.length]}`)

  const checksum = new DataView(bytes.buffer, bytes.byteOffset + end).getUint32(0, true)
  if (crc32(bytes.subarray(0, end)) !== checksum)
    throw new TypeError('Checksum mismatch: the document is damaged')

  const view = BufferView.from(bytes.subarray(0, end))
  view.offset = HEADER_LENGTH

  const keys: string[] = []

  for (let count = view.readVarint(); count > 0; count--) {
    const header = view.readVarint()
    const length = Math.floor(header / 2)

    keys.push(
      header % 2 ? decodeUTF16(view.readBytes(length * 2)) : decodeUTF8(view.readBytes(length)),
    )
  }

  const tag = view.bytes[view.offset]

  if (tag !== Tag.Record && (tag === undefined || tag < Tag.FixRecord || tag >= Tag.FixString))
    throw new TypeError('Root of a document must be a record')

  const reader = new Reader(view, keys, maxDepth)
  const root = reader.read() as BJSRecord

  if (view.byteRemain > 0) throw new RangeError(`${view.byteRemain} bytes after the root record`)

  await Promise.all(reader.jobs)
  return root
}
