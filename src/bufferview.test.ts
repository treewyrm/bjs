import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict'
import { describe, it } from 'node:test'
import BufferView, { getVarintLength } from './bufferview.js'

const varint = (value: number) => [...BufferView.allocate().writeVarint(value).bytes]

describe('varint', () => {
  it('encodes the boundaries of each length', () => {
    deepStrictEqual(varint(0), [0x00])
    deepStrictEqual(varint(127), [0x7f])
    deepStrictEqual(varint(128), [0x80, 0x01])
    deepStrictEqual(varint(16383), [0xff, 0x7f])
    deepStrictEqual(varint(16384), [0x80, 0x80, 0x01])
  })

  it('round-trips past 32 bits up to the safe integer limit', () => {
    for (const value of [
      0,
      1,
      300,
      2 ** 31,
      2 ** 32,
      2 ** 32 + 1,
      2 ** 48 + 7,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const view = BufferView.allocate().writeVarint(value)

      strictEqual(view.byteLength, getVarintLength(value), `length of ${value}`)
      view.offset = 0
      strictEqual(view.readVarint(), value)
    }
  })

  it('refuses to write a negative, fractional or unsafe value', () => {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN])
      throws(() => BufferView.allocate().writeVarint(value), RangeError)
  })

  it('refuses a ninth byte', () => {
    const view = BufferView.from(new Uint8Array(9).fill(0x80))

    throws(() => view.readVarint(), RangeError)
  })

  it('refuses eight bytes that add up past the safe integer limit', () => {
    const view = BufferView.from(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f))

    throws(() => view.readVarint(), RangeError)
  })

  it('refuses a varint cut short', () => {
    throws(() => BufferView.from(Uint8Array.of(0x80)).readVarint(), RangeError)
  })
})

describe('BufferView', () => {
  it('writes little-endian', () => {
    deepStrictEqual([...BufferView.allocate().writeUint32(0x01020304).bytes], [4, 3, 2, 1])
  })

  it('grows past its initial capacity, keeping what was written', () => {
    const view = BufferView.allocate(8)

    for (let i = 0; i < 1000; i++) view.writeUint16(i)
    view.offset = 0

    strictEqual(view.byteLength, 2000)
    for (let i = 0; i < 1000; i++) strictEqual(view.readUint16(), i)
  })

  it('throws RangeError on reading past the end', () => {
    const view = BufferView.from(Uint8Array.of(1, 2, 3))

    throws(() => view.readUint32(), RangeError)
    throws(() => view.readBytes(4), RangeError)
    strictEqual(view.offset, 0)
  })

  it('reads bytes without copying', () => {
    const source = Uint8Array.of(1, 2, 3, 4)
    const bytes = BufferView.from(source).readBytes(2)

    strictEqual(bytes.buffer, source.buffer)
    deepStrictEqual([...bytes], [1, 2])
  })

  it('round-trips every fixed width', () => {
    const view = BufferView.allocate()
      .writeInt8(-2)
      .writeUint8(200)
      .writeInt16(-300)
      .writeUint16(60000)
      .writeInt32(-70000)
      .writeUint32(4e9)
      .writeBigInt64(-(2n ** 62n))
      .writeBigUint64(2n ** 63n)
      .writeFloat16(0.5)
      .writeFloat32(1.25)
      .writeFloat64(Math.PI)

    view.offset = 0

    deepStrictEqual(
      [
        view.readInt8(),
        view.readUint8(),
        view.readInt16(),
        view.readUint16(),
        view.readInt32(),
        view.readUint32(),
        view.readBigInt64(),
        view.readBigUint64(),
        view.readFloat16(),
        view.readFloat32(),
        view.readFloat64(),
      ],
      [-2, 200, -300, 60000, -70000, 4e9, -(2n ** 62n), 2n ** 63n, 0.5, 1.25, Math.PI],
    )
    strictEqual(view.byteRemain, 0)
  })
})
