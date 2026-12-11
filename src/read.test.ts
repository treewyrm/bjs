import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { deflated, document, holding, plain, reseal, seal, stored } from './fixture.test.js'
import read from './read.js'
import { type BJSRecord, type Extension, Kind, Tag, type WriteOptions } from './types.js'
import write from './write.js'

const roundTrip = async (record: BJSRecord, options?: WriteOptions) =>
  read(await write(record, options), options)

/** `{ v: … }` holding payload 0, with the descriptor and data blocks given. */
const binary = (descriptor: number[], ...blocks: number[][]) =>
  document(stored([0x01, 0x02, 0x76, 0x01, ...descriptor, 0x31, 0x00, Tag.Binary, 0x00]), ...blocks)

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

  it('reads a deflated structure', async () => {
    const structure = [0x01, 0x02, 0x76, 0x00, 0x31, 0x00, 0x5f, ...Array(31).fill(0x78)]

    deepStrictEqual(
      await read(document(deflated(structure, deflateRawSync(Uint8Array.from(structure))))),
      {
        v: 'x'.repeat(31),
      },
    )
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

describe('read references', () => {
  it('reads a repeated object back as the same object', async () => {
    const shared = { x: [1] }
    const result = await roundTrip({ a: shared, b: shared, list: [shared.x] })

    strictEqual(result.a, result.b)
    strictEqual((result.list as unknown[])[0], (result.a as BJSRecord).x)
  })

  it('reads a cycle back as a cycle', async () => {
    const record: BJSRecord = { name: 'root' }
    record.self = record
    record.list = [record]

    const result = await roundTrip(record)

    strictEqual(result.self, result)
    strictEqual((result.list as unknown[])[0], result)
  })

  it('reads a map and a set that hold themselves', async () => {
    const map = new Map<unknown, unknown>()
    const set = new Set<unknown>()
    map.set(map, set)
    set.add(set).add(map)

    const result = await roundTrip({ map, set } as never)
    const [key, value] = [...(result.map as Map<unknown, unknown>)][0]!

    strictEqual(key, result.map)
    strictEqual(value, result.set)
    deepStrictEqual([...(result.set as Set<unknown>)], [result.set, result.map])
  })

  it('reads a repeated binary back as the same object, and equal ones as distinct', async () => {
    const shared = new Float32Array(64).fill(1)
    const result = await roundTrip({ a: shared, b: shared, c: shared.slice(), d: shared.slice() })

    strictEqual(result.a, result.b)
    notStrictEqual(result.c, result.d)
    deepStrictEqual(result.c, result.d)
  })

  it('gives every empty payload a buffer of its own', async () => {
    const result = await roundTrip({ a: new ArrayBuffer(0), b: new ArrayBuffer(0) })

    notStrictEqual(result.a, result.b)
  })
})

describe('read built-in types', () => {
  it('round-trips dates, maps and sets', async () => {
    const record = {
      when: new Date(1.7e12),
      invalid: new Date(NaN),
      lookup: new Map<unknown, unknown>([
        [1, 'one'],
        [{ key: true }, [new Uint16Array(3)]],
      ]),
      tags: new Set(['a', 2, null]),
    }

    deepStrictEqual(await roundTrip(record as never), record)
  })
})

describe('read extensions', () => {
  class Image {
    constructor(
      readonly width: number,
      readonly pixels: Uint8ClampedArray,
    ) {}
  }

  const image: Extension<Image> = {
    type: 7,
    is: (value) => value instanceof Image,
    encode: ({ width, pixels }) => [width, pixels],
    decode: (value) => {
      const [width, pixels] = value as [number, Uint8ClampedArray]

      // Payloads are decoded before the structure, so an extension sees real binaries.
      ok(pixels instanceof Uint8ClampedArray)
      return new Image(width, pixels)
    },
  }

  it('decodes what the writer encoded', async () => {
    const value = new Image(2, new Uint8ClampedArray(8).fill(9))
    const result = await roundTrip({ images: [value, value] } as never, { extensions: [image] })
    const [first, second] = result.images as unknown as Image[]

    ok(first instanceof Image)
    deepStrictEqual(first, value)
    strictEqual(first, second)
  })

  it('refuses an extension type it has no handler for', async () => {
    await rejects(read(holding(Tag.Extension, 0x07, 0x80)), {
      name: 'TypeError',
      message: /Unknown extension type 7/,
    })
  })

  it('refuses a reference into an extension value from inside it', async () => {
    const extensions = [{ ...image, type: 0 }]

    await rejects(read(holding(Tag.Extension, 0x00, Tag.Ref, 0x01), { extensions }), TypeError)
  })
})

describe('read dictionary', () => {
  const dictionary = { keys: ['name', 'kind'], strings: ['mesh'] }

  it('round-trips with the same dictionary', async () => {
    const record = { name: 'mesh', kind: 'mesh', other: 'mesh' }

    deepStrictEqual(await roundTrip(record, { dictionary }), record)
    ok(
      (await write(record, { dictionary })).byteLength < (await write(record)).byteLength,
      'smaller',
    )
  })

  it('reads a document without a dictionary whatever the caller holds', async () => {
    deepStrictEqual(await read(await write({ name: 'mesh' }), { dictionary }), { name: 'mesh' })
  })

  it('refuses a document written with a dictionary, without it or with another', async () => {
    const bytes = await write({ name: 'mesh' }, { dictionary })

    await rejects(read(bytes), { name: 'TypeError', message: /written with a dictionary/ })
    await rejects(read(bytes, { dictionary: { keys: ['name'] } }), {
      name: 'TypeError',
      message: /another dictionary/,
    })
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

  it('round-trips every kind, packed with every filter, and searched', async () => {
    for (const pack of [
      {},
      { shuffle: 'element' },
      { delta: true },
      { stride: 3, delta: true, shuffle: 'element' },
      { stride: 1, delta: true, shuffle: 'record' },
    ] as const) {
      const record = samples()

      deepStrictEqual(await roundTrip(record, { pack: () => pack }), record, JSON.stringify(pack))
    }

    deepStrictEqual(await roundTrip(samples(), { search: true }), samples())
  })

  it('round-trips large payloads in their own blocks', async () => {
    const record = {
      positions: Float32Array.from({ length: 30000 }, (_, i) => Math.sin(i / 100)),
      indices: Uint32Array.from({ length: 30000 }, (_, i) => i ^ 3),
      pixels: new Uint8ClampedArray(256 * 256 * 4).map((_, i) => i % 7),
      list: [new Uint16Array(2000).fill(9), new BigInt64Array(500).fill(-5n)],
    }

    deepStrictEqual(await roundTrip(record), record)
  })

  it('returns arrays that own their whole buffer', async () => {
    const result = await roundTrip(
      {
        raw: new Float64Array(3),
        own: new Float64Array(8192),
        shared: [new Float64Array(64), new Float64Array(64).fill(1)],
        unshuffled: new Float64Array(64),
      },
      { pack: (_, path) => (path[0] === 'raw' ? false : path[0] === 'unshuffled' ? {} : true) },
    )

    for (const value of [
      result.raw,
      result.own,
      ...(result.shared as []),
      result.unshuffled,
    ] as Float64Array[]) {
      strictEqual(value.byteOffset, 0)
      strictEqual(value.buffer.byteLength, value.byteLength)
    }
  })

  it('reads payloads back to back in a block, in table order', async () => {
    const bytes = document(
      stored([
        ...[0x01, 0x02, 0x76, 0x02],
        ...[Kind.Uint8, 0x00, 0x00, 0x02],
        ...[Kind.Uint8, 0x00, 0x00, 0x03],
        ...[0x31, 0x00, 0x22, Tag.Binary, 0x01, Tag.Binary, 0x00],
      ]),
      stored([1, 2, 3, 4, 5]),
    )

    deepStrictEqual(await read(bytes), { v: [Uint8Array.of(3, 4, 5), Uint8Array.of(1, 2)] })
  })
})

describe('read refuses', () => {
  it('bytes that are not a document', async () => {
    await rejects(read(new Uint8Array(0)), TypeError)
    await rejects(read(new TextEncoder().encode('{"json": true}')), TypeError)
  })

  it('another version', async () => {
    const bytes = await write({})

    for (const version of [0, 3]) {
      bytes[3] = version
      await rejects(read(reseal(bytes)), RangeError)
    }
  })

  it('a table in a version 1 document, which reads otherwise', async () => {
    const v1 = (...bytes: number[]) => {
      const result = holding(...bytes)
      result[3] = 1
      return reseal(result)
    }

    deepStrictEqual(await read(v1(0x22, 0x81, 0x82)), { v: [1, 2] })
    await rejects(read(v1(Tag.Table, 0x00, 0x00)), TypeError)
  })

  it('a document with any bit flipped', async () => {
    const bytes = await write({ a: 'some text', b: [1, 2, 3] })

    for (let bit = 32; bit < bytes.byteLength * 8; bit += 7) {
      const damaged = bytes.slice()
      damaged[bit >> 3]! ^= 1 << (bit & 7)

      await rejects(read(damaged), TypeError, `bit ${bit}`)
    }
  })

  it('a truncated document, or one with no blocks', async () => {
    const bytes = await write({ a: 'some text' })

    await rejects(read(reseal(bytes.slice(0, -3))), RangeError)
    await rejects(read(seal(0x42, 0x4a, 0x53, 0x02, 0x00)), RangeError)
    await rejects(read(seal(0x42, 0x4a, 0x53, 0x02, 0x00, 0x00)), RangeError)
  })

  it('unknown document flags, or an unknown block method', async () => {
    await rejects(read(seal(0x42, 0x4a, 0x53, 0x02, 0x02, ...stored([0, 0, 0x30]))), TypeError)
    await rejects(read(seal(0x42, 0x4a, 0x53, 0x02, 0x00, 0x02, 0x03, 0, 0, 0x30)), TypeError)
  })

  it('bytes after the root', async () => {
    await rejects(read(plain([0x00, 0x00, 0x30, 0x80])), RangeError)
  })

  it('a root that is not a record', async () => {
    await rejects(read(plain([0x00, 0x00, 0x80])), TypeError)
    await rejects(read(plain([0x00, 0x00, Tag.Array, 0x00])), TypeError)
    await rejects(read(plain([0x00, 0x00, Tag.Ref, 0x00])), TypeError)
    await rejects(read(plain([0x00, 0x00])), TypeError)
  })

  it('a key index past the dictionary', async () => {
    await rejects(read(plain([0x01, 0x02, 0x76, 0x00, 0x31, 0x01, 0x80])), RangeError)
  })

  it('an unknown tag', async () => {
    await rejects(read(holding(0x1b)), TypeError)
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

  it('an object reference past the table', async () => {
    const { v } = await read(holding(0x21, Tag.Ref, 0x01))

    strictEqual((v as unknown[])[0], v)
    await rejects(read(holding(0x21, Tag.Ref, 0x02)), RangeError)
  })

  it('a date that is not a number', async () => {
    await rejects(read(holding(Tag.Date, 0x40)), TypeError)
  })

  it('a payload index past the table', async () => {
    await rejects(read(holding(Tag.Binary, 0x00)), RangeError)
  })

  it('an unknown binary kind', async () => {
    await rejects(read(binary([0x0e, 0x00, 0x00, 0x00], stored([]))), TypeError)
  })

  it('unknown or contradictory filter flags', async () => {
    for (const flags of [0x08, 0x06])
      await rejects(
        read(binary([Kind.Uint8, flags, 0x01, 0x00, 0x04], stored([1, 2, 3, 4]))),
        TypeError,
      )
  })

  it('a stride of zero, or a record shuffle over a partial record', async () => {
    await rejects(
      read(binary([Kind.Uint8, 0x01, 0x00, 0x00, 0x04], stored([1, 2, 3, 4]))),
      RangeError,
    )
    await rejects(
      read(binary([Kind.Uint8, 0x04, 0x03, 0x00, 0x04], stored([1, 2, 3, 4]))),
      RangeError,
    )
  })

  it('a payload that is not whole elements', async () => {
    await rejects(read(binary([Kind.Uint32, 0x00, 0x00, 0x03], stored([1, 2, 3]))), RangeError)
  })

  it('a payload in a block that does not exist, or past the end of its block', async () => {
    await rejects(read(binary([Kind.Uint8, 0x00, 0x01, 0x02], stored([1, 2]))), RangeError)
    await rejects(read(binary([Kind.Uint8, 0x00, 0x00, 0x03], stored([1, 2]))), RangeError)
  })

  it('a block with bytes no payload claims', async () => {
    await rejects(read(binary([Kind.Uint8, 0x00, 0x00, 0x02], stored([1, 2, 3]))), {
      name: 'RangeError',
      message: /no payload claims/,
    })
  })

  it('a block that inflates to another length than it declares', async () => {
    const zeros = Array(100).fill(0)
    const packed = deflateRawSync(new Uint8Array(100))

    deepStrictEqual(await read(binary([Kind.Uint8, 0x00, 0x00, 100], deflated(zeros, packed))), {
      v: new Uint8Array(100),
    })

    for (const length of [99, 101])
      await rejects(
        read(binary([Kind.Uint8, 0x00, 0x00, length], deflated(Array(length).fill(0), packed))),
        RangeError,
      )
  })

  // A declared length is allocated before inflating, so a lie about it must fail before that.
  it('a block that declares more than deflate could inflate it to', async () => {
    const huge = document(
      stored([0x00, 0x00, 0x30]),
      [0x01, 0x80, 0x80, 0x80, 0x80, 0x01, 0x02, 0x03, 0x00],
    )

    await rejects(read(huge), { name: 'RangeError', message: /cannot inflate/ })
  })

  it('a damaged deflate stream', async () => {
    await rejects(
      read(binary([Kind.Uint8, 0x00, 0x00, 10], [0x01, 10, 3, 0xff, 0xff, 0xff])),
      TypeError,
    )
  })

  it('nesting deeper than maxDepth', async () => {
    let value: BJSRecord = {}
    for (let i = 0; i < 300; i++) value = { value }

    const bytes = await write(value)

    await rejects(read(bytes), RangeError)
    await rejects(read(bytes, { maxDepth: 300 }), RangeError)
    deepStrictEqual(await read(bytes, { maxDepth: 301 }), value)
  })

  it('malformed UTF-8', async () => {
    await rejects(read(holding(0x41, 0xff)), TypeError)
  })

  it('a document whose block headers fail after a block started inflating', async () => {
    const damaged = [0x01, 10, 3, 0xff, 0xff, 0xff]

    await rejects(read(document(stored([0x00, 0x00, 0x30]), damaged, [0x02, 0x00])), {
      name: 'TypeError',
      message: /Unknown block method 2/,
    })
  })
})

/**
 * Damage the checksum cannot see — the writer's own bugs, or a document sealed after tampering —
 * must still fail as a `TypeError` or `RangeError`, and never hang, run away with memory, or read
 * as something.
 */
describe('read survives fuzzing', () => {
  /** Mulberry32: seeded, so that a failure can be replayed. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }

  const expect = async (bytes: Uint8Array, label: string) => {
    try {
      await read(bytes)
    } catch (error) {
      ok(error instanceof TypeError || error instanceof RangeError, `${label}: ${error}`)
    }
  }

  it('mutated documents', async () => {
    const shared = { name: 'shared', list: [1, 2.5, -3n] }
    const record: BJSRecord = {
      text: 'some text, some text',
      shared,
      again: shared,
      when: new Date(0) as never,
      map: new Map([['k', [shared]]]) as never,
      set: new Set([1, 'two']) as never,
      floats: Float32Array.from({ length: 64 }, (_, i) => Math.sin(i)),
      indices: Uint16Array.from({ length: 48 }, (_, i) => i ^ 5),
      raw: Uint8Array.of(1, 2, 3),
    }
    record.self = record

    for (const options of [{}, { pack: false }] as const) {
      const source = await write(record, options)
      const next = random(source.byteLength)

      for (let round = 0; round < 1000; round++) {
        const bytes = source.slice()

        for (let count = 1 + Math.floor(next() * 4); count > 0; count--)
          bytes[5 + Math.floor(next() * (bytes.byteLength - 9))] = Math.floor(next() * 256)

        await expect(reseal(bytes), `round ${round}`)
      }
    }
  })

  it('random bodies', async () => {
    const next = random(1)

    for (let round = 0; round < 1000; round++) {
      const body = Array.from({ length: Math.floor(next() * 64) }, () => Math.floor(next() * 256))

      await expect(seal(0x42, 0x4a, 0x53, 0x02, 0x00, 0x00, body.length, ...body), `round ${round}`)
    }
  })
})
