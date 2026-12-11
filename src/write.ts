import { getKind, getWidth, toBytes } from './binary.js'
import BufferView, { getVarintLength } from './bufferview.js'
import { deflate } from './compression.js'
import crc32 from './crc32.js'
import { DICTIONARY, getDictionaryId, writeKey } from './dictionary.js'
import { getExtensions } from './extension.js'
import {
  applyFilter,
  encodeFilter,
  getCandidates,
  getFilter,
  isStrided,
  type ResolvedFilter,
  resolveFilter,
} from './filter.js'
import { getKeys, isRecord } from './record.js'
import { encodeString, MIN_SHARED_LENGTH } from './string.js'
import { getTable, type TableColumn } from './table.js'
import {
  type Binary,
  type BJSRecord,
  Column,
  type Extension,
  type Filter,
  Kind,
  MAGIC,
  Method,
  Tag,
  VERSION,
  type WriteOptions,
} from './types.js'

/** Smallest block worth trying to deflate: below it, deflate's own overhead rarely pays. */
const MIN_DEFLATE_LENGTH = 64

/**
 * Payloads at least this long get a block of their own. Deflate looks back only 32 KB, so sharing
 * a block gains a large payload nothing, and a block of its own compresses in parallel.
 */
const SOLID_LENGTH = 0x8000

/** Largest block that smaller payloads share before another is started. */
const BLOCK_LENGTH = 0x100000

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

/** A binary value met in the document, and the filters it may be stored with. */
interface Payload {
  kind: Kind
  bytes: Uint8Array

  /** Candidates; with none, the payload is stored raw. */
  filters: ResolvedFilter[]
}

/** A payload ready to go into a block: the filter chosen for it and the bytes it filtered to. */
interface Prepared {
  kind: Kind
  filter: ResolvedFilter | undefined
  bytes: Uint8Array
}

/** Payloads sharing one block, in payload order. */
interface Block {
  deflate: boolean
  parts: Uint8Array[]
  byteLength: number
}

/** Human-readable path, for error messages: `$.mesh.groups[2]`. */
const formatPath = (path: readonly (string | number)[]): string =>
  path.reduce<string>((text, key) => text + (typeof key === 'number' ? `[${key}]` : `.${key}`), '$')

/** Concatenates parts, without copying a single one. */
function join(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!

  const result = new Uint8Array(parts.reduce((total, { byteLength }) => total + byteLength, 0))
  let offset = 0

  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }

  return result
}

/**
 * Chooses a filter for payloads that will be compressed together, and filters them. One filter is
 * taken as it is. Several are each tried on all the payloads joined, as they will be stored, and
 * the smallest result wins, the earliest on a tie.
 */
async function prepare(payloads: readonly Payload[]): Promise<Prepared[]> {
  const { kind, filters } = payloads[0]!
  const width = getWidth(kind)

  if (filters.length === 0) return payloads.map(({ bytes }) => ({ kind, filter: undefined, bytes }))

  const trials = filters.map((filter) =>
    payloads.map(({ bytes }) => ({ kind, filter, bytes: applyFilter(bytes, width, filter) })),
  )

  if (trials.length === 1) return trials[0]!

  const sizes = await Promise.all(
    trials.map(async (trial) => (await deflate(join(trial.map(({ bytes }) => bytes)))).byteLength),
  )
  return trials[sizes.indexOf(Math.min(...sizes))]!
}

/**
 * Prepares every payload. A large one is judged alone, since it is stored alone; small ones that
 * would share blocks are judged together, by kind and the filters they may take. That is both
 * the truer measure — a small payload alone is mostly deflate's overhead — and one deflate a
 * candidate rather than one a payload.
 */
