/**
 * Conformance vectors in `docs/vectors/`: a `.bjs` document and a `.json` description of what it
 * holds, in the tagged JSON of `docs/FORMAT.md`, for other implementations to test against.
 *
 * Each vector is checked three ways: its description is what the case below says, its document
 * reads back as the description, and writing the case again gives the same blocks. Blocks are
 * compared inflated, because deflate's exact bytes differ between zlib builds.
 *
 * `UPDATE_VECTORS=1 npm test` rewrites them.
 */
import { deepStrictEqual, ok, strictEqual } from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { parse } from './fixture.test.js'
import read from './read.js'
import type { BJSRecord, Dictionary, Extension, Filter, WriteOptions } from './types.js'
import write from './write.js'

const directory = new URL('../docs/vectors/', import.meta.url)
const update = process.env.UPDATE_VECTORS === '1'

/** An extension value of any type, as the vectors carry it: its type and what it encodes to. */
class Extended {
  constructor(
    readonly type: number,
    readonly value: unknown,
  ) {}
}

const extension = (type: number): Extension<Extended> => ({
  type,
  is: (value): value is Extended => value instanceof Extended && value.type === type,
  encode: (value) => value.value,
  decode: (value) => new Extended(type, value),
})

type Tagged = null | boolean | number | string | Tagged[] | { [key: string]: Tagged }

interface Options {
  pack?: boolean | Filter
  search?: boolean
  dictionary?: Dictionary
  extensions?: number[]
  tables?: boolean
}

interface Vector {
  description: string
  options?: Options
  value: Tagged
}

const binaries = {
  ArrayBuffer,
  DataView,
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
}

const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

/** A value in tagged JSON. An object met again is `$ref`, the path to where it was first met. */
function toTagged(root: unknown): Tagged {
  const seen = new Map<object, (string | number)[]>()

  const visit = (value: unknown, path: (string | number)[]): Tagged => {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
    if (typeof value === 'number')
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : { $number: Object.is(value, -0) ? '-0' : `${value}` }
    if (typeof value === 'bigint') return { $bigint: `${value}` }
    if (typeof value !== 'object') throw new TypeError(`${typeof value} in a vector`)

    const first = seen.get(value)
    if (first) return { $ref: first }
    seen.set(value, path)

    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      const view = ArrayBuffer.isView(value) ? value : new Uint8Array(value)
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
      return { $binary: value.constructor.name, hex: toHex(bytes) }
    }

    if (Array.isArray(value)) return value.map((item, index) => visit(item, [...path, index]))
    if (value instanceof Date) return { $date: visit(value.getTime(), path) }
    if (value instanceof Map)
      return {
        $map: [...value].map(([key, entry], index) => [
          visit(key, [...path, index, 0]),
          visit(entry, [...path, index, 1]),
        ]),
      }
    if (value instanceof Set)
      return { $set: [...value].map((item, index) => visit(item, [...path, index])) }
    if (value instanceof Extended)
      return { $extension: value.type, value: visit(value.value, path) }

    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, visit(entry, [...path, key])]),
    )
  }

  return visit(root, [])
}

/** The value a tagged description stands for, objects created before they are filled. */
function fromTagged(root: Tagged): unknown {
  const made = new Map<string, unknown>()

  const visit = (tagged: Tagged, path: (string | number)[]): unknown => {
    const remember = <T>(value: T): T => (made.set(JSON.stringify(path), value), value)

    if (tagged === null || typeof tagged !== 'object') return tagged
    if (Array.isArray(tagged)) {
      const result = remember<unknown[]>([])
      tagged.forEach((item, index) => result.push(visit(item, [...path, index])))
      return result
    }

    const { $number, $bigint, $binary, hex, $date, $map, $set, $extension, value, $ref } = tagged

    if ($ref !== undefined) return made.get(JSON.stringify($ref))
    if ($number !== undefined) return Number($number)
    if ($bigint !== undefined) return BigInt($bigint as string)
    if ($binary !== undefined) {
      const bytes = Uint8Array.from(Buffer.from(hex as string, 'hex'))
      const type = binaries[$binary as keyof typeof binaries]
      return remember(
        type === ArrayBuffer
          ? bytes.buffer
          : new (type as unknown as new (buffer: ArrayBuffer) => object)(bytes.buffer),
      )
    }
    if ($date !== undefined) return remember(new Date(visit($date, path) as number))
    if ($map !== undefined) {
      const result = remember(new Map())
      ;($map as Tagged[][]).forEach(([key, entry], index) =>
        result.set(visit(key!, [...path, index, 0]), visit(entry!, [...path, index, 1])),
      )
      return result
    }
    if ($set !== undefined) {
      const result = remember(new Set())
      ;($set as Tagged[]).forEach((item, index) => result.add(visit(item, [...path, index])))
      return result
    }
    if ($extension !== undefined)
      return remember(new Extended($extension as number, visit(value!, path)))

    const result = remember<Record<string, unknown>>({})
    for (const [key, entry] of Object.entries(tagged)) result[key] = visit(entry, [...path, key])
    return result
  }

  return visit(root, [])
}

