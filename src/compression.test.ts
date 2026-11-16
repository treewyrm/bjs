import { deepStrictEqual, rejects } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { deflate, inflate } from './compression.js'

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

  it('rejects a damaged stream', async () => {
    await rejects(inflate(Uint8Array.of(0xff, 0xff, 0xff), 10))
  })
})
