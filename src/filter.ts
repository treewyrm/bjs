import { type Filter, Kind } from './types.js'

/** Filter flag: zigzag delta against the previous record. */
const DELTA = 0x01

/** Filter flag: byte shuffle by element. */
const SHUFFLE_ELEMENT = 0x02

/** Filter flag: byte shuffle by record. Exclusive with {@link SHUFFLE_ELEMENT}. */
const SHUFFLE_RECORD = 0x04

/** Every flag this version knows. A reader refuses any other bit. */
const FLAGS = DELTA | SHUFFLE_ELEMENT | SHUFFLE_RECORD

/** Flags whose step depends on the stride. Without one, the stride is 1 and not stored. */
const STRIDED = DELTA | SHUFFLE_RECORD

/** Whether a stride follows a flags byte. */
export const isStrided = (flags: number): boolean => (flags & STRIDED) !== 0

/** A filter with every field resolved, as it is stored. */
export type ResolvedFilter = Required<Filter> | Required<Omit<Filter, 'shuffle'>>

/** Unsigned view of the same width as the element, so that arithmetic wraps on the bit pattern. */
function getUnsigned({ buffer, byteOffset, byteLength }: Uint8Array<ArrayBuffer>, width: number) {
  switch (width) {
    case 2:
      return new Uint16Array(buffer, byteOffset, byteLength / 2)
    case 4:
      return new Uint32Array(buffer, byteOffset, byteLength / 4)
    case 8:
      return new BigUint64Array(buffer, byteOffset, byteLength / 8)
    default:
      return new Uint8Array(buffer, byteOffset, byteLength)
  }
}

/**
 * Replaces each element with its zigzag-encoded difference from the element `stride` before it,
 * in place.
 *
 * Zigzag (0, −1, 1, −2 … → 0, 1, 2, 3 …) because a plain wrapped difference turns every small step
 * down into a run of `0xff` high bytes, and data that wobbles — a rotation track, an index list —
 * steps down as often as up. Measured on retail meshes and motion capture, it takes a further 5 to
 * 20% off what delta alone gives.
 *
 * Backwards, so that each subtraction still sees the original value it subtracts. The difference is
 * sign-extended from the element width before zigzagging; the typed array stores the result modulo
 * its width, and that wraparound is what makes it exactly reversible.
 */
export function delta(bytes: Uint8Array<ArrayBuffer>, width: number, stride: number): void {
  const values = getUnsigned(bytes, width)

  if (values instanceof BigUint64Array) {
    for (let i = values.length - 1; i >= stride; i--) {
      const value = BigInt.asIntN(64, values[i]! - values[i - stride]!)
      values[i] = (value << 1n) ^ (value >> 63n)
    }
    return
  }

  const shift = 32 - width * 8

  for (let i = values.length - 1; i >= stride; i--) {
    const value = ((values[i]! - values[i - stride]!) << shift) >> shift
    values[i] = (value << 1) ^ (value >> 31)
  }
}

/** Reverses {@link delta}, in place. */
export function undelta(bytes: Uint8Array<ArrayBuffer>, width: number, stride: number): void {
  const values = getUnsigned(bytes, width)

  if (values instanceof BigUint64Array) {
    for (let i = stride; i < values.length; i++) {
      const value = values[i]!
      values[i] = ((value >> 1n) ^ -(value & 1n)) + values[i - stride]!
    }
    return
  }

  for (let i = stride; i < values.length; i++) {
    const value = values[i]!
    values[i] = ((value >>> 1) ^ -(value & 1)) + values[i - stride]!
  }
}

/**
 * Transposes units into byte planes: every unit's first byte, then every second byte, and so on.
 * Float exponents and the high bytes of small integers change slowly, and grouped together they
 * become the long runs deflate is good at. With a whole record as the unit, each plane is also one
 * component of the record, so a vertex's positions, normals and texture coordinates stop
 * interleaving.
 */
export function shuffle(bytes: Uint8Array, width: number): Uint8Array<ArrayBuffer> {
  const count = bytes.byteLength / width
  const result = new Uint8Array(bytes.byteLength)

  for (let plane = 0; plane < width; plane++)
    for (let i = 0, base = plane * count; i < count; i++)
      result[base + i] = bytes[i * width + plane]!

  return result
}

/** Reverses {@link shuffle}. */
export function unshuffle(bytes: Uint8Array, width: number): Uint8Array<ArrayBuffer> {
  const count = bytes.byteLength / width
  const result = new Uint8Array(bytes.byteLength)

  for (let plane = 0; plane < width; plane++)
    for (let i = 0, base = plane * count; i < count; i++)
      result[i * width + plane] = bytes[base + i]!

  return result
}

