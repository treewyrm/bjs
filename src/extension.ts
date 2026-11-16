import type { Extension } from './types.js'

/**
 * Extensions by type, checked: a type is the only thing a document says about which extension
 * wrote a value, so two with the same one could never be told apart.
 */
export function getExtensions(extensions: readonly Extension[]): Map<number, Extension> {
  const result = new Map<number, Extension>()

  for (const extension of extensions) {
    const { type } = extension

    if (!Number.isSafeInteger(type) || type < 0)
      throw new RangeError(`Extension type ${type} is not a non-negative integer`)
    if (result.has(type)) throw new RangeError(`Extension type ${type} is registered twice`)

    result.set(type, extension)
  }

  return result
}
