import BufferView from './bufferview.js'
import crc32 from './crc32.js'
import { decodeUTF16, decodeUTF8, encodeString } from './string.js'
import type { Dictionary } from './types.js'

/** Header flag: the CRC-32 of a preset dictionary follows. */
export const DICTIONARY = 0x01

/**
 * Writes a key: its length and encoding in one varint, then its bytes. A key has no tag, and so
 * the low bit of the length says whether it is UTF-16.
 */
export function writeKey(view: BufferView, key: string): BufferView {
  const { bytes, length, utf16 } = encodeString(key)
  return view.writeVarint(length * 2 + (utf16 ? 1 : 0)).writeBytes(bytes)
}

/** Reads a key written by {@link writeKey}. */
export function readKey(view: BufferView): string {
  const header = view.readVarint()
  const length = Math.floor(header / 2)

  return header % 2 ? decodeUTF16(view.readBytes(length * 2)) : decodeUTF8(view.readBytes(length))
}

/**
 * Identity of a preset dictionary: the CRC-32 of its keys and strings, each list counted and
 * written as keys are. Reading with another dictionary would put every preset index on the wrong
 * text without a byte out of place, so the document carries this and the reader compares.
 */
export function getDictionaryId({ keys = [], strings = [] }: Dictionary): number {
  const view = BufferView.allocate()

  for (const list of [keys, strings]) {
    view.writeVarint(list.length)
    for (const value of list) writeKey(view, value)
  }

  return crc32(view.bytes)
}