/**
 * Default filter for a kind. Nothing is known of the record layout here, so every record is one
 * element; a caller that knows better says so through the `pack` callback.
 *
 * - Floats and signed integers: shuffle. Sign and exponent bytes repeat, and signed arrays are
 *   usually quantized components — normals, rotations — interleaved, where successive elements are
 *   different components and their difference is noise. Measured on retail motion capture, delta
 *   there costs 16% over shuffle alone.
 * - Wider unsigned integers: delta and shuffle. They are usually index buffers, which walk through
 *   nearby vertices, so their differences are small numbers whose high bytes are all zero — 3 to 5
 *   times smaller than shuffle alone on retail meshes.
 * - `Uint8ClampedArray`: delta by 4-byte record. It is what `ImageData` holds, so it is RGBA, and
 *   each channel is compared with the same channel of the previous pixel.
 * - Everything else: plain deflate. Nothing is known about the layout of raw bytes.
 */
export function getFilter(kind: Kind): Filter {
  switch (kind) {
    case Kind.Float16:
    case Kind.Float32:
    case Kind.Float64:
    case Kind.Int16:
    case Kind.Int32:
    case Kind.BigInt64:
      return { shuffle: 'element' }
    case Kind.Uint16:
    case Kind.Uint32:
    case Kind.BigUint64:
      return { delta: true, shuffle: 'element' }
    case Kind.Uint8Clamped:
      return { stride: 4, delta: true }
    default:
      return {}
  }
}

/**
 * Filters for `search` to try on a kind: plain deflate always, since data that repeats whole is
 * best left alone, and the default's steps one at a time. Each candidate costs a deflate.
 */
export function getCandidates(kind: Kind): Filter[] {
  const candidates: Filter[] = [{}]

  if (kind === Kind.Uint8Clamped) candidates.push({ delta: true }, { stride: 4, delta: true })
  else if (kind >= Kind.Int16)
    candidates.push({ shuffle: 'element' }, { delta: true, shuffle: 'element' })
  else candidates.push({ delta: true })

  return candidates
}

/**
 * Checks a filter against a payload and fills in its defaults. Throws `RangeError` on a stride that
 * is not a positive integer, or a record shuffle over a payload that is not whole records.
 */
export function resolveFilter(
  { stride = 1, delta = false, shuffle }: Filter,
  width: number,
  byteLength: number,
): ResolvedFilter {
  if (!Number.isSafeInteger(stride) || stride < 1)
    throw new RangeError(`Filter stride ${stride} is not a positive integer`)

  if (shuffle === 'record' && byteLength % (stride * width))
    throw new RangeError(`${byteLength} bytes are not whole records of ${stride * width} bytes`)

  if (shuffle !== undefined && shuffle !== 'element' && shuffle !== 'record')
    throw new RangeError(`Filter shuffle ${String(shuffle)} is neither 'element' nor 'record'`)

  return shuffle ? { stride, delta, shuffle } : { stride, delta }
}

/** Flags byte of a filter. */
export const encodeFilter = ({ delta, shuffle }: Filter): number =>
  (delta ? DELTA : 0) |
  (shuffle === 'element' ? SHUFFLE_ELEMENT : shuffle === 'record' ? SHUFFLE_RECORD : 0)

/** Filter of a flags byte and stride. Throws `TypeError` on an unknown flag or both shuffles. */
export function decodeFilter(flags: number, stride: number): ResolvedFilter {
  if (flags & ~FLAGS || (flags & SHUFFLE_ELEMENT && flags & SHUFFLE_RECORD))
    throw new TypeError(`Unknown filter flags 0x${flags.toString(16)}`)

  const delta = (flags & DELTA) !== 0

  if (flags & SHUFFLE_ELEMENT) return { stride, delta, shuffle: 'element' }
  if (flags & SHUFFLE_RECORD) return { stride, delta, shuffle: 'record' }
  return { stride, delta }
}

/** Bytes per shuffle unit, or 1 for no shuffle. */
const getUnit = ({ stride, shuffle }: Filter, width: number): number =>
  shuffle === 'record' ? stride! * width : shuffle === 'element' ? width : 1

/** Applies a resolved filter to a copy of the bytes. */
export function applyFilter(
  bytes: Uint8Array,
  width: number,
  filter: ResolvedFilter,
): Uint8Array<ArrayBuffer> {
  const unit = getUnit(filter, width)

  // A fresh copy is aligned for the unsigned view and leaves the caller's value untouched.
  let result = bytes.slice()

  if (filter.delta) delta(result, width, filter.stride)
  if (unit > 1) result = shuffle(result, unit)

  return result
}

/** Reverses {@link applyFilter}, in place where it can. */
export function revertFilter(
  bytes: Uint8Array<ArrayBuffer>,
  width: number,
  filter: ResolvedFilter,
): Uint8Array<ArrayBuffer> {
  const unit = getUnit(filter, width)

  if (unit > 1) bytes = unshuffle(bytes, unit)
  if (filter.delta) undelta(bytes, width, filter.stride)

  return bytes
}
