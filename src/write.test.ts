import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 } from 'node:zlib'
import { parse, seal, stored, structure } from './fixture.test.js'
import read from './read.js'
import {
  type Binary,
  type BJSRecord,
  type Extension,
  Kind,
  Method,
  type Path,
  Tag,
  type WriteOptions,
} from './types.js'
import write from './write.js'

const text = (value: string) => [...new TextEncoder().encode(value)]

/**
 * Bytes of one value, stored as `{ v: value }`. The structure before it is fixed — one key `v`, no
 * payloads, a one-entry record and key index 0 — and is six bytes long.
 */
const encode = async (value: unknown, options?: WriteOptions) =>
  structure(await write({ v: value }, options)).slice(6)

/** Descriptor of the one payload of `{ v: value }`: between the payload count and the root. */
const describePayload = async (value: Binary, options?: WriteOptions) =>
  structure(await write({ v: value }, options)).slice(4, -4)

describe('write', () => {
  it('writes an empty record', async () => {
    deepStrictEqual(await write({}), seal(0x42, 0x4a, 0x53, 0x02, 0x00, ...stored([0, 0, 0x30])))
  })

  it('writes one key and one small integer', async () => {
    deepStrictEqual(
      await write({ a: 1 }),
      seal(0x42, 0x4a, 0x53, 0x02, 0x00, ...stored([0x01, 0x02, 0x61, 0x00, 0x31, 0x00, 0x81])),
    )
  })

  it('stores a repeated key once and refers to it by index', async () => {
    deepStrictEqual(
      structure(await write({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] })),
      // prettier-ignore
      [
        0x02, 0x0a, ...text('items'), 0x04, ...text('id'),
        0x00,
        0x31, 0x00,
        0x23,
        0x31, 0x01, 0x81,
        0x31, 0x01, 0x82,
        0x31, 0x01, 0x83,
      ],
    )
  })

  it('flags a UTF-16 key in its length', async () => {
    deepStrictEqual(structure(await write({ 中文: 0 })).slice(0, 6), [1, 5, 0x2d, 0x4e, 0x87, 0x65])
  })

  it('deflates a structure when that is smaller', async () => {
    const bytes = await write({ text: 'the same words, '.repeat(20) })

    strictEqual(parse(bytes).blocks[0]!.method, Method.Deflate)
    ok(bytes.byteLength < 100)
  })

  it('stores a structure deflate would not shrink, or under 64 bytes', async () => {
    const random = Array.from({ length: 20 }, () => Math.random())

    strictEqual(parse(await write({ random })).blocks[0]!.method, Method.Stored)
    strictEqual(parse(await write({ a: 'x'.repeat(40) })).blocks[0]!.method, Method.Stored)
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
      ...text('alpha'),
      0x44,
      ...text('beta'),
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
    deepStrictEqual(structure(await write({ name: 'name' })), [
      ...[0x01, 0x08, ...text('name')], // dictionary
      0x00, // no payloads
      ...[0x31, 0x00, 0x44, ...text('name')], // { [0]: 'name' }, inline
    ])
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
      ...text('longer string'), // index 130, not 129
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
      const offset = 2 + count * 2

      return structure(await write(Object.fromEntries(keys))).slice(offset, offset + 2)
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
})

describe('references', () => {
  it('writes a repeated object once and refers to it by index after', async () => {
    const shared = { x: 1 }

    deepStrictEqual(structure(await write({ a: shared, b: shared })), [
      ...[0x03, 0x02, 0x61, 0x02, 0x78, 0x02, 0x62],
      0x00,
      ...[0x32, 0x00, 0x31, 0x01, 0x81, 0x02, Tag.Ref, 0x01],
    ])
  })

  it('writes equal but distinct objects twice', async () => {
    ok(!structure(await write({ a: { x: 1 }, b: { x: 1 } })).includes(Tag.Ref))
  })

  it('closes a cycle with a reference', async () => {
    const record: BJSRecord = { list: [] }
    ;(record.list as unknown[]).push(record)

    deepStrictEqual(structure(await write(record)).slice(-5), [0x31, 0x00, 0x21, Tag.Ref, 0x00])
  })

  // A reference keeps the identity; writing the empty array again would read back as another one.
  it('refers to a repeated object even when writing it again would be shorter', async () => {
    const empty: never[] = []

    deepStrictEqual(await encode([empty, empty]), [0x22, 0x20, Tag.Ref, 0x02])
  })

  it('numbers dates, maps and sets as it does arrays and records', async () => {
    const map = new Map()

    deepStrictEqual(await encode([new Date(0), new Set(), map, map]), [
      ...[0x24, Tag.Date, 0x80, Tag.Set, 0x00, Tag.Map, 0x00],
      ...[Tag.Ref, 0x04],
    ])
  })

  it('stores a binary value referenced twice as one payload', async () => {
    const shared = new Float32Array(4)

    deepStrictEqual(structure(await write({ a: shared, b: shared }, { pack: false })).slice(-7), [
      ...[0x32, 0x00, Tag.Binary, 0x00, 0x01, Tag.Binary, 0x00],
    ])
  })
})

describe('built-in types', () => {
  it('stores a date as its time', async () => {
    deepStrictEqual(await encode(new Date(0)), [Tag.Date, 0x80])
    deepStrictEqual(await encode(new Date(NaN)), [Tag.Date, Tag.Float16, 0x00, 0x7e])
    deepStrictEqual((await encode(new Date(1.7e12))).slice(0, 2), [Tag.Date, Tag.Float64])
  })

  it('stores a map as its entries and a set as its values', async () => {
    deepStrictEqual(await encode(new Map([['ab', 1]])), [Tag.Map, 1, 0x42, 0x61, 0x62, 0x81])
    deepStrictEqual(await encode(new Set([1, 2])), [Tag.Set, 2, 0x81, 0x82])
  })

  it('writes undefined in a map or a set as null', async () => {
    deepStrictEqual(await encode(new Map([[undefined, undefined]])), [Tag.Map, 1, 0x00, 0x00])
    deepStrictEqual(await encode(new Set([undefined])), [Tag.Set, 1, 0x00])
  })

  it('refuses any other object, naming where it was', async () => {
    class Mesh {}

    await rejects(write({ mesh: { created: new Mesh() as never } }), {
      name: 'TypeError',
      message: /Mesh at \$\.mesh\.created: register an extension/,
    })
    await rejects(write({ v: [new Map([[1, /x/]])] as never }), {
      name: 'TypeError',
      message: /RegExp at \$\.v\[0\]\[0\]/,
    })
  })
})

describe('extensions', () => {
  class Point {
    constructor(
      readonly x: number,
      readonly y: number,
    ) {}
  }

  const point: Extension<Point> = {
    type: 5,
    is: (value) => value instanceof Point,
    encode: ({ x, y }) => [x, y],
    decode: (value) => new Point(...(value as [number, number])),
  }

  it('stores a value as its type and what it encodes to', async () => {
    deepStrictEqual(await encode(new Point(1, 2), { extensions: [point] }), [
      ...[Tag.Extension, 5, 0x22, 0x81, 0x82],
    ])
  })

  it('takes over a built-in type', async () => {
    const date: Extension<Date> = {
      type: 0,
      is: (value) => value instanceof Date,
      encode: (value) => value.toISOString().slice(0, 4),
      decode: (value) => new Date(value as string),
    }

    deepStrictEqual(await encode(new Date(0), { extensions: [date] }), [
      ...[Tag.Extension, 0, 0x44, ...text('1970')],
    ])
  })

  it('refers to an extension value met again', async () => {
    const shared = new Point(1, 2)

    deepStrictEqual((await encode([shared, shared], { extensions: [point] })).slice(-2), [
      ...[Tag.Ref, 0x02],
    ])
  })

  // The reader cannot hand out a value before decoding it, and decoding needs what it encoded to.
  it('refuses a cycle back through an extension value', async () => {
    class Box {
      value: unknown
    }

    const box = new Box()
    box.value = [box]

    const extension: Extension<Box> = {
      type: 0,
      is: (value) => value instanceof Box,
      encode: (value) => value.value,
      decode: () => new Box(),
    }

    await rejects(write({ box }, { extensions: [extension] }), {
      name: 'TypeError',
      message: /extension value at \$\.box\[0\]/,
    })
  })

  it('refuses a type that is not a non-negative integer, or is taken twice', async () => {
    for (const types of [[-1], [1.5], [3, 3]])
      await rejects(
        write({}, { extensions: types.map((type) => ({ ...point, type })) }),
        RangeError,
        `${types}`,
      )
  })
})

describe('dictionary', () => {
  const dictionary = { keys: ['name'], strings: ['mesh'] }

  it('writes preset keys and strings by index, and the dictionary’s checksum', async () => {
    const id = crc32(Uint8Array.of(1, 8, ...text('name'), 1, 8, ...text('mesh')))
    const checksum = new Uint8Array(Uint32Array.of(id).buffer)

    deepStrictEqual(
      await write({ name: 'mesh' }, { dictionary }),
      seal(
        ...[0x42, 0x4a, 0x53, 0x02, 0x01, ...checksum],
        ...stored([0x00, 0x00, 0x31, 0x00, Tag.StringRef, 0x00]),
      ),
    )
  })

  it('numbers new keys after every preset one, repeats included', async () => {
    deepStrictEqual(structure(await write({ b: 1 }, { dictionary: { keys: ['a', 'a'] } })), [
      ...[0x01, 0x02, 0x62, 0x00, 0x31, 0x02, 0x81],
    ])
  })
})

describe('payloads', () => {
  it('stores a payload as a descriptor in the structure and its bytes in a block', async () => {
    const parsed = parse(await write({ v: Uint16Array.of(1, 2) }, { pack: false }))

    deepStrictEqual(parsed.blocks, [
      {
        method: Method.Stored,
        bytes: [0x01, 0x02, 0x76, 0x01, Kind.Uint16, 0x00, 0x00, 0x04, 0x31, 0, Tag.Binary, 0],
      },
      { method: Method.Stored, bytes: [1, 0, 2, 0] },
    ])
  })

  it('stores only the range of a view', async () => {
    const bytes = Uint8Array.of(9, 1, 2, 9)

    for (const value of [bytes.subarray(1, 3), new DataView(bytes.buffer, 1, 2)])
      deepStrictEqual(parse(await write({ value }, { pack: false })).blocks[1]!.bytes, [1, 2])
  })

  it('stores a subclass as what it extends', async () => {
    strictEqual((await describePayload(Buffer.from([1]), { pack: false }))[0], Kind.Uint8)
  })

  it('stores a SharedArrayBuffer as an ArrayBuffer', async () => {
    const value = new SharedArrayBuffer(1)

    strictEqual((await describePayload(value, { pack: false }))[0], Kind.ArrayBuffer)
  })
})

describe('packing', () => {
  const zeros = (constructor: new (length: number) => Binary, length = 1024) =>
    new constructor(length)

  it('chooses the filter by kind', async () => {
    deepStrictEqual(await describePayload(zeros(Float32Array)), [12, 0x02, 0, 0x80, 0x20])
    deepStrictEqual(await describePayload(zeros(Uint32Array)), [8, 0x03, 1, 0, 0x80, 0x20])
    deepStrictEqual(await describePayload(zeros(Uint8ClampedArray)), [4, 0x01, 4, 0, 0x80, 0x08])
    deepStrictEqual(await describePayload(zeros(Uint8Array)), [3, 0x00, 0, 0x80, 0x08])
    deepStrictEqual(await describePayload(new ArrayBuffer(1024)), [0, 0x00, 0, 0x80, 0x08])
  })

  it('deflates a block of 64 bytes or more when that is smaller', async () => {
    const method = async (value: Binary) => parse(await write({ value })).blocks[1]!.method

    strictEqual(await method(new Uint8Array(63)), Method.Stored)
    strictEqual(await method(new Uint8Array(64)), Method.Deflate)
    strictEqual(await method(crypto.getRandomValues(new Uint8Array(4096))), Method.Stored)
  })

  it('stores everything raw when packing is off', async () => {
    const { blocks } = parse(await write({ v: zeros(Float32Array) }, { pack: false }))

    deepStrictEqual(blocks[0]!.bytes.slice(4, 6), [Kind.Float32, 0x00])
    strictEqual(blocks[1]!.method, Method.Stored)
  })

  it('asks the callback once a payload, with the value and its path', async () => {
    const calls: [Binary, Path][] = []
    const positions = new Float32Array(4)

    await write(
      { mesh: { buffers: [positions, positions] } },
      { pack: (value, path) => void calls.push([value, path]) },
    )
    deepStrictEqual(calls, [[positions, ['mesh', 'buffers', 0]]])
  })

  it('uses the filter the callback returns', async () => {
    deepStrictEqual(
      await describePayload(new Float32Array(9), {
        pack: () => ({ stride: 3, shuffle: 'record' }),
      }),
      [12, 0x04, 3, 0, 36],
    )
    deepStrictEqual(
      await describePayload(new Int16Array(300), { pack: () => ({ stride: 300, delta: true }) }),
      [5, 0x01, 0xac, 0x02, 0, 0xd8, 0x04],
    )
  })

  it('uses the default filter for true, and stores raw for false', async () => {
    deepStrictEqual(await describePayload(new Uint16Array(16), { pack: () => true }), [
      ...[6, 0x03, 1, 0, 32],
    ])
    deepStrictEqual(await describePayload(new Uint16Array(16), { pack: () => false }), [
      ...[6, 0x00, 0, 32],
    ])
  })

  it('refuses a filter the format cannot hold', async () => {
    await rejects(write({ v: new Uint8Array(8) }, { pack: () => ({ stride: 0 }) }), RangeError)
    await rejects(
      write({ v: new Float32Array(8) }, { pack: () => ({ stride: 3, shuffle: 'record' }) }),
      RangeError,
    )
  })

  describe('filter search', () => {
    // A triangle strip of a 64 × 64 grid, written out as a list.
    const indices: number[] = []

    for (let row = 0; row < 63; row++)
      for (let column = 0; column < 63; column++) {
        const a = row * 64 + column
        indices.push(a, a + 64, a + 1, a + 1, a + 64, a + 65)
      }

    const buffer = Uint32Array.from(indices)

    it('keeps whichever of the listed filters compresses smallest', async () => {
      for (const filters of [
        [{}, { delta: true, shuffle: 'element' }],
        [{ delta: true, shuffle: 'element' }, {}],
      ] as const)
        strictEqual((await describePayload(buffer, { pack: () => filters }))[1], 0x03)
    })

    it('stores raw for an empty list', async () => {
      strictEqual((await describePayload(buffer, { pack: () => [] }))[1], 0x00)
      strictEqual(
        parse(await write({ buffer }, { pack: () => [] })).blocks[1]!.method,
        Method.Stored,
      )
    })

    it('tries the candidates for the kind when asked to search', async () => {
      const random = crypto.getRandomValues(new Uint8Array(1023))
      const repeated = new Float32Array(
        new Uint8Array(16384).map((_, i) => random[i % 1023]!).buffer,
      )
      const size = async (options: WriteOptions) => (await write({ repeated }, options)).byteLength
      const searched = await size({ search: true })

      strictEqual((await describePayload(buffer, { search: true }))[1], 0x03)
      ok(searched <= (await size({})), 'no larger than the default')
      ok(searched <= (await size({ pack: () => ({}) })), 'no larger than plain deflate')
    })
  })

  describe('blocks', () => {
    /** The blocks of `{ v: [...] }`, once it is known to read back. */
    const layout = async (values: Binary[], options?: WriteOptions) => {
      const bytes = await write({ v: values }, options)
      const result = await read(bytes)

      deepStrictEqual(result.v, values)
      return parse(bytes)
    }

    it('shares a block between small payloads of one kind and filter', async () => {
      const values = [new Float32Array(16), new Float32Array(16), new Uint16Array(16)]
      const { blocks } = await layout([...values, new Float32Array(16)])

      strictEqual(blocks.length, 3)
      deepStrictEqual(blocks[0]!.bytes.slice(4, 4 + 4 * 4), [
        ...[12, 0x02, 0, 64],
        ...[12, 0x02, 0, 64],
        ...[6, 0x03, 1, 1, 32],
        ...[12, 0x02, 0],
      ])
    })

    it('gives a payload of 32 KB or more a block of its own', async () => {
      strictEqual((await layout([new Float32Array(8192), new Float32Array(8192)])).blocks.length, 3)
      strictEqual((await layout([new Float32Array(8191), new Float32Array(8191)])).blocks.length, 2)
    })

    it('starts another shared block past 1 MB', async () => {
      const values = Array.from({ length: 40 }, () => new Float32Array(7680))

      strictEqual((await layout(values)).blocks.length, 3)
    })

    it('shares a stored block between raw payloads', async () => {
      const { blocks } = await layout([new Float32Array(16), new Uint8Array(4)], { pack: false })

      deepStrictEqual(
        blocks.map(({ method }) => method),
        [Method.Stored, Method.Stored],
      )
    })

    it('compresses many small payloads together', async () => {
      const values = Array.from({ length: 200 }, (_, i) => Float32Array.of(i % 7, 0.5, 0.25, 1))
      const { byteLength } = await write({ values })

      ok(byteLength < 200 * 16 * 0.2, `${byteLength} of ${200 * 16}`)
    })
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
