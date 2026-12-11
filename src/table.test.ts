import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getKind } from './binary.js'
import { document, parse, plain, stored, structure } from './fixture.test.js'
import read from './read.js'
import { decodeStrings, getTable, MIN_TABLE_ROWS, type TableColumn } from './table.js'
import { type BJSRecord, Column, Kind, Tag, type WriteOptions } from './types.js'
import write from './write.js'

const roundTrip = async (record: BJSRecord, options?: WriteOptions) =>
  read(await write(record, options), options)

/** `count` rows of one column, `key`, holding what `cell` gives each row. */
const rows = (cell: (index: number) => unknown, count = MIN_TABLE_ROWS, key = 'a') =>
  Array.from({ length: count }, (_, index) => ({ [key]: cell(index) }) as BJSRecord)

/** The one column of a table of `cell`, which must be one. */
function getColumn(cell: (index: number) => unknown, count?: number): TableColumn {
  const columns = getTable(rows(cell, count), new Map())
  ok(columns)
  return columns[0]!
}

/** Type, scale, and each part's kind and default filter. */
const describeColumn = ({ type, scale, parts }: TableColumn) => ({
  type: Column[type],
  scale,
  parts: parts.map(({ value, filter }) => [Kind[getKind(value)!], filter]),
})

describe('table columns', () => {
  it('stores integers in the narrowest kind, with delta when they walk', () => {
    deepStrictEqual(describeColumn(getColumn((i) => i, 100)), {
      type: 'Number',
      scale: 0,
      parts: [['Uint8', { delta: true }]],
    })
    deepStrictEqual(describeColumn(getColumn((i) => (i * 7919) % 300)), {
      type: 'Number',
      scale: 0,
      parts: [['Uint16', { shuffle: 'element' }]],
    })
    deepStrictEqual(getColumn((i) => -1 - i).parts[0]!.value.constructor, Int8Array)
    deepStrictEqual(getColumn((i) => (-1 - i) * 1000).parts[0]!.value.constructor, Int16Array)
    deepStrictEqual(getColumn((i) => i * 2 ** 20).parts[0]!.value.constructor, Uint32Array)
    deepStrictEqual(getColumn((i) => (-1 - i) * 2 ** 20).parts[0]!.value.constructor, Int32Array)
    deepStrictEqual(describeColumn(getColumn((i) => 1.7e12 + i * 1000)), {
      type: 'Number',
      scale: 0,
      parts: [['BigInt64', { delta: true, shuffle: 'element' }]],
    })
  })

  it('stores values of a few decimals as scaled integers', () => {
    const column = getColumn((i) => [19.99, 0.05, 1234.5, 7][i % 4])

    deepStrictEqual(describeColumn(column), {
      type: 'Decimal',
      scale: 2,
      parts: [['Uint32', { shuffle: 'element' }]],
    })
    deepStrictEqual([...column.parts[0]!.value].slice(0, 4), [1999, 5, 123450, 700])
    strictEqual(getColumn((i) => [1.005, 2.5, -3.125][i % 3]).scale, 3)
  })

  it('stores other numbers as the narrowest float that holds them all', () => {
    const kind = (cell: (index: number) => number) => {
      const { type, parts } = getColumn(cell)
      strictEqual(type, Column.Number)
      return Kind[getKind(parts[0]!.value)!]
    }

    strictEqual(
      kind((i) => (i ? 1 : -0)),
      'Float16',
    )
    strictEqual(
      kind((i) => (i ? 1 : NaN)),
      'Float16',
    )
    strictEqual(
      kind((i) => Math.fround(Math.PI * i)),
      'Float32',
    )
    strictEqual(
      kind((i) => Math.PI * i),
      'Float64',
    )
    strictEqual(
      kind((i) => 2 ** 60 + i * 2 ** 10),
      'Float64',
    )
  })

  it('stores bigints, booleans and strings', () => {
    deepStrictEqual(describeColumn(getColumn((i) => BigInt(i) - 4n)).parts, [
      ['BigInt64', { shuffle: 'element' }],
    ])
    deepStrictEqual(describeColumn(getColumn((i) => 2n ** 63n + BigInt(i))).parts, [
      ['BigUint64', { delta: true, shuffle: 'element' }],
    ])
    deepStrictEqual(describeColumn(getColumn((i) => i % 3 === 0)), {
      type: 'Boolean',
      scale: 0,
      parts: [['Uint8', {}]],
    })

    const words = getColumn((i) => `word ${i}`)
    deepStrictEqual(describeColumn(words), {
      type: 'String',
      scale: 0,
      parts: [
        ['Uint8', {}],
        ['Uint8', {}],
      ],
    })
    deepStrictEqual([...words.parts[0]!.value], Array(8).fill(6))

    deepStrictEqual(describeColumn(getColumn((i) => ['red', 'green', 'blue'][i % 3])), {
      type: 'Dictionary',
      scale: 0,
      parts: [
        ['Uint8', {}],
        ['Uint8', {}],
        ['Uint8', {}],
      ],
    })
  })

  it('counts string lengths in UTF-8 bytes, a surrogate pair as four', () => {
    const column = getColumn((i) => `${['a', 'é', '中', '😀'][i % 4]}${i}`, 16)
    deepStrictEqual([...column.parts[0]!.value].slice(0, 4), [2, 3, 4, 5])
  })

  it('makes wide lengths and indices wide, and shuffles them', () => {
    const long = getColumn((i) => 'x'.repeat(300 + i))
    deepStrictEqual(describeColumn(long).parts[0], ['Uint16', { shuffle: 'element' }])

    const [kind, filter] = describeColumn(getColumn((i) => `${i % 400}`, 1000)).parts[2]!
    strictEqual(kind, 'Uint16')
    strictEqual((filter as { shuffle: string }).shuffle, 'element')
  })

  it('leaves out an array that is not a table', () => {
    const none = (value: unknown[], seen = new Map<object, number>()) =>
      strictEqual(getTable(value, seen), undefined)

    const row = { a: 1 }

    none(rows((i) => i, MIN_TABLE_ROWS - 1))
    none([1, ...rows((i) => i)])
    none([...rows((i) => i), 1])
    none(rows(() => ({})))
    none(Array.from({ length: 8 }, () => ({})))
    none(rows((i) => (i ? 1 : undefined)))
    none(rows((i) => (i ? (i % 2 ? 1 : 'one') : null)))
    none(rows((i) => (i ? 1 : 'one')))
    none(rows((i) => (i ? 'a' : '\ud800')))
    none(rows((i) => 2n ** 64n * BigInt(i)))
    none(rows((i) => -(2n ** 63n) * BigInt(i)))
    none([...rows((i) => i), { b: 1 }])
    none([...rows((i) => i), { a: 1, b: 1 }])
    none([...Array.from({ length: 8 }, () => ({ a: 1, b: 2 })), { b: 2, a: 1 }])
    none([row, ...rows((i) => i), row])
    none([row, ...rows((i) => i)], new Map([[row, 1]]))
    none([new Map(), ...rows((i) => i)])
  })

  it('skips the keys a record skips', () => {
    const columns = getTable(
      rows((i) => i).map((row) => ({ ...row, skipped: undefined, method() {} })),
      new Map(),
    )
    deepStrictEqual(
      columns?.map(({ key }) => key),
      ['a'],
    )
  })
})

