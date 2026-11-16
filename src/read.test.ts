import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import read from './read.js'
import { type BJSRecord, Kind, Tag } from './types.js'
import write from './write.js'

const roundTrip = async (record: BJSRecord, options?: Parameters<typeof write>[1]) =>
  read(await write(record, options))

/** Recomputes the checksum of tampered bytes, so the damage reaches the parser. */
const reseal = (bytes: Uint8Array) => {
  const end = bytes.byteLength - 4

  new DataView(bytes.buffer, bytes.byteOffset).setUint32(end, crc32(bytes.subarray(0, end)), true)
  return bytes
}

/** A document of the given dictionary and body bytes. */
const document = (...bytes: number[]) =>
  reseal(Uint8Array.of(0x42, 0x4a, 0x53, 0x01, ...bytes, 0, 0, 0, 0))

/** A document of `{ v: … }`, the value given as raw bytes. */
const holding = (...value: number[]) => document(0x01, 0x02, 0x76, 0x31, 0x00, ...value)

describe('read', () => {
  it('round-trips every JSON type', async () => {
    const record = {
      null: null,
      true: true,
      false: false,
      integer: 42,
      negative: -100000,
      fraction: 0.1,
      text: 'hello',
      nested: { list: [1, 'two', [3], { four: 4 }], empty: {}, none: [] },
    }

    deepStrictEqual(await roundTrip(record), record)
  })

  it('round-trips the boundary of every number tag', async () => {
    const values = [
      0,
      127,
      128,
      255,
      256,
      65535,
      65536,
      2 ** 32 - 1,
      2 ** 32,
      -1,
      -32,
      -33,
      -128,
      -129,
      -32768,
      -32769,
      -(2 ** 31),
      -(2 ** 31) - 1,
      0.5,
      0.1,
      Math.fround(0.1),
      65504,
      1e300,
      5e-324,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Infinity,
      -Infinity,
      NaN,
    ]

    deepStrictEqual(await roundTrip({ values }), { values })
  })

  it('keeps negative zero', async () => {
    ok(Object.is((await roundTrip({ v: -0 })).v, -0))
  })

  it('round-trips bigint across every width', async () => {
    const values = [
      0n,
      -1n,
      127n,
      128n,
      -128n,
      -129n,
      2n ** 47n - 1n,
      2n ** 47n,
      2n ** 63n - 1n,
      -(2n ** 63n),
      2n ** 63n,
      2n ** 64n - 1n,
      2n ** 64n,
      -(2n ** 63n) - 1n,
      2n ** 200n + 12345n,
      -(3n ** 150n),
    ]

    deepStrictEqual(await roundTrip({ values }), { values })
  })

  it('round-trips strings in either encoding', async () => {
    const values = ['', 'x'.repeat(31), 'x'.repeat(32), '中文', '😀', 'a\ud800b', 'é'.repeat(1000)]

    deepStrictEqual(await roundTrip({ values }), { values })
  })

  it('round-trips keys in either encoding', async () => {
    const record = { 中文: 1, '\udc00': 2, '': 3, ascii: 4 }

    deepStrictEqual(await roundTrip(record), record)
  })

  it('keeps __proto__ as an own key without touching the prototype', async () => {
    const record = JSON.parse('{"__proto__": {"polluted": true}, "list": [{"__proto__": 1}]}')
    const result = await roundTrip(record)

    strictEqual(Object.getPrototypeOf(result), Object.prototype)
    deepStrictEqual(Object.keys(result), ['__proto__', 'list'])
    deepStrictEqual(result['__proto__'], { polluted: true })
    strictEqual(({} as Record<string, unknown>).polluted, undefined)
  })

  it('reads records of more than 15 entries and arrays of more than 15 items', async () => {
    const record = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`key${i}`, [...Array(i).keys()]]),
    )

    deepStrictEqual(await roundTrip(record), record)
  })

  it('reads from a view into a larger buffer', async () => {
    const bytes = await write({ a: [1, 2, 3] })
    const larger = new Uint8Array(bytes.byteLength + 7)
    larger.set(bytes, 3)

    deepStrictEqual(await read(larger.subarray(3, 3 + bytes.byteLength)), { a: [1, 2, 3] })
    deepStrictEqual(await read(new DataView(larger.buffer, 3, bytes.byteLength)), { a: [1, 2, 3] })
    deepStrictEqual(await read(bytes.buffer), { a: [1, 2, 3] })
  })
})

