const encoder = new TextEncoder()

/** Fatal, so a malformed sequence that slipped past the checksum throws rather than reads as `�`. */
const decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * Shortest string value, in payload bytes, that enters the string table. A one-byte string is two
 * bytes inline, and no reference is shorter than that.
 */
export const MIN_SHARED_LENGTH = 2

/** Code units per `String.fromCharCode` call, under every engine's argument limit. */
const CHUNK = 0x2000

export interface EncodedString {
  /** Encoded bytes. */
  bytes: Uint8Array

  /** Length in code units of the encoding: bytes for UTF-8, 16-bit units for UTF-16. */
  length: number

  /** Whether {@link bytes} are UTF-16LE rather than UTF-8. */
  utf16: boolean
}

/**
 * Encodes a string as whichever of UTF-8 and UTF-16LE is shorter.
 *
 * UTF-16 wins for text mostly above U+07FF (CJK costs three bytes a character in UTF-8, two in
 * UTF-16), and is the only choice for a string with a lone surrogate: UTF-8 cannot carry one, and
 * `TextEncoder` would quietly replace it with U+FFFD.
 */
export function encodeString(value: string): EncodedString {
  if (value.isWellFormed()) {
    const bytes = encoder.encode(value)
    if (bytes.byteLength <= value.length * 2)
      return { bytes, length: bytes.byteLength, utf16: false }
  }

  const units = new Uint16Array(value.length)
  for (let i = 0; i < value.length; i++) units[i] = value.charCodeAt(i)

  return { bytes: new Uint8Array(units.buffer), length: units.length, utf16: true }
}

/** Decodes UTF-8 bytes. Throws `TypeError` on a malformed sequence. */
export const decodeUTF8 = (bytes: Uint8Array): string => decoder.decode(bytes)

/**
 * Decodes UTF-16LE bytes.
 *
 * By hand, not with `TextDecoder('utf-16le')`: the WHATWG decoder replaces lone surrogates with
 * U+FFFD, and keeping them is the reason a string was stored as UTF-16 in the first place.
 */
export function decodeUTF16(bytes: Uint8Array): string {
  // A copy, because the source offset need not be even and a Uint16Array view requires it.
  const units = new Uint16Array(bytes.slice().buffer)
  let value = ''

  for (let i = 0; i < units.length; i += CHUNK)
    value += String.fromCharCode(...units.subarray(i, i + CHUNK))

  return value
}
