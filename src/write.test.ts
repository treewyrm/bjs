import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 } from 'node:zlib'
import { type Binary, Kind, Tag, type Path, type BJSRecord } from './types.js'
import read from './read.js'
import write from './write.js'

/** Document bytes as a checked-in reader would see them: everything up to the checksum, then it. */
const sealed = (...bytes: number[]) => {
  const body = Uint8Array.from(bytes)
  const result = new Uint8Array(body.byteLength + 4)

  result.set(body)
  new DataView(result.buffer).setUint32(body.byteLength, crc32(body), true)
  return result
}

/**
 * Bytes of one value, stored as `{ v: value }`. The header before it is fixed — magic, version, one
 * key `v`, a one-entry record and key index 0 — and is nine bytes long.
 */
const encode = async (value: unknown, options?: Parameters<typeof write>[1]) => [
  ...(await write({ v: value } as BJSRecord, options)).subarray(9, -4),
]

describe('write', () => {
  it('writes an empty record', async () => {
    deepStrictEqual(await write({}), sealed(0x42, 0x4a, 0x53, 0x01, 0x00, 0x30))
  })

  it('writes one key and one small integer', async () => {
    deepStrictEqual(
      await write({ a: 1 }),
      sealed(0x42, 0x4a, 0x53, 0x01, 0x01, 0x02, 0x61, 0x31, 0x00, 0x81),
    )
  })

  it('stores a repeated key once and refers to it by index', async () => {
    const bytes = await write({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] })

    deepStrictEqual(
      [...bytes.subarray(0, -4)],
      // prettier-ignore
      [
        0x42, 0x4a, 0x53, 0x01,
        0x02, 0x0a, ...new TextEncoder().encode('items'), 0x04, 0x69, 0x64,
        0x31, 0x00,
        0x23,
        0x31, 0x01, 0x81,
        0x31, 0x01, 0x82,
        0x31, 0x01, 0x83,
      ],
    )
  })

  it('flags a UTF-16 key in its length', async () => {
    const bytes = await write({ 中文: 0 })

    deepStrictEqual([...bytes.subarray(4, 10)], [0x01, 0x05, 0x2d, 0x4e, 0x87, 0x65])
  })

  it('refuses a root that is not a plain object', async () => {
    for (const value of [null, [], 'text', 1, new Date(), new Map()])
      await rejects(write(value as never), TypeError)
  })

  it('accepts a record with a null prototype', async () => {
    const record = Object.assign(Object.create(null), { a: 1 })

    deepStrictEqual(await write(record), await write({ a: 1 }))
  })
})

describe('numbers', () => {
  it('stores 0 to 127 in the tag', async () => {
    deepStrictEqual(await encode(0), [0x80])
    deepStrictEqual(await encode(127), [0xff])
  })

  it('stores -32 to -1 in the tag', async () => {
    deepStrictEqual(await encode(-1), [0x7f])
    deepStrictEqual(await encode(-32), [0x60])
  })

  it('takes the narrowest integer tag', async () => {
    const cases: [number, Tag, number][] = [
      [128, Tag.Uint8, 2],
      [255, Tag.Uint8, 2],
      [256, Tag.Uint16, 3],
      [65535, Tag.Uint16, 3],
      [65536, Tag.Uint32, 5],
      [2 ** 32 - 1, Tag.Uint32, 5],
      [-33, Tag.Int8, 2],
      [-128, Tag.Int8, 2],
      [-129, Tag.Int16, 3],
      [-32768, Tag.Int16, 3],
      [-32769, Tag.Int32, 5],
      [-(2 ** 31), Tag.Int32, 5],
    ]

    for (const [value, tag, length] of cases) {
      const bytes = await encode(value)

      strictEqual(bytes[0], tag, `tag of ${value}`)
      strictEqual(bytes.length, length, `length of ${value}`)
    }
  })

  it('takes the narrowest float that holds the value exactly', async () => {
    const cases: [number, Tag][] = [
      [0.5, Tag.Float16],
      [-0, Tag.Float16],
      [NaN, Tag.Float16],
      [Infinity, Tag.Float16],
      [65504, Tag.Uint16],
      [1.5e-7, Tag.Float64],
      [Math.fround(0.1), Tag.Float32],
      [0.1, Tag.Float64],
      [2 ** 32, Tag.Float32],
      [2 ** 40, Tag.Float32],
      [-(2 ** 31) - 1, Tag.Float64],
      [Number.MAX_SAFE_INTEGER, Tag.Float64],
    ]

    for (const [value, tag] of cases) strictEqual((await encode(value))[0], tag, `tag of ${value}`)
  })
})