describe('nullable columns', () => {
  it('stores a validity bitmap, then the present cells alone', () => {
    const column = getColumn((i) => (i % 3 ? i : null))

    strictEqual(column.type, Column.Number | Column.Nullable)
    deepStrictEqual(
      column.parts.map(({ value, filter }) => [Kind[getKind(value)!], [...value], filter]),
      [
        ['Uint8', [0b10110110], {}],
        ['Uint8', [1, 2, 4, 5, 7], {}],
      ],
    )
  })

  it('leaves a column without null as it is', () => {
    strictEqual(getColumn((i) => i).type, Column.Number)
  })

  it('stores a column of nothing but null as an empty number column', () => {
    const column = getColumn(() => null, 9)

    strictEqual(column.type, Column.Number | Column.Nullable)
    deepStrictEqual(
      column.parts.map(({ value }) => [...value]),
      [[0, 0], []],
    )
  })

  it('counts a dictionary over the present cells', () => {
    const column = getColumn((i) => (i % 4 ? 'x' : null), 9)

    strictEqual(column.type, Column.Dictionary | Column.Nullable)
    deepStrictEqual(
      column.parts.map(({ value }) => [...value]),
      [[0b11101110, 0], [1], [0x78], [0, 0, 0, 0, 0, 0]],
    )
  })

  it('writes the flag on the type, then the scale, then the bitmap', async () => {
    const bytes = await write({ v: rows((i) => (i % 3 ? i + 0.5 : null)) })

    deepStrictEqual(structure(bytes).slice(-8), [
      Tag.Table,
      0x08,
      0x01,
      0x01,
      Column.Decimal | Column.Nullable,
      0x01,
      0x00,
      0x01,
    ])
  })

  it('round-trips null in every column type, across byte boundaries', async () => {
    const value = {
      v: Array.from({ length: 21 }, (_, i) => {
        const empty = i % 3 === 0 || i === 8 || i === 15

        return {
          id: empty ? null : i,
          price: empty ? null : [19.99, 0.05][i % 2]!,
          float: empty ? null : Math.PI * i,
          big: empty ? null : BigInt(i) << 40n,
          flag: empty ? null : i % 2 === 0,
          name: empty ? null : `name ${i}`,
          kind: empty ? null : ['red', 'blue'][i % 2]!,
          none: null,
        }
      }),
    }

    const bytes = await write(value)

    ok(structure(bytes).includes(Tag.Table))
    deepStrictEqual(await read(bytes), value)
    deepStrictEqual(await read(await write(value, { search: true })), value)
  })
})

