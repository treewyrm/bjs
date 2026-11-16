import { type Binary, Kind } from './types.js'

/**
 * Typed arrays are stored as their bytes in host order and read back by viewing those bytes, which
 * makes the format little-endian only as long as the host is. Every engine that ships is; this
 * makes the assumption fail loudly rather than silently swap every element.
 */
if (new Uint8Array(Uint16Array.of(1).buffer)[0] !== 1)
  throw new Error('BJS requires a little-endian host')

type TypedArrayConstructor =
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Uint8ClampedArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor
  | BigInt64ArrayConstructor
  | BigUint64ArrayConstructor
  | Float16ArrayConstructor
  | Float32ArrayConstructor
  | Float64ArrayConstructor

/** Typed array constructor per kind, in {@link Kind} order from `Kind.Int8`. */
const arrays: readonly TypedArrayConstructor[] = [
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  BigInt64Array,
  BigUint64Array,
  Float16Array,
  Float32Array,
  Float64Array,
]

/** Whether a byte is a {@link Kind} this version knows. */
export const isKind = (value: number): value is Kind =>
  value >= Kind.ArrayBuffer && value <= Kind.Float64

/**
 * Kind of a binary value, or `undefined` for anything else.
 *
 * By `instanceof` rather than by constructor identity, so that a subclass — Node's `Buffer` is a
 * `Uint8Array` — is stored as what it extends.
 */
export function getKind(value: object): Kind | undefined {
  if (value instanceof ArrayBuffer) return Kind.ArrayBuffer

  // Not a global everywhere: browsers withhold it from pages that are not cross-origin isolated.
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    return Kind.ArrayBuffer

  if (value instanceof DataView) return Kind.DataView

  const index = arrays.findIndex((constructor) => value instanceof constructor)
  return index < 0 ? undefined : index + Kind.Int8
}

/** Bytes per element of a kind. Raw buffers and views count as bytes. */
export const getWidth = (kind: Kind): number =>
  kind < Kind.Int8 ? 1 : arrays[kind - Kind.Int8]!.BYTES_PER_ELEMENT

/** The bytes of a binary value, without copying. A view yields only its own range. */
export const toBytes = (value: Binary): Uint8Array =>
  ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)

/**
 * Builds a value of a kind over bytes.
 * @param kind Kind to build.
 * @param bytes Bytes that own the whole of their buffer from offset 0, which a typed array needs
 * for alignment and which keeps the result from holding on to anything larger than itself.
 */
export function fromBytes(kind: Kind, bytes: Uint8Array<ArrayBuffer>): Binary {
  const { buffer } = bytes

  if (kind === Kind.ArrayBuffer) return buffer
  if (kind === Kind.DataView) return new DataView(buffer)
  return new arrays[kind - Kind.Int8]!(buffer)
}
