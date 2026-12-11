import { getKeys, isRecord } from './record.js'
import { decodeUTF8 } from './string.js'
import { Column, type Filter, type TypedArray } from './types.js'

/**
 * Fewest rows stored by column. Below it the payload descriptors, a few bytes each, cost more than
 * the keys and tags the rows would repeat.
 */
export const MIN_TABLE_ROWS = 8

/** Largest {@link Column.Decimal} scale: 10 to it is still an exact double. */
export const MAX_SCALE = 15

const encoder = new TextEncoder()

/** One payload of a column, and the filter it takes by default. */
export interface Part {
  value: TypedArray
  filter: Filter

  /**
   * Whether the `pack` callback is asked for this payload. Only for the values of number
   * columns: the parts of a string column are the format's business, not the caller's.
   */
  ask: boolean
}

export interface TableColumn {
  key: string

  /** Its {@link Column} type, with {@link Column.Nullable} when it holds `null`. */
  type: number

  /** Decimal places of a {@link Column.Decimal}, 0 otherwise. */
  scale: number
  parts: Part[]
}

/** Bits of a non-negative number's magnitude. */
const getBits = (value: number): number =>
  value < 0x100000000 ? 32 - Math.clz32(value) : Math.floor(Math.log2(value)) + 1

/**
 * Whether a column of integers walks: ids, timestamps and sorted values, whose differences from
 * one row to the next take clearly fewer bits than the values themselves. Delta shrinks those
 * to almost nothing, and costs about a tenth on values that do not walk, so it has to win by a
 * margin, here a quarter.
 */
function isWalking(values: ArrayLike<number>): boolean {
  let plain = 0
  let delta = 0

  for (let i = 0; i < values.length; i++) {
    const value = values[i]!
    plain += getBits(value < 0 ? -2 * value : value)

    if (i > 0) {
      const step = value - values[i - 1]!
      delta += getBits(step < 0 ? -2 * step - 1 : 2 * step)
    }
  }

  return delta * 4 < plain * 3
}

/** Default filter of an integer payload: shuffle when wider than a byte, delta when it walks. */
function getIntegerFilter(width: number, values: ArrayLike<number>): Filter {
  const delta = isWalking(values)
  if (width === 1) return delta ? { delta } : {}
  return delta ? { delta, shuffle: 'element' } : { shuffle: 'element' }
}

/** Smallest and largest of numbers. A loop: spreading a million rows into `Math.min` overflows. */
function getRange(values: readonly number[]): [min: number, max: number] {
  let min = Infinity
  let max = -Infinity

  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }

  return [min, max]
}

/** Narrowest unsigned array holding every value up to `max`. */
function toUnsigned(values: ArrayLike<number>, max: number): TypedArray {
  if (max <= 0xff) return Uint8Array.from(values)
  if (max <= 0xffff) return Uint16Array.from(values)
  return Uint32Array.from(values)
}

/** Narrowest integer array holding every value from `min` to `max`, all safe integers. */
function toIntegers(values: readonly number[], min: number, max: number): TypedArray {
  if (min >= 0 && max <= 0xffffffff) return toUnsigned(values, max)
  if (min >= -0x80 && max <= 0x7f) return Int8Array.from(values)
  if (min >= -0x8000 && max <= 0x7fff) return Int16Array.from(values)
  if (min >= -0x80000000 && max <= 0x7fffffff) return Int32Array.from(values)
  return BigInt64Array.from(values, BigInt)
}

/** An integer column part, with its default filter. */
function getIntegerPart(values: readonly number[], min: number, max: number): Part {
  const value = toIntegers(values, min, max)
  return { value, filter: getIntegerFilter(value.BYTES_PER_ELEMENT, values), ask: true }
}

/**
 * The fewest decimal places that hold every value exactly, if there are any up to
 * {@link MAX_SCALE}. Exactly means that the reader's division gives back the very same double,
 * which is checked rather than assumed, against the integer as an array stores it: −0 never
 * passes, so it stays a float.
 */
function getScale(values: readonly number[]): number | undefined {
  next: for (let scale = 1; scale <= MAX_SCALE; scale++) {
    const power = 10 ** scale

    for (const value of values) {
      // Plus zero, since an integer array stores −0 as 0, and the reader divides what is stored.
      const integer = Math.round(value * power) + 0
      if (!Number.isSafeInteger(integer) || !Object.is(integer / power, value)) continue next
    }

    return scale
  }

  return undefined
}

