# BJS

A compact binary format for JSON-shaped records, plus bigint, typed arrays, raw `ArrayBuffer`,
`Date`, `Map`, `Set`, shared references and cycles. It is built for sending mesh vertex data, index
buffers, bitmaps and animation over the network next to the records that describe them.

- **Isomorphic.** It runs in Node 24+ and current browsers. It has no dependencies and uses only web
  standards (`CompressionStream`, `TextEncoder`, `Float16Array`).
- **Small output.** Every scalar takes its narrowest exact encoding: `0.5` is three bytes, `-1` is
  one, and `2n ** 40n` is eight. Keys, repeated strings and repeated objects are stored once and
  referred to after that. The structure is deflated when that is smaller.
- **Packed binaries.** Typed arrays are run through a zigzag-delta and byte-shuffle filter chosen for
  their type, or for their record layout when you describe it. Small ones of a kind are deflated
  together, so a thousand short arrays compress as one stream. On retail game meshes and motion
  capture, with the layout described, the result is 51–67% of the gzipped source file.
- **Graphs, not just trees.** An object referenced twice reads back as one object, and cycles work.
- **Checked.** Every document ends in a CRC-32, which is verified before parsing. A damaged,
  truncated or malicious document throws; it never reads as wrong data, and it cannot make the
  reader allocate more than deflate could produce from its bytes.
- **Small footprint.** About 22 KB minified, 7 KB gzipped.

## Usage

```ts
import { read, write } from '@treewyrm/bjs'

const bytes = await write({
  name: 'crate',
  lod: [{ distance: 0, positions: new Float32Array(/* … */), indices: new Uint16Array(/* … */) }],
  texture: { width: 256, height: 256, pixels: imageData.data }, // Uint8ClampedArray
  created: new Date(),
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
| `Date`, `Map`, `Set`                                      | the same type              |
| any typed array, `DataView`, `ArrayBuffer`                | the same type, owning a fresh buffer |
| `SharedArrayBuffer`                                       | `ArrayBuffer`              |
| a value an [extension](#extensions) claims                | what the extension decodes |
| `undefined`, function, symbol                             | left out of a record; `null` in an array, `Map` or `Set` |

The root must be a plain object. An object met twice, including a typed array, reads back as one
object, so shared values stay shared and cycles close. Any other object, such as a class instance,
throws `TypeError` unless an extension claims it, and the message names the path, for example
`$.mesh.created`. Strings use whichever of UTF-8 and UTF-16 is shorter, so CJK text costs two bytes
a character rather than three.

## Compression

```ts
await write(record, {
  // false: store every binary raw. A function: choose per binary. Default true.
  pack: (value, path) => {
    // Interleaved vertices, 8 floats each: keep each component's bytes together.
    if (path.at(-1) === 'vertices') return { stride: 8, shuffle: 'record' }
    // Quantized rotation keys, 3 × int16: delta against the previous key.
    if (path.at(-1) === 'rotations') return { stride: 3, delta: true, shuffle: 'element' }
    // Not sure: try both, keep the smaller.
    if (path.at(-1) === 'times') return [{}, { delta: true, shuffle: 'element' }]
    if (path[0] === 'thumbnails') return false // already compressed, so don't try
    // undefined: the default for the type
  },
  search: false, // true: the default tries several filters per type and keeps the smallest
})
```

The callback is asked once for each binary value, and can return:

- `undefined` or `true` to use the default filter for the type;
- `false` to store the payload raw;
- a filter, to use that filter;
- a list of filters, to try each and keep whichever compresses smallest.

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

Payloads under 32 KB of the same type and filter are deflated together, so there is no need to pool
small arrays by hand. A block is kept deflated only when that is smaller.

The defaults can't know a record layout, and describing it is usually the biggest gain. On retail
meshes, `{ stride: vertexSize, shuffle: 'record' }` was 12–32% smaller than the default. Delta at
the vertex stride made real meshes larger: their vertex order follows draw groups, not space.
`search: true` took a further 6–7% off the animation library, and next to nothing off the meshes,
for about twice the writing time.
Every filter is lossless for every type, floats included. [FORMAT.md](docs/FORMAT.md#payloads) has
the exact steps, a table of what suits which data, and measurements.

## Tables

An array of 8 or more records with the same keys, holding only numbers, bigints, booleans and
strings, is stored by column and reads back as the same array of records. There is nothing to do:

```ts
const bytes = await write({ rows }) // rows: [{ id: 1, price: 19.99, kind: 'red' }, …]
```

Each column takes the narrowest type that holds it exactly. Integers that walk, such as ids and
timestamps, are stored as their differences. Numbers of a few decimals, such as prices, are stored
as scaled integers, and repeated strings as a dictionary. On 200,000 generated rows this was half
the size of the same rows written one by one, and under half of gzipped JSON. A column may hold
`null`: a bitmap marks which cells are present, and only those are stored. A nested object, a
column of two types, or a key left `undefined` in some rows keeps an array out of a table and leaves
it as it was. `tables: false` turns tables
off. `pack` is asked about number columns at the array's path plus the column key.

## Extensions

Any other type can be stored by registering an extension on both sides, under a type number of your
choosing:

```ts
import type { Extension } from '@treewyrm/bjs'

const vector: Extension<Vector3> = {
  type: 0,
  is: (value) => value instanceof Vector3,
  encode: ({ x, y, z }) => [x, y, z],
  decode: (value) => new Vector3(...(value as [number, number, number])),
}

const bytes = await write(record, { extensions: [vector] })
const result = await read(bytes, { extensions: [vector] })
```

`encode` may return anything storable, typed arrays and other extension values included, and
`decode` receives it fully read. An extension value met twice reads back as one object. A cycle
back through an extension value is refused, because the reader cannot hand one out before it has
decoded it. Extensions are asked before `Map`, `Set` and `Date`, so one can take over those.

## Preset dictionary

Many small messages of the same shape repeat the same keys and strings. Agree on them beforehand
and a document refers to them by index:

```ts
const dictionary = { keys: ['type', 'id', 'position'], strings: ['player', 'projectile'] }

const bytes = await write(message, { dictionary })
const result = await read(bytes, { dictionary })
```

The document records a checksum of the dictionary, and a reader without it, or with another,
refuses the document.

## Reading

```ts
await read(bytes, {
  maxDepth: 256, // deepest nesting of arrays, records, maps, sets and extension values
  extensions: [vector],
  dictionary,
})
```

`read` throws `TypeError` for bytes that are not a valid document: wrong magic, a checksum
mismatch, an unknown tag or extension, or a missing dictionary. It throws `RangeError` for a value
out of bounds: truncation, the depth limit, an index past its table, or a payload length mismatch.
Every value returned is a copy, so the source buffer can be reused.

## Wire format

See [docs/FORMAT.md](docs/FORMAT.md). [docs/vectors/](docs/vectors/) has a document and a
description of it for every feature, to test another implementation against.

## Development

```sh
npm test                    # node:test through tsx
npm run coverage            # with line, branch and function thresholds
npm run build               # tsdown → dist/
UPDATE_VECTORS=1 npm test   # rewrite docs/vectors after a format change
```

## License

MIT