describe('read binary', () => {
  const samples = () => ({
    arrayBuffer: Uint8Array.of(1, 2, 3).buffer,
    dataView: new DataView(Uint8Array.of(4, 5).buffer),
    int8: Int8Array.of(-1, 2),
    uint8: Uint8Array.of(255, 0),
    clamped: Uint8ClampedArray.of(10, 20, 30, 40),
    int16: Int16Array.of(-30000, 1),
    uint16: Uint16Array.of(60000),
    int32: Int32Array.of(-(2 ** 31)),
    uint32: Uint32Array.of(2 ** 32 - 1),
    bigInt64: BigInt64Array.of(-(2n ** 63n)),
    bigUint64: BigUint64Array.of(2n ** 64n - 1n),
    float16: Float16Array.of(0.5, -2),
    float32: Float32Array.of(Math.fround(0.1), NaN),
    float64: Float64Array.of(Math.PI, -0),
    empty: new Float32Array(0),
  })

  it('round-trips every kind, raw', async () => {
    const record = samples()
    const result = await roundTrip(record, { pack: false })

    for (const [key, value] of Object.entries(record))
      strictEqual(result[key]?.constructor, value.constructor, key)

    deepStrictEqual(result, record)
  })

  it('round-trips every kind, packed with every filter', async () => {
    for (const filter of [
      {},
      { shuffle: 'element' },
      { delta: true },
      { stride: 3, delta: true, shuffle: 'element' },
      { stride: 1, delta: true, shuffle: 'record' },
    ] as const) {
      const record = samples()

      deepStrictEqual(
        await roundTrip(record, { pack: () => filter }),
        record,
        JSON.stringify(filter),
      )
    }
  })

  it('round-trips large packed payloads in parallel', async () => {
    const record = {
      positions: Float32Array.from({ length: 30000 }, (_, i) => Math.sin(i / 100)),
      indices: Uint32Array.from({ length: 30000 }, (_, i) => i ^ 3),
      pixels: new Uint8ClampedArray(256 * 256 * 4).map((_, i) => i % 7),
      list: [new Uint16Array(2000).fill(9), new BigInt64Array(500).fill(-5n)],
    }

    deepStrictEqual(await roundTrip(record), record)
  })

  it('returns arrays that own their whole buffer', async () => {
    const result = await roundTrip({ raw: new Float64Array(3), packed: new Float64Array(64) })

    for (const value of [result.raw, result.packed] as Float64Array[]) {
      strictEqual(value.byteOffset, 0)
      strictEqual(value.buffer.byteLength, value.byteLength)
    }
  })
})

