import { strictEqual } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crc32 as zlibCRC32 } from 'node:zlib'
import crc32 from './crc32.js'

const encoder = new TextEncoder()

describe('crc32', () => {
  it('matches the published check value', () => {
    strictEqual(crc32(encoder.encode('123456789')), 0xcbf43926)
  })

  it('is zero for no bytes', () => {
    strictEqual(crc32(new Uint8Array()), 0)
  })

  // zlib is the reference the table claims to share, so it is the oracle here.
  it('agrees with zlib on arbitrary bytes', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(4096))

    strictEqual(crc32(bytes), zlibCRC32(bytes))
  })

  it('continues from a running value', () => {
    const bytes = encoder.encode('hello, world')

    strictEqual(crc32(bytes.subarray(5), crc32(bytes.subarray(0, 5))), crc32(bytes))
  })
})