describe('write table', () => {
  it('writes the column, its key and its payload', async () => {
    const bytes = await write({ v: rows((i) => i) })

    deepStrictEqual(
      structure(bytes),
      // prettier-ignore
      [
        0x02, 0x02, 0x76, 0x02, 0x61,
        0x01, Kind.Uint8, 0x00, 0x00, 0x08,
        0x31, 0x00, Tag.Table, 0x08, 0x01, 0x01, Column.Number, 0x00,
      ],
    )
    deepStrictEqual(parse(bytes).blocks[1]!.bytes, [0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('writes a decimal scale after its type', async () => {
    deepStrictEqual(structure(await write({ v: rows((i) => i + 0.5) })).slice(-7), [
      Tag.Table,
      0x08,
      0x01,
      0x01,
      Column.Decimal,
      0x01,
      0x00,
    ])
  })

  it('writes rows one by one with tables: false', async () => {
    const value = { v: rows((i) => i) }
    ok(!structure(await write(value, { tables: false })).includes(Tag.Table))
  })

  it('asks pack for number columns at their key, and for nothing else', async () => {
    const asked: unknown[] = []

    await write(
      { v: rows((i) => i).map((row, i) => ({ ...row, s: `${i}`, b: true, d: i + 0.5 })) },
      {
        pack: (value, path) => {
          asked.push([value.constructor.name, path])
          return undefined
        },
      },
    )

    deepStrictEqual(asked, [
      ['Uint8Array', ['v', 'a']],
      ['Uint8Array', ['v', 'd']],
    ])
  })

  it('stores every column raw with pack: false', async () => {
    const value = { v: rows((i) => i).map((row, i) => ({ ...row, s: `${i}`, b: true })) }
    const bytes = await write(value, { pack: false })

    ok(
      parse(bytes)
        .blocks.slice(1)
        .every(({ method }) => method === 0),
    )
    deepStrictEqual(await read(bytes), value)
  })
})

describe('read table', () => {
  it('round-trips every column type, keys in order', async () => {
    const value = {
      v: Array.from({ length: 100 }, (_, i) => ({
        id: i,
        time: 1.7e12 + i * 997,
        price: [19.99, 0.05, 1234.5][i % 3]!,
        float: Math.PI * i,
        half: i % 2 ? -0 : NaN,
        big: BigInt(i) * 2n ** 40n,
        huge: 2n ** 63n + BigInt(i),
        flag: i % 3 === 0,
        name: `${['a', 'é', '中', '😀'][i % 4]} ${i}`,
        kind: ['', 'red', 'green'][i % 3]!,
        ['__proto__']: i,
      })),
    }

    const back = await roundTrip(value)

    deepStrictEqual(back, value)
    deepStrictEqual(Object.keys((back.v as BJSRecord[])[0]!), Object.keys(value.v[0]!))
    strictEqual(Object.getPrototypeOf((back.v as BJSRecord[])[0]), Object.prototype)
    ok(structure(await write(value)).includes(Tag.Table))
  })

  it('round-trips with search', async () => {
    const value = { v: rows((i) => (i * 37) % 11, 500) }
    deepStrictEqual(await roundTrip(value, { search: true }), value)
  })

  it('numbers the array and its rows, so references to them hold', async () => {
    const list = rows((i) => i)
    const back = await roundTrip({ list, first: list[3]!, again: list })

    strictEqual(back.first, (back.list as BJSRecord[])[3])
    strictEqual(back.again, back.list)

    // A row met before the array keeps the array out of a table, and stays one object.
    const before = await roundTrip({ first: list[3]!, list })
    strictEqual(before.first, (before.list as BJSRecord[])[3])
  })
})

/**
 * `{ v: table }` over keys `v` and `a`: the payload descriptors, each `[kind, length]` of a raw
 * payload in data block 0, then the table after its tag, and the data block's bytes.
 */
const table = (descriptors: number[][], body: number[], data: number[] = []) =>
  document(
    stored([
      0x02,
      0x02,
      0x76,
      0x02,
      0x61,
      descriptors.length,
      ...descriptors.flatMap(([kind, length]) => [kind!, 0x00, 0x00, length!]),
      0x31,
      0x00,
      Tag.Table,
      ...body,
    ]),
    stored(data),
  )

/** A one-column table of two rows over one payload of the kind and bytes given. */
const column = (type: Column, kind: Kind, data: number[], ...extra: number[]) =>
  table([[kind, data.length]], [0x02, 0x01, 0x01, type, ...extra, 0x00], data)

describe('read table refuses', () => {
  it('reads a table made by hand', async () => {
    deepStrictEqual(await read(column(Column.Number, Kind.Uint8, [5, 6])), {
      v: [{ a: 5 }, { a: 6 }],
    })
    deepStrictEqual(await read(column(Column.Decimal, Kind.Int8, [0x85, 7], 0x02)), {
      v: [{ a: -1.23 }, { a: 0.07 }],
    })
    deepStrictEqual(await read(column(Column.Boolean, Kind.Uint8, [0, 1])), {
      v: [{ a: false }, { a: true }],
    })
  })

  it('a table of no columns', async () => {
    await rejects(
      read(plain([0x01, 0x02, 0x76, 0x00, 0x31, 0x00, Tag.Table, 0xff, 0xff, 0x03, 0x00])),
      TypeError,
    )
  })

  it('a column of another length than the table', async () => {
    await rejects(
      read(table([[Kind.Uint8, 3]], [0x02, 0x01, 0x01, Column.Number, 0x00], [1, 2, 3])),
      RangeError,
    )
  })

  it('a payload of a kind the column does not take', async () => {
    await rejects(read(column(Column.Number, Kind.Uint8Clamped, [1, 2])), TypeError)
    await rejects(read(column(Column.Number, Kind.ArrayBuffer, [1, 2])), TypeError)
    await rejects(read(column(Column.Decimal, Kind.Float16, [1, 2], 0x01)), TypeError)
    await rejects(read(column(Column.BigInt, Kind.Uint8, [1, 2])), TypeError)
    await rejects(read(column(Column.Boolean, Kind.Int8, [1, 0])), TypeError)
  })

  it('an unknown column type', async () => {
    await rejects(read(column(6 as Column, Kind.Uint8, [1, 2])), TypeError)
  })

  it('a boolean other than 0 or 1', async () => {
    await rejects(read(column(Column.Boolean, Kind.Uint8, [1, 2])), TypeError)
  })

  it('a decimal scale of 0 or past 15', async () => {
    await rejects(read(column(Column.Decimal, Kind.Uint8, [1, 2], 0x00)), RangeError)
    await rejects(read(column(Column.Decimal, Kind.Uint8, [1, 2], 0x10)), RangeError)
  })

  it('a 64-bit number past a safe integer', async () => {
    const cells = (high: number) => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, high, 0]

    deepStrictEqual(await read(column(Column.Number, Kind.BigInt64, cells(0x1f))), {
      v: [{ a: 0 }, { a: 0x1f * 2 ** 48 }],
    })
    await rejects(read(column(Column.Number, Kind.BigInt64, cells(0x20))), RangeError)
    await rejects(read(column(Column.Decimal, Kind.BigUint64, cells(0x20), 0x01)), RangeError)
  })

  it('a key twice, or past the dictionary', async () => {
    const cells = [[Kind.Uint8, 2]]
    const twice = [0x02, 0x02, 0x01, Column.Number, 0x00, 0x01, Column.Number, 0x00]

    await rejects(read(table(cells, twice, [1, 2])), TypeError)
    await rejects(read(table(cells, [0x02, 0x01, 0x02, Column.Number, 0x00], [1, 2])), RangeError)
  })

  it('a nullable column made by hand, and ones that do not add up', async () => {
    const nullable = (bitmap: number[], values: number[], rows = 2, type = Column.Number) =>
      table(
        [
          [Kind.Uint8, bitmap.length],
          [Kind.Uint8, values.length],
        ],
        [rows, 0x01, 0x01, type | Column.Nullable, 0x00, 0x01],
        [...bitmap, ...values],
      )

    deepStrictEqual(await read(nullable([0b10], [7])), { v: [{ a: null }, { a: 7 }] })
    deepStrictEqual(await read(nullable([0b00], [])), { v: [{ a: null }, { a: null }] })
    deepStrictEqual(await read(nullable([0xff, 0x01], Array(9).fill(1), 9, Column.Boolean)), {
      v: Array(9).fill({ a: true }),
    })

    // The bitmap one byte short or long, a bit past the last row, too few or many values.
    await rejects(read(nullable([0xff], Array(8).fill(1), 9)), RangeError)
    await rejects(read(nullable([0b11, 0], [7, 8])), RangeError)
    await rejects(read(nullable([0b111], [7, 8])), TypeError)
    await rejects(read(nullable([0b10], [7, 8])), RangeError)
    await rejects(read(nullable([0b11], [7])), RangeError)
  })

  it('an unknown type with the nullable flag', async () => {
    await rejects(read(column((6 | Column.Nullable) as Column, Kind.Uint8, [1, 2])), TypeError)
  })

  it('a payload index past the table', async () => {
    await rejects(
      read(table([[Kind.Uint8, 2]], [0x02, 0x01, 0x01, Column.Number, 0x01], [1, 2])),
      RangeError,
    )
  })

  it('strings whose lengths do not add up to their bytes', async () => {
    const strings = (lengths: number[], bytes: number[]) =>
      table(
        [
          [Kind.Uint8, 2],
          [Kind.Uint8, bytes.length],
        ],
        [0x02, 0x01, 0x01, Column.String, 0x00, 0x01],
        [...lengths, ...bytes],
      )

    deepStrictEqual(await read(strings([1, 2], [0x61, 0x62, 0x63])), {
      v: [{ a: 'a' }, { a: 'bc' }],
    })
    await rejects(read(strings([1, 1], [0x61, 0x62, 0x63])), RangeError)
    await rejects(read(strings([2, 1], [0x61, 0xc3, 0xa9])), TypeError)
    await rejects(read(strings([1, 1], [0xc3, 0xa9])), TypeError)
    await rejects(read(strings([1, 2], [0x61, 0xc3, 0x28])), TypeError)
  })

  it('a dictionary index past its strings', async () => {
    const dictionary = (indices: number[]) =>
      table(
        [
          [Kind.Uint8, 1],
          [Kind.Uint8, 1],
          [Kind.Uint8, 2],
        ],
        [0x02, 0x01, 0x01, Column.Dictionary, 0x00, 0x01, 0x02],
        [1, 0x78, ...indices],
      )

    deepStrictEqual(await read(dictionary([0, 0])), { v: [{ a: 'x' }, { a: 'x' }] })
    await rejects(read(dictionary([0, 1])), RangeError)
  })

  it('rows deeper than maxDepth', async () => {
    const bytes = column(Column.Number, Kind.Uint8, [5, 6])

    await rejects(read(bytes, { maxDepth: 2 }), RangeError)
    deepStrictEqual(await read(bytes, { maxDepth: 3 }), { v: [{ a: 5 }, { a: 6 }] })
  })
})

describe('decodeStrings', () => {
  it('cuts one decoded text at each string', () => {
    const text = ['', 'a', 'é', '中文', '😀x', '']
    const bytes = new TextEncoder().encode(text.join(''))

    deepStrictEqual(decodeStrings([0, 1, 2, 6, 5, 0], bytes), text)
  })

  it('refuses a string that starts inside a character', () => {
    throws(() => decodeStrings([1, 3], new TextEncoder().encode('😀')), TypeError)
  })
})