/**
 * A number column: integers as the narrowest integer kind, values of a few decimals as
 * {@link Column.Decimal}, anything else as the narrowest float that holds every value exactly.
 */
function getNumberColumn(key: string, values: readonly number[]): TableColumn {
  if (values.every((value) => Number.isSafeInteger(value) && !Object.is(value, -0)))
    return {
      key,
      type: Column.Number,
      scale: 0,
      parts: [getIntegerPart(values, ...getRange(values))],
    }

  const scale = getScale(values)

  if (scale !== undefined) {
    const power = 10 ** scale
    const scaled = values.map((value) => Math.round(value * power))

    return {
      key,
      type: Column.Decimal,
      scale,
      parts: [getIntegerPart(scaled, ...getRange(scaled))],
    }
  }

  const value = values.every((value) => Object.is(Math.f16round(value), value))
    ? Float16Array.from(values)
    : values.every((value) => Object.is(Math.fround(value), value))
      ? Float32Array.from(values)
      : Float64Array.from(values)

  return {
    key,
    type: Column.Number,
    scale: 0,
    parts: [{ value, filter: { shuffle: 'element' }, ask: true }],
  }
}

/** A bigint column, if every value fits in 64 bits, signed or unsigned. */
function getBigIntColumn(key: string, values: readonly bigint[]): TableColumn | undefined {
  let min = 0n
  let max = 0n

  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }

  const value =
    min >= -(2n ** 63n) && max < 2n ** 63n
      ? BigInt64Array.from(values)
      : min >= 0n && max < 2n ** 64n
        ? BigUint64Array.from(values)
        : undefined

  if (value === undefined) return undefined

  const filter = getIntegerFilter(8, values.map(Number))
  return { key, type: Column.BigInt, scale: 0, parts: [{ value, filter, ask: true }] }
}

/** UTF-8 byte length of a well-formed string, without encoding it. */
function getUTF8Length(value: string): number {
  let length = 0

  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i)

    if (unit < 0x80) length += 1
    else if (unit < 0x800) length += 2
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      // A high surrogate, always followed by its low one in a well-formed string: four bytes.
      length += 4
      i++
    } else length += 3
  }

  return length
}

/** Lengths and bytes of strings, the two parts {@link Column.String} and the dictionary store. */
function getStringParts(values: readonly string[]): Part[] {
  const lengths = values.map(getUTF8Length)
  const value = toUnsigned(lengths, getRange(lengths)[1])
  const filter: Filter = value.BYTES_PER_ELEMENT > 1 ? { shuffle: 'element' } : {}

  return [
    { value, filter, ask: false },
    { value: encoder.encode(values.join('')), filter: {}, ask: false },
  ]
}

/**
 * A string column. Values repeated enough, under half as many distinct as rows, are a
 * {@link Column.Dictionary}: each distinct string once, and an index a row. Mostly unique values,
 * names and identifiers, are stored as they are, where an index would only add to them.
 *
 * UTF-8 only, so a string with a lone surrogate, which UTF-8 cannot carry, keeps the column out.
 */
function getStringColumn(key: string, values: readonly string[]): TableColumn | undefined {
  const distinct = new Map<string, number>()
  let repeated = true

  for (const value of values) {
    if (!value.isWellFormed()) return undefined

    if (repeated && !distinct.has(value)) {
      distinct.set(value, distinct.size)
      repeated = distinct.size * 2 < values.length
    }
  }

  if (!repeated) return { key, type: Column.String, scale: 0, parts: getStringParts(values) }

  const indices = values.map((value) => distinct.get(value)!)
  const value = toUnsigned(indices, distinct.size - 1)
  const index: Part = {
    value,
    filter: getIntegerFilter(value.BYTES_PER_ELEMENT, indices),
    ask: false,
  }

  return {
    key,
    type: Column.Dictionary,
    scale: 0,
    parts: [...getStringParts([...distinct.keys()]), index],
  }
}