const writeOptions = ({
  pack,
  search,
  dictionary,
  extensions = [],
  tables,
}: Options = {}): WriteOptions => ({
  pack: typeof pack === 'object' ? () => pack : pack,
  search,
  dictionary,
  extensions: extensions.map(extension),
  tables,
})

/** Every case: what it covers, the value, and the options it is written with. */
const cases: Record<string, () => { description: string; value: BJSRecord; options?: Options }> = {
  empty: () => ({ description: 'The smallest document: an empty root record.', value: {} }),

  numbers: () => ({
    description: 'Every number tag at its boundaries, and the floats JSON cannot hold.',
    value: {
      fixint: [0, 127, -1, -32],
      integers: [
        128,
        255,
        256,
        65535,
        65536,
        2 ** 32 - 1,
        -33,
        -128,
        -129,
        -32768,
        -32769,
        -(2 ** 31),
      ],
      floats: [0.5, 0.1, Math.fround(0.1), 2 ** 40, Number.MAX_SAFE_INTEGER, 5e-324],
      special: [-0, NaN, Infinity, -Infinity],
    },
  }),

  bigint: () => ({
    description: 'Bigints in the variable, signed 64-bit and unsigned 64-bit tags.',
    value: {
      values: [
        0n,
        -1n,
        128n,
        -129n,
        2n ** 47n,
        -(2n ** 63n),
        2n ** 64n - 1n,
        2n ** 64n,
        -(3n ** 50n),
      ],
    },
  }),

  strings: () => ({
    description:
      'FixString, String8, UTF-16 when shorter or when a lone surrogate needs it, a UTF-16 key, and the string table: references, and a one-byte string that never enters it.',
    value: {
      short: 'text',
      long: 'x'.repeat(40),
      cjk: '中文字',
      surrogate: 'a\ud800b',
      中文: ['repeated', 'repeated', 'a', 'a', '中文字'],
    },
  }),

  containers: () => ({
    description:
      'Fix and counted arrays and records, nested, with repeated keys. Written without tables, so that the list of records stays one.',
    options: { tables: false },
    value: {
      list: Array.from({ length: 16 }, (_, i) => ({ id: i })),
      record: Object.fromEntries(
        Array.from({ length: 16 }, (_, i) => [`k${i}`, i % 3 === 0 ? [] : {}]),
      ),
    },
  }),

  table: () => ({
    description:
      'An array of records stored by column: walking integers with delta, a 64-bit timestamp read as a number, a decimal, a float, a bigint and a boolean.',
    value: {
      rows: Array.from({ length: 12 }, (_, i) => ({
        id: 100 + i,
        time: 1_765_000_000_000 + i * 1500,
        price: [19.99, 0.05, 1234.5][i % 3]!,
        ratio: Math.PI * i,
        big: -(2n ** 40n) * BigInt(i),
        active: i % 3 !== 0,
      })),
    },
  }),

  'table-strings': () => ({
    description:
      'String columns: mostly unique values stored as they are, repeated ones as a dictionary, in UTF-8 of one to four bytes a character.',
    value: {
      rows: Array.from({ length: 12 }, (_, i) => ({
        name: `${['Ann', 'Émile', '中文', '😀'][i % 4]} ${i}`,
        colour: ['red', 'green', ''][i % 3]!,
      })),
    },
  }),

  'table-nullable': () => ({
    description:
      'Nullable columns: a validity bitmap, then only the present cells. A decimal keeps its scale before the bitmap, and a column of nothing but null is an empty number column.',
    value: {
      rows: Array.from({ length: 10 }, (_, i) => ({
        id: i % 4 ? i : null,
        price: i % 3 ? [19.99, 0.05][i % 2]! : null,
        kind: i === 9 ? null : ['red', 'blue'][i % 2]!,
        none: null,
      })),
    },
  }),

  'table-references': () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ n: i }))

    return {
      description:
        'The object table around a table: the array, then each row, take the next indices, so references to them hold.',
      value: { rows, third: rows[2]!, again: rows },
    }
  },

  references: () => {
    const shared = { name: 'shared' }
    const value: BJSRecord = { a: shared, b: shared, list: [shared] }
    value.self = value
    ;(value.list as unknown[]).push(value.list as never)

    return {
      description:
        'The object table: a shared record, a cycle to the root, an array holding itself.',
      value,
    }
  },

  builtins: () => {
    const map = new Map<unknown, unknown>([
      [1, 'one'],
      [{ key: true }, null],
    ])
    map.set('self', map)

    return {
      description:
        'Date (valid and invalid), a Map with non-string keys that holds itself, and a Set.',
      value: {
        dates: [new Date(0), new Date(1.7e12), new Date(NaN)],
        map,
        set: new Set(['a', 1, false]),
      } as never,
    }
  },

  'binary-raw': () => ({
    description: 'Every binary kind, stored raw in one shared block; one repeated as a reference.',
    options: { pack: false },
    value: (() => {
      const shared = Float32Array.of(1.5, -2)
      return {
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
        float32: shared,
        float64: Float64Array.of(Math.PI, -0),
        again: shared,
      }
    })(),
  }),

  'binary-filtered': () => ({
    description:
      'Default filters by kind (shuffle; delta and shuffle; RGBA delta), shared deflated blocks by kind and filter, and a payload of 32 KB in a block of its own.',
    value: {
      positions: Float32Array.from({ length: 300 }, (_, i) => Math.sin(i / 10)),
      indices: Uint16Array.from({ length: 300 }, (_, i) => (i * 7) % 101),
      pixels: Uint8ClampedArray.from({ length: 1024 }, (_, i) =>
        i % 4 === 3 ? 255 : (i >> 2) & 0xff,
      ),
      large: Float64Array.from({ length: 4096 }, (_, i) => i / 4),
    },
  }),

  'binary-record': () => ({
    description:
      'A caller filter: interleaved vertices of 8 floats, stride 8 with delta and record shuffle.',
    options: { pack: { stride: 8, delta: true, shuffle: 'record' } },
    value: { vertices: Float32Array.from({ length: 8 * 64 }, (_, i) => Math.cos(i)) },
  }),

  'structure-deflated': () => ({
    description: 'A structure large and repetitive enough to be deflated.',
    value: { lines: Array.from({ length: 30 }, (_, i) => `line ${i % 5} of the same text`) },
  }),

  dictionary: () => ({
    description: 'A preset dictionary: keys and strings by index, and its checksum in the header.',
    options: { dictionary: { keys: ['name', 'kind'], strings: ['mesh', 'texture'] } },
    value: { name: 'mesh', kind: 'texture', extra: ['mesh', 'other'] },
  }),

  extension: () => ({
    description: 'Extension values of types 3 and 200, one repeated as a reference.',
    options: { extensions: [3, 200] },
    value: (() => {
      const point = new Extended(3, [1, 2])
      return { points: [point, point], other: new Extended(200, { nested: 'value' }) } as never
    })(),
  }),
}

