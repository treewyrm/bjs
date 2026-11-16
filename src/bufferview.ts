/**
 * Little-endian byte cursor, for reading and for writing.
 *
 * Not a `DataView` subclass, as freelancer's is: a writer has to grow, and a `DataView` is fixed to
 * the buffer it was made over. This holds one and swaps it for a larger one on demand.
 *
 * - Reading is bounds-checked against {@link byteLength} and throws `RangeError` past it, so a
 *   truncated document fails with one error type however it was cut.
 * - Writing grows the buffer by doubling and extends {@link byteLength} to the furthest byte
 *   written.
 */
export default class BufferView {
  #bytes: Uint8Array
  #view: DataView
  #length: number

  /** Current position of the cursor. */
  offset = 0

  private constructor(bytes: Uint8Array, length: number) {
    this.#bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.#length = length
  }

  /** Empty view to write into. */
  static allocate(capacity = 256): BufferView {
    return new this(new Uint8Array(Math.max(capacity, 8)), 0)
  }

  /** View to read existing bytes, without copying them. */
  static from(bytes: Uint8Array): BufferView {
    return new this(bytes, bytes.byteLength)
  }

  /** Length of the data: the whole source when reading, the furthest byte written when writing. */
  get byteLength(): number {
    return this.#length
  }

  /** Bytes between the cursor and the end of the data. */
  get byteRemain(): number {
    return this.#length - this.offset
  }

  /** The data, without copying. */
  get bytes(): Uint8Array {
    return this.#bytes.subarray(0, this.#length)
  }

  /** Claims `count` bytes to read at the cursor and advances past them. */
  #take(count: number): number {
    const offset = this.offset
    if (count > this.#length - offset)
      throw new RangeError(`Unexpected end of data: ${count} bytes at offset ${offset}`)

    this.offset += count
    return offset
  }

  /**
   * Claims `count` bytes to write at the cursor, growing as needed, and advances past them.
   *
   * Call it before touching {@link #view} or {@link #bytes}: growing replaces both, and
   * `this.#view.setUint8(this.#put(1), …)` would write into the old view, which JavaScript has
   * already read by the time the argument runs.
   */
  #put(count: number): number {
    const offset = this.offset
    const end = offset + count

    if (end > this.#bytes.byteLength) {
      const bytes = new Uint8Array(Math.max(end, this.#bytes.byteLength * 2))
      bytes.set(this.bytes)
      this.#bytes = bytes
      this.#view = new DataView(bytes.buffer)
    }

    this.offset = end
    this.#length = Math.max(this.#length, end)
    return offset
  }

  readUint8(): number {
    return this.#view.getUint8(this.#take(1))
  }

  writeUint8(value: number): this {
    const offset = this.#put(1)
    this.#view.setUint8(offset, value)
    return this
  }

  readInt8(): number {
    return this.#view.getInt8(this.#take(1))
  }

  writeInt8(value: number): this {
    const offset = this.#put(1)
    this.#view.setInt8(offset, value)
    return this
  }

  readUint16(): number {
    return this.#view.getUint16(this.#take(2), true)
  }

  writeUint16(value: number): this {
    const offset = this.#put(2)
    this.#view.setUint16(offset, value, true)
    return this
  }

  readInt16(): number {
    return this.#view.getInt16(this.#take(2), true)
  }

  writeInt16(value: number): this {
    const offset = this.#put(2)
    this.#view.setInt16(offset, value, true)
    return this
  }

  readUint32(): number {
    return this.#view.getUint32(this.#take(4), true)
  }

  writeUint32(value: number): this {
    const offset = this.#put(4)
    this.#view.setUint32(offset, value, true)
    return this
  }

  readInt32(): number {
    return this.#view.getInt32(this.#take(4), true)
  }

  writeInt32(value: number): this {
    const offset = this.#put(4)
    this.#view.setInt32(offset, value, true)
    return this
  }

  readBigInt64(): bigint {
    return this.#view.getBigInt64(this.#take(8), true)
  }

  writeBigInt64(value: bigint): this {
    const offset = this.#put(8)
    this.#view.setBigInt64(offset, value, true)
    return this
  }

  readBigUint64(): bigint {
    return this.#view.getBigUint64(this.#take(8), true)
  }

  writeBigUint64(value: bigint): this {
    const offset = this.#put(8)
    this.#view.setBigUint64(offset, value, true)
    return this
  }

  readFloat16(): number {
    return this.#view.getFloat16(this.#take(2), true)
  }

  writeFloat16(value: number): this {
    const offset = this.#put(2)
    this.#view.setFloat16(offset, value, true)
    return this
  }

  readFloat32(): number {
    return this.#view.getFloat32(this.#take(4), true)
  }

  writeFloat32(value: number): this {
    const offset = this.#put(4)
    this.#view.setFloat32(offset, value, true)
    return this
  }

  readFloat64(): number {
    return this.#view.getFloat64(this.#take(8), true)
  }

  writeFloat64(value: number): this {
    const offset = this.#put(8)
    this.#view.setFloat64(offset, value, true)
    return this
  }

  /**
   * Reads an unsigned LEB128 integer.
   *
   * Capped at eight bytes and at `Number.MAX_SAFE_INTEGER`: every length and count in a document
   * is one of these, and a value past that would index nothing a runtime can allocate.
   */
  readVarint(): number {
    let value = 0
    let scale = 1

    for (let index = 0; index < 8; index++) {
      const byte = this.readUint8()
      value += (byte & 0x7f) * scale

      if (byte < 0x80) {
        if (value > Number.MAX_SAFE_INTEGER) break
        return value
      }

      scale *= 0x80
    }

    throw new RangeError(`Varint at offset ${this.offset} exceeds the safe integer range`)
  }

  /** Writes an unsigned LEB128 integer. Division rather than shifts, which stop at 32 bits. */
  writeVarint(value: number): this {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`Varint ${value} is not a non-negative safe integer`)

    while (value >= 0x80) {
      this.writeUint8((value % 0x80) | 0x80)
      value = Math.floor(value / 0x80)
    }

    return this.writeUint8(value)
  }

  /** Reads `count` bytes without copying them. */
  readBytes(count: number): Uint8Array {
    const offset = this.#take(count)
    return this.#bytes.subarray(offset, offset + count)
  }

  writeBytes(value: Uint8Array): this {
    const offset = this.#put(value.byteLength)
    this.#bytes.set(value, offset)
    return this
  }
}

/** Encoded size of an unsigned LEB128 integer. */
export const getVarintLength = (value: number): number => {
  let length = 1
  while (value >= 0x80) {
    value = Math.floor(value / 0x80)
    length++
  }
  return length
}
