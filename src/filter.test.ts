import { deepStrictEqual, throws } from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  applyFilter,
  decodeFilter,
  delta,
  encodeFilter,
  getCandidates,
  getFilter,
  isStrided,
  resolveFilter,
  revertFilter,
  shuffle,
  undelta,
  unshuffle,
} from './filter.js'
import { type Filter, Kind } from './types.js'

describe('shuffle', () => {
  it('groups bytes into planes by significance', () => {
    deepStrictEqual([...shuffle(Uint8Array.of(1, 2, 3, 4, 5, 6), 2)], [1, 3, 5, 2, 4, 6])
  })

  it('is undone by unshuffle', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(96))

    for (const width of [1, 2, 4, 8, 12, 32])
      deepStrictEqual(unshuffle(shuffle(bytes, width), width), bytes)
  })
})

describe('delta', () => {
  it('zigzags the difference: small steps either way become small numbers', () => {
    const bytes = Uint8Array.of(10, 11, 10, 8, 8)

    delta(bytes, 1, 1)
    deepStrictEqual([...bytes], [10, 2, 1, 3, 0])
  })

  it('wraps a difference across the full range', () => {
    const bytes = Uint8Array.of(0, 255, 0)

    delta(bytes, 1, 1)
    deepStrictEqual([...bytes], [0, 1, 2])
  })

  it('compares each element with the same element of the previous record', () => {
    const values = Uint16Array.of(10, 20, 13, 24, 15, 19)

    delta(new Uint8Array(values.buffer), 2, 2)
    deepStrictEqual([...values], [10, 20, 6, 8, 4, 9])
  })

  it('zigzags 64-bit elements', () => {
    const values = BigUint64Array.of(5n, 4n, 2n ** 64n - 1n)

    delta(new Uint8Array(values.buffer), 8, 1)
    deepStrictEqual([...values], [5n, 1n, 9n])
  })

  it('is undone by undelta at every width, including the extremes', () => {
    for (const [width, values] of [
      [1, Uint8Array.of(0, 255, 0, 128, 127, 1)],
      [2, Uint16Array.of(0, 65535, 0, 32768, 32767, 1)],
      [4, Uint32Array.of(0, 2 ** 32 - 1, 0, 2 ** 31, 2 ** 31 - 1, 1)],
      [8, BigUint64Array.of(0n, 2n ** 64n - 1n, 0n, 2n ** 63n, 2n ** 63n - 1n, 1n)],
    ] as const) {
      const bytes = new Uint8Array(values.slice().buffer)

      delta(bytes, width, 1)
      undelta(bytes, width, 1)
      deepStrictEqual(bytes, new Uint8Array(values.buffer), `width ${width}`)
    }
  })
})