describe('read refuses', () => {
  it('bytes that are not a document', async () => {
    await rejects(read(new Uint8Array(0)), TypeError)
    await rejects(read(new TextEncoder().encode('{"json": true}')), TypeError)
  })

  it('another version', async () => {
    const bytes = await write({})
    bytes[3] = 2

    await rejects(read(bytes), RangeError)
  })

  it('a document with any bit flipped', async () => {
    const bytes = await write({ a: 'some text', b: [1, 2, 3] })

    for (let bit = 32; bit < bytes.byteLength * 8; bit += 7) {
      const damaged = bytes.slice()
      damaged[bit >> 3]! ^= 1 << (bit & 7)

      await rejects(read(damaged), TypeError, `bit ${bit}`)
    }
  })

  it('a truncated document', async () => {
    const bytes = await write({ a: 'some text' })

    await rejects(read(reseal(bytes.slice(0, -3))), RangeError)
  })

  it('bytes after the root', async () => {
    await rejects(read(document(0x00, 0x30, 0x80)), RangeError)
  })

  it('a root that is not a record', async () => {
    await rejects(read(document(0x00, 0x80)), TypeError)
    await rejects(read(document(0x00, Tag.Array, 0x00)), TypeError)
    await rejects(read(document(0x00)), TypeError)
  })

  it('a key index past the dictionary', async () => {
    await rejects(read(document(0x01, 0x02, 0x76, 0x31, 0x01, 0x80)), RangeError)
  })

  it('an unknown tag', async () => {
    await rejects(read(holding(0x16)), TypeError)
  })

  it('a string reference past the table', async () => {
    await rejects(read(holding(0x22, 0x42, 0x61, 0x62, Tag.StringRef, 0x01)), RangeError)
    deepStrictEqual(await read(holding(0x22, 0x42, 0x61, 0x62, Tag.StringRef, 0x00)), {
      v: ['ab', 'ab'],
    })
  })

  // A one-byte string never enters the table, so a reference to it is to nothing.
  it('a string reference to a string too short to be in the table', async () => {
    await rejects(read(holding(0x22, 0x41, 0x61, Tag.StringRef, 0x00)), RangeError)
  })

  it('unknown or contradictory filter flags', async () => {
    const packed = [...deflateRawSync(new Uint8Array(4))]

    for (const flags of [0x08, 0x06])
      await rejects(
        read(holding(Tag.Packed, Kind.Uint8, flags, 1, 4, packed.length, ...packed)),
        TypeError,
      )
  })

  it('a stride of zero, or a record shuffle over a partial record', async () => {
    const packed = [...deflateRawSync(new Uint8Array(4))]

    await rejects(
      read(holding(Tag.Packed, Kind.Uint8, 0x01, 0, 4, packed.length, ...packed)),
      RangeError,
    )
    await rejects(
      read(holding(Tag.Packed, Kind.Uint8, 0x04, 3, 4, packed.length, ...packed)),
      RangeError,
    )
  })

  it('an unknown binary kind', async () => {
    await rejects(read(holding(Tag.Binary, 0x0e, 0x00)), TypeError)
  })

  it('a payload that is not whole elements', async () => {
    await rejects(read(holding(Tag.Binary, Kind.Uint32, 0x03, 1, 2, 3)), RangeError)
    await rejects(read(holding(Tag.Packed, Kind.Uint16, 0x00, 1, 0x03, 0x01, 0x00)), RangeError)
  })

  it('malformed UTF-8', async () => {
    await rejects(read(holding(0x41, 0xff)), TypeError)
  })

  it('a packed payload that inflates to another length', async () => {
    const packed = [...deflateRawSync(new Uint8Array(100))]

    deepStrictEqual(
      await read(holding(Tag.Packed, Kind.Uint8, 0x00, 1, 100, packed.length, ...packed)),
      { v: new Uint8Array(100) },
    )
    await rejects(
      read(holding(Tag.Packed, Kind.Uint8, 0x00, 1, 99, packed.length, ...packed)),
      RangeError,
    )
    await rejects(
      read(holding(Tag.Packed, Kind.Uint8, 0x00, 1, 101, packed.length, ...packed)),
      RangeError,
    )
  })

  it('a damaged packed payload', async () => {
    await rejects(read(holding(Tag.Packed, Kind.Uint8, 0x00, 1, 10, 3, 0xff, 0xff, 0xff)))
  })

  it('nesting deeper than maxDepth', async () => {
    let value: BJSRecord = {}
    for (let i = 0; i < 300; i++) value = { value }

    const bytes = await write(value)

    await rejects(read(bytes), RangeError)
    await rejects(read(bytes, { maxDepth: 300 }), RangeError)
    deepStrictEqual(await read(bytes, { maxDepth: 301 }), value)
  })

  it('a document whose later bytes fail after a payload started inflating', async () => {
    const packed = [...deflateRawSync(new Uint8Array(100))]
    const bytes = document(
      0x01,
      0x02,
      0x76,
      0x32,
      0x00,
      Tag.Packed,
      Kind.Uint8,
      0x00,
      1,
      100,
      packed.length,
      ...packed,
      0x00,
      0x16,
    )

    await rejects(read(bytes), TypeError)
  })
})