async function prepareAll(payloads: readonly Payload[]): Promise<Prepared[]> {
  const result: Prepared[] = []
  const sets = new Map<string, number[]>()
  const jobs: Promise<void>[] = []

  const settle = (indices: readonly number[]) =>
    jobs.push(
      prepare(indices.map((index) => payloads[index]!)).then((prepared) =>
        prepared.forEach((value, at) => void (result[indices[at]!] = value)),
      ),
    )

  payloads.forEach(({ kind, bytes, filters }, index) => {
    if (filters.length < 2 || bytes.byteLength >= SOLID_LENGTH) return void settle([index])

    const key = `${kind}:${JSON.stringify(filters)}`
    const set = sets.get(key)

    if (set) set.push(index)
    else sets.set(key, [index])
  })

  sets.forEach(settle)
  await Promise.all(jobs)

  return result
}

/**
 * Sorts payloads into blocks and returns each payload's block number.
 *
 * Small payloads of the same kind and filter share a block, in document order: they are most
 * alike, and deflate finds what repeats between them. A thousand animation channels compress as
 * one stream rather than a thousand. Raw payloads share a stored block.
 */
function group(prepared: readonly Prepared[], blocks: Block[]): number[] {
  const open = new Map<string, number>()

  return prepared.map(({ kind, filter, bytes: { byteLength } }) => {
    const key = filter ? `${kind}:${encodeFilter(filter)}:${filter.stride}` : ''
    const shared = byteLength < SOLID_LENGTH
    let index = shared ? open.get(key) : undefined

    if (index !== undefined && filter && blocks[index]!.byteLength + byteLength > BLOCK_LENGTH)
      index = undefined

    if (index === undefined) {
      index = blocks.push({ deflate: filter !== undefined, parts: [], byteLength: 0 }) - 1
      if (shared) open.set(key, index)
    }

    blocks[index]!.byteLength += byteLength
    return index
  })
}

/** A block's header and bytes: deflated when asked and strictly smaller, stored otherwise. */
async function encodeBlock(bytes: Uint8Array, compress: boolean): Promise<Uint8Array> {
  const { byteLength } = bytes

  if (compress && byteLength >= MIN_DEFLATE_LENGTH) {
    const packed = await deflate(bytes)
    const storedLength = packed.byteLength

    if (getVarintLength(storedLength) + storedLength < byteLength)
      return BufferView.allocate(1 + getVarintLength(byteLength) + 8 + storedLength)
        .writeUint8(Method.Deflate)
        .writeVarint(byteLength)
        .writeVarint(storedLength)
        .writeBytes(packed).bytes
  }

  return BufferView.allocate(1 + getVarintLength(byteLength) + byteLength)
    .writeUint8(Method.Stored)
    .writeVarint(byteLength)
    .writeBytes(bytes).bytes
}

/**
 * One synchronous pass over the tree, into the structure: the root value with every binary
 * replaced by its payload index. Keys, string values and objects are numbered as they are first
 * met, and the reader numbers them the same way as it meets them.
 */
class Writer {
  readonly view = BufferView.allocate(1024)

  /** Index of every key, preset ones first. */
  readonly keys = new Map<string, number>()

  /** Keys this document adds to the preset ones, in index order. */
  readonly added: string[] = []

  /** Entries in the reader's key table so far, preset ones included. */
  keyCount: number

  /** First table index of every string value written inline, for {@link Tag.StringRef}. */
  readonly strings = new Map<string, number>()

  /** Entries in the reader's string table so far: preset strings, then every inline string of the shared length. */
  stringCount: number

  /** Index of every array, record, map, set, date and extension value, for {@link Tag.Ref}. */
  readonly objects = new Map<object, number>()

  /** Index of every binary value, in the payload table. */
  readonly binaries = new Map<Binary, number>()

  readonly payloads: Payload[] = []

  /** Extension values being written, which a reference cannot reach until they are decoded. */
  readonly extending = new Set<object>()

  /** Path to the value being written. */
  readonly path: (string | number)[] = []

  readonly extensions: readonly Extension[]

  constructor(readonly options: WriteOptions) {
    const { keys = [], strings = [] } = options.dictionary ?? {}

    keys.forEach((key, index) => this.keys.has(key) || this.keys.set(key, index))
    strings.forEach((value, index) => this.strings.has(value) || this.strings.set(value, index))

    this.keyCount = keys.length
    this.stringCount = strings.length
    this.extensions = [...getExtensions(options.extensions ?? []).values()]
  }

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