describe('bigint', () => {
  it('stores small values as minimal two’s complement', async () => {
    deepStrictEqual(await encode(0n), [Tag.BigInt, 1, 0x00])
    deepStrictEqual(await encode(-1n), [Tag.BigInt, 1, 0xff])
    deepStrictEqual(await encode(127n), [Tag.BigInt, 1, 0x7f])
    deepStrictEqual(await encode(128n), [Tag.BigInt, 2, 0x80, 0x00])
    deepStrictEqual(await encode(-129n), [Tag.BigInt, 2, 0x7f, 0xff])
  })

  it('switches to the fixed 64-bit tags past six bytes', async () => {
    strictEqual((await encode(2n ** 47n - 1n))[0], Tag.BigInt)
    strictEqual((await encode(2n ** 47n))[0], Tag.BigInt64)
    strictEqual((await encode(-(2n ** 63n)))[0], Tag.BigInt64)
    strictEqual((await encode(2n ** 63n - 1n))[0], Tag.BigInt64)
    strictEqual((await encode(2n ** 63n))[0], Tag.BigUint64)
    strictEqual((await encode(2n ** 64n - 1n))[0], Tag.BigUint64)
  })

  it('returns to variable length past 64 bits', async () => {
    deepStrictEqual((await encode(2n ** 64n)).slice(0, 2), [Tag.BigInt, 9])
    deepStrictEqual((await encode(-(2n ** 63n) - 1n)).slice(0, 2), [Tag.BigInt, 9])
  })
})

describe('strings', () => {
  it('stores up to 31 UTF-8 bytes with the length in the tag', async () => {
    deepStrictEqual(await encode(''), [0x40])
    strictEqual((await encode('x'.repeat(31)))[0], 0x5f)
    deepStrictEqual((await encode('x'.repeat(32))).slice(0, 2), [Tag.String8, 32])
  })

  it('stores UTF-16 with a unit count', async () => {
    deepStrictEqual(await encode('中'), [Tag.String16, 1, 0x2d, 0x4e])
  })
})

describe('string references', () => {
  it('refers back to a repeated string by its index in the table', async () => {
    deepStrictEqual(await encode(['alpha', 'beta', 'alpha', 'beta']), [
      0x24,
      0x45,
      ...new TextEncoder().encode('alpha'),
      0x44,
      ...new TextEncoder().encode('beta'),
      Tag.StringRef,
      0,
      Tag.StringRef,
      1,
    ])
  })

  it('leaves out of the table a string too short to be worth referring to', async () => {
    deepStrictEqual(await encode(['a', 'bc', 'a', 'bc']), [
      0x24,
      0x41,
      0x61,
      0x42,
      0x62,
      0x63,
      0x41,
      0x61,
      Tag.StringRef,
      0,
    ])
  })

  it('shares UTF-16 strings', async () => {
    deepStrictEqual((await encode(['中文', '中文'])).slice(-2), [Tag.StringRef, 0])
  })

  it('does not share keys with values', async () => {
    const name = [...new TextEncoder().encode('name')]

    deepStrictEqual(
      [...(await write({ name: 'name' })).subarray(4, -4)],
      [
        ...[0x01, 0x08, ...name], // dictionary
        ...[0x31, 0x00, 0x44, ...name], // { [0]: 'name' }, inline
      ],
    )
  })

  /**
   * Past index 127 a reference takes three bytes, no shorter than a two-byte string inline, so the
   * string is written again. The reader numbers that copy too, and the writer has to count it.
   */
  it('writes a string inline again when its reference would not be shorter, and counts it', async () => {
    const fillers = Array.from({ length: 128 }, (_, i) => `f${i}`)
    const value = [...fillers, 'ab', 'ab', 'longer string', 'longer string']
    const bytes = await encode(value)

    deepStrictEqual(bytes.slice(-23), [
      ...[0x42, 0x61, 0x62], // 'ab', index 128
      ...[0x42, 0x61, 0x62], // 'ab' again, index 129: a reference would be three bytes too
      0x4d,
      ...new TextEncoder().encode('longer string'), // index 130, not 129
      ...[Tag.StringRef, 0x82, 0x01],
    ])
    deepStrictEqual((await read(await write({ v: value }))).v, value)
  })
})

