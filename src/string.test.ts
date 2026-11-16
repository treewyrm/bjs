import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeUTF16, decodeUTF8, encodeString } from './string.js'

const roundTrip = (value: string) => {
  const { bytes, utf16 } = encodeString(value)
  return utf16 ? decodeUTF16(bytes) : decodeUTF8(bytes)
}

describe('encodeString', () => {
  it('chooses UTF-8 for ASCII', () => {
    deepStrictEqual(encodeString('abc'), {
      bytes: Uint8Array.of(0x61, 0x62, 0x63),
      length: 3,
      utf16: false,
    })
  })

  it('chooses UTF-8 for the empty string', () => {
    const { length, utf16 } = encodeString('')

    strictEqual(length, 0)
    strictEqual(utf16, false)
  })

  // Three bytes a character in UTF-8, two in UTF-16.
  it('chooses UTF-16 for CJK', () => {
    const { bytes, length, utf16 } = encodeString('中文字')

    strictEqual(utf16, true)
    strictEqual(length, 3)
    strictEqual(bytes.byteLength, 6)
    strictEqual(roundTrip('中文字'), '中文字')
  })

  // An astral character is four bytes either way, and a tie goes to UTF-8.
  it('keeps UTF-8 on a tie', () => {
    strictEqual(encodeString('😀').utf16, false)
    strictEqual(roundTrip('😀'), '😀')
  })

  it('chooses UTF-16 for a lone surrogate, and keeps it', () => {
    for (const value of ['\ud800', 'a\udfffb', '\udc00\ud800']) {
      strictEqual(encodeString(value).utf16, true)
      strictEqual(roundTrip(value), value)
    }
  })

  it('round-trips a string longer than one decoding chunk', () => {
    const value = '中'.repeat(20000) + '\ud800'

    strictEqual(roundTrip(value), value)
  })
})

describe('decodeUTF16', () => {
  it('reads from an odd offset', () => {
    const bytes = Uint8Array.of(0xff, 0x2d, 0x4e, 0x87, 0x65)

    strictEqual(decodeUTF16(bytes.subarray(1)), '中文')
  })
})

describe('decodeUTF8', () => {
  it('throws on a malformed sequence', () => {
    throws(() => decodeUTF8(Uint8Array.of(0xc3)), TypeError)
  })
})