  /**
   * Writes an object, or a reference to it when it has been written before, which is what keeps
   * shared values shared and lets a cycle end. The index is taken before the contents are written,
   * as the reader takes it before it reads them.
   */
  writeObject(value: object): void {
    const kind = getKind(value)
    if (kind !== undefined) return this.writeBinary(value as Binary, kind)

    const index = this.objects.get(value)

    if (index !== undefined) {
      if (this.extending.has(value))
        throw new TypeError(
          `Circular reference through an extension value at ${formatPath(this.path)}`,
        )

      return void this.view.writeUint8(Tag.Ref).writeVarint(index)
    }

    this.objects.set(value, this.objects.size)

    if (Array.isArray(value)) return this.writeArray(value)
    if (isRecord(value)) return this.writeRecord(value)

    const extension = this.extensions.find((extension) => extension.is(value))
    if (extension) return this.writeExtension(value, extension)

    if (value instanceof Map) return this.writeMap(value)
    if (value instanceof Set) return this.writeSet(value)
    if (value instanceof Date) {
      this.view.writeUint8(Tag.Date)
      return this.writeNumber(value.getTime())
    }

    throw new TypeError(
      `Cannot store ${value.constructor?.name ?? 'object'} at ${formatPath(this.path)}: register an extension for it`,
    )
  }

  writeCount(count: number, fix: Tag, tag: Tag): void {
    if (count <= FIX_COUNT) this.view.writeUint8(fix + count)
    else this.view.writeUint8(tag).writeVarint(count)
  }

  /** Writes a value at a path, for error messages and the pack callback. */
  writeAt(key: string | number, value: unknown): void {
    this.path.push(key)
    this.write(value)
    this.path.pop()
  }

  writeArray(value: readonly unknown[]): void {
    const columns = this.options.tables === false ? undefined : getTable(value, this.objects)
    if (columns) return this.writeTable(value as readonly object[], columns)

    this.writeCount(value.length, Tag.FixArray, Tag.Array)

    for (let index = 0; index < value.length; index++) this.writeAt(index, value[index])
  }

  /** Index of a key, entering it in the dictionary the first time it is met. */
  getKeyIndex(key: string): number {
    let index = this.keys.get(key)

    if (index === undefined) {
      this.keys.set(key, (index = this.keyCount++))
      this.added.push(key)
    }

    return index
  }

  writeRecord(value: BJSRecord): void {
    const keys = getKeys(value)

    this.writeCount(keys.length, Tag.FixRecord, Tag.Record)

    for (const key of keys) {
      this.view.writeVarint(this.getKeyIndex(key))
      this.writeAt(key, value[key])
    }
  }

  /**
   * Writes an array of records by column. Its rows take the object indices after the array's, in
   * order, as the reader numbers them: a later reference to a row is a {@link Tag.Ref} as it would
   * be had the rows been written one by one.
   */
  writeTable(rows: readonly object[], columns: readonly TableColumn[]): void {
    const { view } = this

    for (const row of rows) this.objects.set(row, this.objects.size)

    view.writeUint8(Tag.Table).writeVarint(rows.length).writeVarint(columns.length)

    for (const { key, type, scale, parts } of columns) {
      view.writeVarint(this.getKeyIndex(key)).writeUint8(type)
      if ((type & ~Column.Nullable) === Column.Decimal) view.writeUint8(scale)

      this.path.push(key)

      for (const { value, filter, ask } of parts) {
        const kind = getKind(value)!
        const bytes = toBytes(value)
        const index = this.payloads.length

        this.payloads.push({
          kind,
          bytes,
          filters: this.getFilters(value, kind, bytes, filter, ask),
        })
        view.writeVarint(index)
      }

      this.path.pop()
    }
  }

  writeMap(value: ReadonlyMap<unknown, unknown>): void {
    this.view.writeUint8(Tag.Map).writeVarint(value.size)

    let index = 0
    for (const [key, entry] of value) {
      this.writeAt(index, key)
      this.writeAt(index++, entry)
    }
  }

