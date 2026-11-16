/**
 * Raw deflate (RFC 1951) through the web-standard compression streams, which Node and every
 * browser ship. Raw, not zlib or gzip: the document carries its own checksum, so their headers and
 * trailers would only add bytes to every payload.
 */
const FORMAT = 'deflate-raw'

/**
 * Most bytes one byte of deflate can stand for: a length-258 match takes at least two bits. A
 * declared length past that is a lie, refused before it is allocated.
 */
export const MAX_RATIO = 1032

/** A stream of the bytes. `Blob` copies, so the caller's buffer is free to change afterwards. */
const toStream = (bytes: Uint8Array): ReadableStream<BufferSource> =>
  new Blob([bytes as Uint8Array<ArrayBuffer>]).stream()

/** Compresses bytes with raw deflate. */
export async function deflate(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = toStream(bytes).pipeThrough(new CompressionStream(FORMAT))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * Decompresses raw deflate into exactly `byteLength` bytes.
 *
 * The length is the one the document declares, and output is checked against it as it arrives:
 * a payload that would inflate past it is cancelled there, and one that falls short is as corrupt
 * as one that overruns. The output is allocated up front, so a length deflate could not reach from
 * this many bytes is refused first.
 */
export async function inflate(
  bytes: Uint8Array,
  byteLength: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (byteLength > bytes.byteLength * MAX_RATIO)
    throw new RangeError(`${bytes.byteLength} bytes cannot inflate to the declared ${byteLength}`)

  const reader = toStream(bytes).pipeThrough(new DecompressionStream(FORMAT)).getReader()
  const result = new Uint8Array(byteLength)
  let offset = 0

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break

    if (value.byteLength > byteLength - offset) {
      await reader.cancel()
      throw new RangeError(`Packed payload inflates past its declared ${byteLength} bytes`)
    }

    result.set(value, offset)
    offset += value.byteLength
  }

  if (offset !== byteLength)
    throw new RangeError(
      `Packed payload inflates to ${offset} bytes, not the declared ${byteLength}`,
    )

  return result
}