/** A column of cells of one type, none of them `null`; `undefined` if they cannot be one. */
function getValueColumn(key: string, values: readonly unknown[]): TableColumn | undefined {
  const type = typeof values[0]

  if (values.some((value) => typeof value !== type)) return undefined

  switch (type) {
    case 'number':
      return getNumberColumn(key, values as number[])
    case 'bigint':
      return getBigIntColumn(key, values as bigint[])
    case 'boolean':
      return {
        key,
        type: Column.Boolean,
        scale: 0,
        parts: [{ value: Uint8Array.from(values as boolean[], Number), filter: {}, ask: false }],
      }
    case 'string':
      return getStringColumn(key, values as string[])
    case 'undefined':
      // No cells at all, every one `null`: an empty number column is the cheapest that says so.
      return getNumberColumn(key, [])
    default:
      return undefined
  }
}

/**
 * A column, nullable when it holds `null`: a validity bitmap, set where a cell is present, then
 * the present cells alone. A placeholder for each `null` would break a walk that delta follows,
 * and would be one more string in a dictionary.
 */
function getColumn(key: string, values: readonly unknown[]): TableColumn | undefined {
  const present = values.filter((value) => value !== null)
  const column = getValueColumn(key, present)

  if (column === undefined || present.length === values.length) return column

  const bitmap = new Uint8Array(Math.ceil(values.length / 8))
  values.forEach((value, i) => value !== null && (bitmap[i >> 3]! |= 1 << (i & 7)))

  column.type |= Column.Nullable
  column.parts.unshift({ value: bitmap, filter: {}, ask: false })
  return column
}

/**
 * The columns of an array stored as a table, or `undefined` when it is not one.
 *
 * It is one when it holds at least {@link MIN_TABLE_ROWS} distinct plain records, none of them
 * written before, all with the same keys in the same order, and each column all numbers, all
 * bigints of 64 bits, all booleans or all strings, or `null`. Anything else is written row by row,
 * as it always was. An `undefined` cell is no `null`: the record leaves its key out, and so does
 * not share the others' keys.
 * @param rows The array.
 * @param seen Objects written so far: a row among them must be a reference, and cannot be a row.
 */
export function getTable(
  rows: readonly unknown[],
  seen: ReadonlyMap<object, number>,
): TableColumn[] | undefined {
  if (rows.length < MIN_TABLE_ROWS) return undefined

  const first = rows[0]
  if (!isRecord(first)) return undefined

  const keys = getKeys(first)
  if (keys.length === 0) return undefined

  const distinct = new Set<object>()

  for (const row of rows) {
    if (!isRecord(row) || seen.has(row) || distinct.has(row)) return undefined
    distinct.add(row)

    const own = getKeys(row)
    if (own.length !== keys.length || own.some((key, index) => key !== keys[index]))
      return undefined
  }

  const columns: TableColumn[] = []

  for (const key of keys) {
    const column = getColumn(
      key,
      rows.map((row) => (row as Record<string, unknown>)[key]),
    )

    if (column === undefined) return undefined
    columns.push(column)
  }

  return columns
}

/**
 * Strings out of their UTF-8 byte lengths and their bytes back to back.
 *
 * The bytes are decoded in one call rather than one a string, which is what makes a million names
 * quick to read. That is the same as decoding each string alone only when no string starts in the
 * middle of a character, so that is checked: a string's first byte is never a continuation byte.
 * Each string's length in UTF-16 units is then counted from its bytes: one for each byte that
 * starts a character, two for a four-byte one.
 */
export function decodeStrings(lengths: ArrayLike<number>, bytes: Uint8Array): string[] {
  let total = 0
  for (let i = 0; i < lengths.length; i++) total += lengths[i]!

  if (total !== bytes.byteLength)
    throw new RangeError(
      `String lengths add up to ${total} bytes, not the ${bytes.byteLength} stored`,
    )

  const text = decodeUTF8(bytes)
  const result: string[] = []

  for (let i = 0, offset = 0, start = 0; i < lengths.length; i++) {
    const end = offset + lengths[i]!
    let units = 0

    if (offset < end && (bytes[offset]! & 0xc0) === 0x80)
      throw new TypeError(`String ${i} of a column starts inside a character`)

    for (; offset < end; offset++) {
      const byte = bytes[offset]!
      if ((byte & 0xc0) !== 0x80) units += byte >= 0xf0 ? 2 : 1
    }

    result.push(text.slice(start, (start += units)))
  }

  return result
}