  writeSet(value: ReadonlySet<unknown>): void {
    this.view.writeUint8(Tag.Set).writeVarint(value.size)

    let index = 0
    for (const entry of value) this.writeAt(index++, entry)
  }

  writeExtension(value: object, extension: Extension): void {
    this.view.writeUint8(Tag.Extension).writeVarint(extension.type)

    this.extending.add(value)
    this.write(extension.encode(value))
    this.extending.delete(value)
  }

  /** Writes a payload index, entering the payload in the table the first time it is met. */
  writeBinary(value: Binary, kind: Kind): void {
    let index = this.binaries.get(value)

    if (index === undefined) {
      const bytes = toBytes(value)

      index = this.payloads.push({ kind, bytes, filters: this.getFilters(value, kind, bytes) }) - 1
      this.binaries.set(value, index)
    }

    this.view.writeUint8(Tag.Binary).writeVarint(index)
  }

  /**
   * Filters a payload may be stored with; none for raw. See {@link PackCallback}.
   * @param fallback The filter without a choice or `search`: the kind's, or what a column knows.
   * @param ask Whether to ask `pack`, which a string column's parts are not.
   */
  getFilters(
    value: Binary,
    kind: Kind,
    { byteLength }: Uint8Array,
    fallback = getFilter(kind),
    ask = true,
  ): ResolvedFilter[] {
    const { pack = true, search = false } = this.options
    if (pack === false) return []

    const choice = ask && typeof pack === 'function' ? pack(value, [...this.path]) : undefined
    if (choice === false) return []

    const filters: readonly Filter[] =
      typeof choice === 'object'
        ? Array.isArray(choice)
          ? choice
          : [choice as Filter]
        : search
          ? getCandidates(kind)
          : [fallback]

    // Resolved here so that a bad filter throws at its path, not from inside the compression.
    return filters.map((filter) => resolveFilter(filter, getWidth(kind), byteLength))
  }
}

/**
 * Encodes a record as a BJS document.
 *
 * Asynchronous because compression is: the platform's deflate is a stream. Binary values must not
 * change until the returned promise settles.
 * @param record Root record: a plain object.
 * @param options Compression, extensions and preset dictionary.
 * @returns Document bytes.
 */
export default async function write(
  record: object,
  options: WriteOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isRecord(record)) throw new TypeError('Root of a document must be a plain object')

  const writer = new Writer(options)
  writer.write(record)

  const prepared = await prepareAll(writer.payloads)
  const blocks: Block[] = []
  const numbers = group(prepared, blocks)

  const structure = BufferView.allocate(writer.view.byteLength + 64)
  structure.writeVarint(writer.added.length)
  for (const key of writer.added) writeKey(structure, key)

  structure.writeVarint(prepared.length)

  prepared.forEach(({ kind, filter, bytes }, index) => {
    const flags = filter ? encodeFilter(filter) : 0

    structure.writeUint8(kind).writeUint8(flags)
    if (isStrided(flags)) structure.writeVarint(filter!.stride)
    structure.writeVarint(numbers[index]!).writeVarint(bytes.byteLength)
    blocks[numbers[index]!]!.parts.push(bytes)
  })

  structure.writeBytes(writer.view.bytes)

  const encoded = await Promise.all([
    encodeBlock(structure.bytes, true),
    ...blocks.map((block) => encodeBlock(join(block.parts), block.deflate)),
  ])

  const { dictionary } = options
  const header = BufferView.allocate()
    .writeBytes(Uint8Array.from(MAGIC))
    .writeUint8(VERSION)
    .writeUint8(dictionary ? DICTIONARY : 0)

  if (dictionary) header.writeUint32(getDictionaryId(dictionary))

  const parts = [header.bytes, ...encoded]
  const length = parts.reduce((total, { byteLength }) => total + byteLength, 0)
  const result = new Uint8Array(length + Uint32Array.BYTES_PER_ELEMENT)

  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }

  new DataView(result.buffer).setUint32(offset, crc32(result.subarray(0, offset)), true)
  return result
}