describe('containers', () => {
  it('stores up to 15 items with the count in the tag', async () => {
    strictEqual((await encode(Array(15).fill(0)))[0], 0x2f)
    deepStrictEqual((await encode(Array(16).fill(0))).slice(0, 2), [Tag.Array, 16])
  })

  it('stores up to 15 entries with the count in the tag', async () => {
    /** Root of a record of `count` one-letter keys, after a dictionary of 1 + 2 × count bytes. */
    const root = async (count: number) => {
      const keys = Array.from({ length: count }, (_, i) => [String.fromCharCode(0x61 + i), i])
      const offset = 5 + count * 2

      return [...(await write(Object.fromEntries(keys))).subarray(offset, offset + 2)]
    }

    deepStrictEqual(await root(15), [0x3f, 0x00])
    deepStrictEqual(await root(16), [Tag.Record, 16])
  })

  it('skips undefined, functions and symbols in a record, as JSON does', async () => {
    deepStrictEqual(
      await write({ a: 1, b: undefined, c: (() => {}) as never, d: Symbol() as never }),
      await write({ a: 1 }),
    )
  })

  it('writes undefined, functions, symbols and holes in an array as null, as JSON does', async () => {
    // eslint-disable-next-line no-sparse-arrays
    deepStrictEqual(await encode([undefined, () => {}, Symbol(), , 1]), [0x25, 0, 0, 0, 0, 0x81])
  })

  it('refuses a cycle', async () => {
    const record: BJSRecord = { list: [] }
    ;(record.list as unknown[]).push(record)

    await rejects(write(record), {
      name: 'TypeError',
      message: /Circular reference at \$\.list\[0\]/,
    })
  })

  it('writes a shared, acyclic reference twice', async () => {
    const shared = { x: 1 }

    deepStrictEqual(
      await write({ a: shared, b: shared }),
      await write({ a: { x: 1 }, b: { x: 1 } }),
    )
  })

  it('refuses an object with a prototype, naming where it was', async () => {
    await rejects(write({ mesh: { created: new Date() as never } }), {
      name: 'TypeError',
      message: /Date at \$\.mesh\.created/,
    })
  })
})

describe('binary', () => {
  it('stores a typed array as kind, length and bytes', async () => {
    deepStrictEqual(await encode(Uint16Array.of(1, 2)), [Tag.Binary, Kind.Uint16, 4, 1, 0, 2, 0])
  })

  it('stores only the range of a view', async () => {
    const bytes = Uint8Array.of(9, 1, 2, 9)

    deepStrictEqual(await encode(bytes.subarray(1, 3)), [Tag.Binary, Kind.Uint8, 2, 1, 2])
    deepStrictEqual(await encode(new DataView(bytes.buffer, 1, 2)), [
      Tag.Binary,
      Kind.DataView,
      2,
      1,
      2,
    ])
  })

  it('stores a subclass as what it extends', async () => {
    deepStrictEqual(await encode(Buffer.from([1])), [Tag.Binary, Kind.Uint8, 1, 1])
  })

  it('stores a SharedArrayBuffer as an ArrayBuffer', async () => {
    deepStrictEqual(await encode(new SharedArrayBuffer(1)), [Tag.Binary, Kind.ArrayBuffer, 1, 0])
  })
})

