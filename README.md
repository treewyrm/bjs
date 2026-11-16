# BJS

A compact binary format for JSON-shaped records, plus bigint, typed arrays and raw `ArrayBuffer`.
It is built for sending mesh vertex data, index buffers and bitmaps over the network next to the
records that describe them.

- **Isomorphic.** It runs in Node 24+ and current browsers. It has no dependencies and uses only web
  standards (`CompressionStream`, `TextEncoder`, `Float16Array`).
- **Small output.** Every scalar takes its narrowest exact encoding: `0.5` is three bytes, `-1` is
  one, and `2n ** 40n` is eight. Small arrays, records and strings carry their length in the tag
  byte. Record keys are stored once per document, and a repeated string value is written once
  and referred to after that.
- **Packed binaries.** Typed arrays are run through a zigzag-delta and byte-shuffle filter, then
  deflated. The filter is chosen for their type, or for their record layout when you describe it.
  The packed form is kept only when it is smaller. On retail game meshes and motion capture, with
  the layout described, the result is 55–69% of the gzipped source file.
- **Checked.** Every document ends in a CRC-32, which is verified before parsing. A damaged or
  truncated document throws; it never reads as wrong data.
- **Small footprint.** About 15 KB minified, 5 KB gzipped.

## Usage

```ts
import { read, write } from '@treewyrm/bjs'

const bytes = await write({
  name: 'crate',
  lod: [{ distance: 0, positions: new Float32Array(/* … */), indices: new Uint16Array(/* … */) }],
  texture: { width: 256, height: 256, pixels: imageData.data }, // Uint8ClampedArray
  checksum: 0xdeadbeefn,
})

const record = await read(bytes) // ArrayBuffer, any typed array or a DataView
```

Both functions are async because the platform's deflate is a stream. Binary values passed to
`write` must not change until its promise settles.

## Values

| Writes                                                    | Reads back as              |
| --------------------------------------------------------- | -------------------------- |
| `null`, `boolean`, `number` (including −0, NaN, ±Infinity) | the same                   |
| `bigint` of any size                                      | `bigint`                   |
| `string`, including lone surrogates                       | `string`                   |
| array                                                     | array                      |
| plain object (prototype `Object.prototype` or `null`)     | plain object               |
| any typed array, `DataView`, `ArrayBuffer`                | the same type, owning a fresh buffer |
| `SharedArrayBuffer`                                       | `ArrayBuffer`              |
| `undefined`, function, symbol                             | left out of a record; `null` in an array |

The root must be a plain object. A `Date`, `Map`, class instance or cycle throws `TypeError`, and
the message names the path, for example `$.mesh.created`. Strings use whichever of UTF-8 and
UTF-16 is shorter, so CJK text costs two bytes a character rather than three.

## Compression

```ts
await write(record, {
  // false: store every binary raw. A function: choose per binary. Default true.
  pack: (value, path) => {
    // Interleaved vertices, 8 floats each: keep each component's bytes together.
    if (path.at(-1) === 'vertices') return { stride: 8, shuffle: 'record' }
    // Quantized rotation keys, 3 × int16: delta against the previous key.
    if (path.at(-1) === 'rotations') return { stride: 3, delta: true, shuffle: 'element' }
    if (path[0] === 'thumbnails') return false // already compressed, so don't try
    // undefined: the default for the type, used only at minPackLength bytes or more
  },
  minPackLength: 64,
})
```

The callback can return:

- `undefined` to use the default filter for the type, when the payload is at least `minPackLength`
  bytes;
- `true` to use the default filter at any size;
- `false` to store the payload raw;
- a filter, to use that filter at any size.

A filter sees the payload as records of `stride` elements, such as a vertex, a keyframe or a pixel:

| Field     | Effect                                                                                  |
| --------- | --------------------------------------------------------------------------------------- |
| `stride`  | Elements per record. Default 1.                                                         |
| `delta`   | Each element minus the same element of the previous record, zigzag-encoded.             |
| `shuffle` | `'element'` groups byte *n* of every element. `'record'` groups byte *n* of every record, so the components of interleaved data stop mixing. |

| Type                                   | Default filter               |
| -------------------------------------- | ---------------------------- |
| float arrays, `Int16Array`, `Int32Array`, `BigInt64Array` | shuffle by element |
| `Uint16Array`, `Uint32Array`, `BigUint64Array` (index buffers) | delta and shuffle by element |
| `Uint8ClampedArray` (as in `ImageData`) | stride 4 (RGBA) and delta   |
| `Uint8Array`, `Int8Array`, `ArrayBuffer`, `DataView` | deflate only     |

The defaults can't know a record layout, and describing it is usually the biggest gain. On retail
meshes, `{ stride: vertexSize, shuffle: 'record' }` was 12–30% smaller than the default. Delta at
the vertex stride made real meshes larger: their vertex order follows draw groups, not space.
Every filter is lossless for every type, floats included. [FORMAT.md](docs/FORMAT.md#packed) has
the exact steps, a table of what suits which data, and measurements.

## Reading

```ts
await read(bytes, { maxDepth: 256 }) // deepest nesting of arrays and records accepted
```

`read` throws `TypeError` for bytes that are not a valid document: wrong magic, a checksum mismatch
or an unknown tag. It throws `RangeError` for a value out of bounds: truncation, the depth limit or
a payload length mismatch. A packed payload must inflate to exactly its declared length, so a
compression bomb is cut off at that length. Every value returned is a copy, so the source buffer
can be reused.

## Wire format

See [docs/FORMAT.md](docs/FORMAT.md).

## Development

```sh
npm test          # node:test through tsx
npm run coverage  # with line, branch and function thresholds
npm run build     # tsdown → dist/
```

## License

MIT
