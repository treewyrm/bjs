import { deepStrictEqual, ok, rejects } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { deflate, inflate, MAX_RATIO } from './compression.js'

const sample = new TextEncoder().encode('abcabcabc'.repeat(200))

describe('deflate', () => {
  it('produces raw deflate that zlib reads', async () => {
    deepStrictEqual(new Uint8Array(inflateRawSync(await deflate(sample))), sample)
  })
})

describe('inflate', () => {
  it('reads raw deflate that zlib writes', async () => {
    deepStrictEqual(await inflate(deflateRawSync(sample), sample.byteLength), sample)
  })

  it('refuses output past the declared length', async () => {
    await rejects(inflate(await deflate(sample), sample.byteLength - 1), RangeError)
  })

  it('refuses output short of the declared length', async () => {
    await rejects(inflate(await deflate(sample), sample.byteLength + 1), RangeError)
  })

  it('rejects a damaged stream as a TypeError', async () => {
    await rejects(inflate(Uint8Array.of(0xff, 0xff, 0xff), 10), TypeError)
  })

  it('refuses a declared length deflate could not reach from the bytes it has', async () => {
    await rejects(inflate(Uint8Array.of(0x03, 0x00), 2 * MAX_RATIO + 1), {
      name: 'RangeError',
      message: /cannot inflate/,
    })
  })

  // The cap must never refuse what deflate really produces, at its densest.
  it('accepts the densest output zlib and the platform produce', async () => {
    const zeros = new Uint8Array(16 << 20)

    for (const packed of [deflateRawSync(zeros, { level: 9 }), await deflate(zeros)]) {
      ok(zeros.byteLength <= packed.byteLength * MAX_RATIO, `${packed.byteLength}`)
      deepStrictEqual((await inflate(packed, zeros.byteLength)).byteLength, zeros.byteLength)
    }
  })
})