describe('packing', () => {
  /** Header of a payload: tag, kind, then for a packed one its filter flags and stride. */
  const head = async (value: Binary, options?: Parameters<typeof write>[1]) =>
    (await encode(value, options)).slice(0, 4)

  const zeros = (constructor: new (length: number) => Binary, length = 1024) =>
    new constructor(length)

  it('chooses the filter by kind', async () => {
    deepStrictEqual(await head(zeros(Float32Array)), [Tag.Packed, Kind.Float32, 0x02, 1])
    deepStrictEqual(await head(zeros(Uint32Array)), [Tag.Packed, Kind.Uint32, 0x03, 1])
    deepStrictEqual(await head(zeros(Uint8ClampedArray)), [Tag.Packed, Kind.Uint8Clamped, 0x01, 4])
    deepStrictEqual(await head(zeros(Uint8Array)), [Tag.Packed, Kind.Uint8, 0x00, 1])
    deepStrictEqual(await head(new ArrayBuffer(1024)), [Tag.Packed, Kind.ArrayBuffer, 0x00, 1])
  })

  it('leaves a payload under minPackLength raw', async () => {
    deepStrictEqual((await head(new Uint8Array(63))).slice(0, 3), [Tag.Binary, Kind.Uint8, 63])
    deepStrictEqual(await head(new Uint8Array(64)), [Tag.Packed, Kind.Uint8, 0x00, 1])
    deepStrictEqual(await head(new Uint8Array(32), { minPackLength: 16 }), [
      Tag.Packed,
      Kind.Uint8,
      0x00,
      1,
    ])
  })

  it('leaves everything raw when packing is off', async () => {
    deepStrictEqual((await head(zeros(Float32Array), { pack: false })).slice(0, 2), [
      Tag.Binary,
      Kind.Float32,
    ])
  })

  it('stores a payload raw when packing would not make it smaller', async () => {
    const random = crypto.getRandomValues(new Uint8Array(4096))

    deepStrictEqual((await head(random)).slice(0, 2), [Tag.Binary, Kind.Uint8])
  })

  it('asks the callback with the value and its path', async () => {
    const calls: [Binary, Path][] = []
    const positions = new Float32Array(4)

    await write(
      { mesh: { buffers: [positions] } },
      { pack: (value, path) => void calls.push([value, path]) },
    )
    deepStrictEqual(calls, [[positions, ['mesh', 'buffers', 0]]])
  })

  it('uses the filter the callback returns, whatever the size', async () => {
    deepStrictEqual(
      await head(new Float32Array(9), { pack: () => ({ stride: 3, shuffle: 'record' }) }),
      [Tag.Packed, Kind.Float32, 0x04, 3],
    )
    deepStrictEqual(
      await head(new Int16Array(300), { pack: () => ({ stride: 300, delta: true }) }),
      [Tag.Packed, Kind.Int16, 0x01, 0xac],
    )
  })

  it('uses the default filter for true, whatever the size', async () => {
    deepStrictEqual(await head(new Uint16Array(16), { pack: () => true }), [
      Tag.Packed,
      Kind.Uint16,
      0x03,
      1,
    ])
  })

  it('stores raw for false', async () => {
    deepStrictEqual((await head(zeros(Uint16Array), { pack: () => false })).slice(0, 2), [
      Tag.Binary,
      Kind.Uint16,
    ])
  })

  it('refuses a filter the format cannot hold', async () => {
    await rejects(write({ v: new Uint8Array(8) }, { pack: () => ({ stride: 0 }) }), RangeError)
    await rejects(
      write({ v: new Float32Array(8) }, { pack: () => ({ stride: 3, shuffle: 'record' }) }),
      RangeError,
    )
  })

  describe('beats plain deflate', () => {
    const size = async (value: Binary, filter?: object) =>
      (await write({ v: value }, { pack: filter && (() => filter) })).byteLength

    /** Position, normal and texture coordinates of a curved 64 × 64 grid: eight floats a vertex. */
    const vertices = new Float32Array(64 * 64 * 8)

    for (let i = 0; i < 64 * 64; i++) {
      const x = (i % 64) / 8
      const z = Math.floor(i / 64) / 8
      const normal = [-Math.cos(x) * Math.cos(z), 1, Math.sin(x) * Math.sin(z)]
      const length = Math.hypot(...normal)

      vertices.set(
        [x, Math.sin(x) * Math.cos(z), z, ...normal.map((n) => n / length), x / 8, z / 8],
        i * 8,
      )
    }

    it('on float vertices, by default', async () => {
      ok((await size(vertices)) < (await size(vertices, {})))
    })

    // Only the caller knows the vertex layout, which is what the callback is for.
    it('on interleaved float vertices, given their stride', async () => {
      const packed = await size(vertices, { stride: 8, shuffle: 'record' })

      ok(packed < (await size(vertices)))
      ok(packed < vertices.byteLength * 0.5, `${packed} of ${vertices.byteLength}`)
    })

    it('on an index buffer', async () => {
      // A triangle strip of a 64 × 64 grid, written out as a list.
      const indices: number[] = []

      for (let row = 0; row < 63; row++)
        for (let column = 0; column < 63; column++) {
          const a = row * 64 + column
          indices.push(a, a + 64, a + 1, a + 1, a + 64, a + 65)
        }

      const buffer = Uint32Array.from(indices)
      const packed = await size(buffer)

      ok(packed < (await size(buffer, {})), 'delta and shuffle')
      ok(packed < buffer.byteLength * 0.1, `${packed} of ${buffer.byteLength}`)
    })

    it('on an RGBA bitmap', async () => {
      const pixels = new Uint8ClampedArray(128 * 128 * 4)

      for (let y = 0; y < 128; y++)
        for (let x = 0; x < 128; x++)
          pixels.set([x * 2, y * 2, (x + y) & 0xff, 255], (y * 128 + x) * 4)

      const packed = await size(pixels)

      ok(packed < (await size(pixels, {})), 'delta')
      ok(packed < pixels.byteLength * 0.1, `${packed} of ${pixels.byteLength}`)
    })
  })
})