if (update) mkdirSync(directory, { recursive: true })

describe('vectors', () => {
  for (const [name, make] of Object.entries(cases))
    it(name, async () => {
      const { description, value, options } = make()
      const bytes = await write(value, writeOptions(options))
      const vector: Vector = { description, ...(options && { options }), value: toTagged(value) }

      if (update) {
        writeFileSync(new URL(`${name}.bjs`, directory), bytes)
        writeFileSync(new URL(`${name}.json`, directory), JSON.stringify(vector, null, 2) + '\n')
      }

      const stored = JSON.parse(readFileSync(new URL(`${name}.json`, directory), 'utf8')) as Vector
      const document = new Uint8Array(readFileSync(new URL(`${name}.bjs`, directory)))
      const readOptions = {
        dictionary: options?.dictionary,
        extensions: writeOptions(options).extensions,
      }

      deepStrictEqual(stored, vector, 'description')
      deepStrictEqual(await read(document, readOptions), fromTagged(stored.value), 'read')
      deepStrictEqual(toTagged(await read(document, readOptions)), stored.value, 'references')
      deepStrictEqual(parse(bytes), parse(document), 'blocks')
    })

  it('has no vector without a case', () => {
    const names = readdirSync(directory).map((file) => file.replace(/\.(bjs|json)$/, ''))

    deepStrictEqual(new Set(names), new Set(Object.keys(cases)))
    strictEqual(names.length, Object.keys(cases).length * 2)
    ok(names.length > 0)
  })
})
