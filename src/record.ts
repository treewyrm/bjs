import type { BJSRecord, BJSValue } from './types.js'

/** Whether a value is skipped in a record and written as `null` in an array, as JSON does. */
export const isSkipped = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol'

/**
 * Whether an object is stored as a record: a plain object only. Anything with a prototype of its
 * own would not read back as what it was, so it must be an extension or a built-in type, and is
 * refused otherwise rather than flattened into its fields.
 */
export function isRecord(value: unknown): value is BJSRecord {
  if (typeof value !== 'object' || value === null) return false

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Keys a record is written with: its own, less those whose values are skipped. */
export const getKeys = (record: BJSRecord): string[] =>
  Object.keys(record).filter((key) => !isSkipped(record[key]))

/**
 * Sets a record entry. `__proto__` is defined rather than assigned, which would replace the
 * prototype instead of adding a key — a document must not be able to do that to its reader.
 */
export function assign(record: BJSRecord, key: string, value: BJSValue): void {
  if (key === '__proto__')
    Object.defineProperty(record, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  else record[key] = value
}