describe('applyFilter', () => {
  it('is undone by revertFilter for every width, stride, delta and shuffle', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(240))

    for (const width of [1, 2, 4, 8])
      for (const stride of [1, 3, 5])
        for (const delta of [false, true])
          for (const shuffle of [undefined, 'element', 'record'] as const) {
            const filter = resolveFilter({ stride, delta, shuffle }, width, bytes.byteLength)
            const stored = decodeFilter(encodeFilter(filter), filter.stride)

            deepStrictEqual(
              revertFilter(applyFilter(bytes, width, filter), width, stored),
              bytes,
              `width ${width} stride ${stride} delta ${delta} shuffle ${shuffle}`,
            )
          }
  })

  it('shuffles by record: byte n of every record together', () => {
    const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)
    const filter = resolveFilter({ stride: 2, shuffle: 'record' }, 2, 8)

    deepStrictEqual([...applyFilter(bytes, 2, filter)], [1, 5, 2, 6, 3, 7, 4, 8])
  })

  it('leaves its input untouched', () => {
    const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)

    applyFilter(bytes, 2, resolveFilter({ delta: true, shuffle: 'element' }, 2, 8))
    deepStrictEqual([...bytes], [1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('reads from an unaligned view', () => {
    const bytes = Uint8Array.of(0, 1, 0, 2, 0, 4, 0).subarray(1)
    const filter = resolveFilter({ delta: true }, 2, 6)

    deepStrictEqual(revertFilter(applyFilter(bytes, 2, filter), 2, filter), bytes)
  })
})

describe('resolveFilter', () => {
  it('fills in a stride of 1 and no delta', () => {
    deepStrictEqual(resolveFilter({}, 4, 16), { stride: 1, delta: false })
    deepStrictEqual(resolveFilter({ shuffle: 'element' }, 4, 16), {
      stride: 1,
      delta: false,
      shuffle: 'element',
    })
  })

  it('refuses a stride that is not a positive integer', () => {
    for (const stride of [0, -1, 1.5, Infinity])
      throws(() => resolveFilter({ stride }, 1, 8), RangeError)
  })

  it('refuses a record shuffle over a partial record', () => {
    throws(() => resolveFilter({ stride: 3, shuffle: 'record' }, 4, 16), RangeError)
    resolveFilter({ stride: 3, shuffle: 'element' }, 4, 16)
    resolveFilter({ stride: 3, delta: true }, 4, 16)
  })

  it('refuses an unknown shuffle', () => {
    throws(() => resolveFilter({ shuffle: true as never }, 1, 8), RangeError)
  })
})

describe('encodeFilter', () => {
  it('packs delta and the two shuffles into flags', () => {
    const cases: [Filter, number][] = [
      [{}, 0x00],
      [{ delta: true }, 0x01],
      [{ shuffle: 'element' }, 0x02],
      [{ shuffle: 'record' }, 0x04],
      [{ delta: true, shuffle: 'record' }, 0x05],
    ]

    for (const [filter, flags] of cases) {
      deepStrictEqual(encodeFilter(filter), flags)
      deepStrictEqual(decodeFilter(flags, 3), resolveFilter({ stride: 3, ...filter }, 1, 9))
    }
  })

  it('stores a stride only for the steps that use it', () => {
    deepStrictEqual([0x00, 0x01, 0x02, 0x04, 0x05].map(isStrided), [false, true, false, true, true])
  })

  it('refuses unknown flags, and both shuffles at once', () => {
    throws(() => decodeFilter(0x08, 1), TypeError)
    throws(() => decodeFilter(0x06, 1), TypeError)
  })
})

describe('getFilter', () => {
  it('shuffles floats and signed integers', () => {
    for (const kind of [
      Kind.Float16,
      Kind.Float32,
      Kind.Float64,
      Kind.Int16,
      Kind.Int32,
      Kind.BigInt64,
    ])
      deepStrictEqual(getFilter(kind), { shuffle: 'element' })
  })

  it('deltas and shuffles wider unsigned integers', () => {
    for (const kind of [Kind.Uint16, Kind.Uint32, Kind.BigUint64])
      deepStrictEqual(getFilter(kind), { delta: true, shuffle: 'element' })
  })

  it('deltas clamped bytes per RGBA pixel', () => {
    deepStrictEqual(getFilter(Kind.Uint8Clamped), { stride: 4, delta: true })
  })

  it('leaves raw bytes to deflate alone', () => {
    for (const kind of [Kind.ArrayBuffer, Kind.DataView, Kind.Int8, Kind.Uint8])
      deepStrictEqual(getFilter(kind), {})
  })
})

describe('getCandidates', () => {
  it('always tries plain deflate, then the steps that suit the element width', () => {
    deepStrictEqual(getCandidates(Kind.Float32), [
      {},
      { shuffle: 'element' },
      { delta: true, shuffle: 'element' },
    ])
    deepStrictEqual(getCandidates(Kind.Uint8), [{}, { delta: true }])
    deepStrictEqual(getCandidates(Kind.Uint8Clamped), [
      {},
      { delta: true },
      { stride: 4, delta: true },
    ])
  })
})
