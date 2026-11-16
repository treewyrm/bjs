# BJS wire format, version 1

Every multi-byte number is little-endian. A **varint** is unsigned LEB128: seven bits a byte, low
group first, high bit set on every byte but the last. Readers accept at most eight bytes and at most
`Number.MAX_SAFE_INTEGER`.

## Document

```
offset  size     field
0       3        magic  'B' 'J' 'S'  (42 4A 53)
3       1        version             (01)
4       varint   key count
…       …        keys, in index order
…       …        root value          (must be a Record or FixRecord)
end-4   4        CRC-32 of every preceding byte
```

The checksum is CRC-32/IEEE (reflected, polynomial `0xEDB88320`, initial and final XOR
`0xFFFFFFFF`), the one zlib, gzip and PNG use. Readers verify it before parsing anything else.

### Key dictionary

Every distinct record key in the document is stored once, numbered in the order the writer first
met it. Records refer to keys by index.

```
varint   length × 2 + utf16
…        bytes: `length` bytes of UTF-8, or `length` 16-bit units of UTF-16LE when utf16 is 1
```

## Values

Each value is one tag byte and its payload.

| Tag         | Name           | Payload                                                          | Reads as |
| ----------- | -------------- | ---------------------------------------------------------------- | -------- |
| `00`        | Null           | —                                                                | `null`   |
| `01`        | False          | —                                                                | `false`  |
| `02`        | True           | —                                                                | `true`   |
| `03`        | Int8           | 1 byte                                                           | number   |
| `04`        | Uint8          | 1 byte                                                           | number   |
| `05`        | Int16          | 2 bytes                                                          | number   |
| `06`        | Uint16         | 2 bytes                                                          | number   |
| `07`        | Int32          | 4 bytes                                                          | number   |
| `08`        | Uint32         | 4 bytes                                                          | number   |
| `09`        | Float16        | 2 bytes, IEEE 754 binary16                                       | number   |
| `0A`        | Float32        | 4 bytes, binary32                                                | number   |
| `0B`        | Float64        | 8 bytes, binary64                                                | number   |
| `0C`        | BigInt64       | 8 bytes, signed                                                  | bigint   |
| `0D`        | BigUint64      | 8 bytes, unsigned                                                | bigint   |
| `0E`        | BigInt         | varint n, n bytes of two's complement (0 bytes is `0n`)          | bigint   |
| `0F`        | String8        | varint byte length, UTF-8                                        | string   |
| `10`        | String16       | varint unit count, UTF-16LE (two bytes a unit)                   | string   |
| `11`        | Array          | varint count, then that many values                              | array    |
| `12`        | Record         | varint count, then that many (varint key index, value) pairs     | object   |
| `13`        | Binary         | kind byte, varint byte length, bytes                             | binary   |
| `14`        | Packed         | kind byte, filter flags, varint stride, varint byte length, varint packed length, packed bytes | binary |
| `15`        | StringRef      | varint index into the [string table](#string-table)              | string   |
| `16`–`1F`   | —              | reserved                                                         |          |
| `20`–`2F`   | FixArray       | count is `tag & 0x0F`, then the values                           | array    |
| `30`–`3F`   | FixRecord      | count is `tag & 0x0F`, then the pairs                            | object   |
| `40`–`5F`   | FixString      | UTF-8 of `tag & 0x1F` bytes                                      | string   |
| `60`–`7F`   | NegativeFixInt | value is `tag − 0x80`: −32 to −1                                 | number   |
| `80`–`FF`   | PositiveFixInt | value is `tag & 0x7F`: 0 to 127                                  | number   |

A reader treats a reserved tag as an error.

### String table

Repeated string values are written once and referred to after that. No table is stored: the reader
builds one as it goes, and the writer keeps the same count.

- Every string value written **inline** (FixString, String8 or String16) whose payload is **2 bytes
  or more** is appended to the table, in document order. Shorter strings never enter it, because
  their inline form is no longer than a reference.
- A **StringRef** gives the index of an earlier entry and reads as that string. It adds nothing to
  the table.
- Keys are not in this table. They have the [key dictionary](#key-dictionary), and a value that
  equals a key is still written inline the first time.

The writer uses a reference only when it is strictly shorter than writing the string inline. Past
index 127 a reference takes three bytes, which is no shorter than a two-byte string inline. Such a
string is then written again, takes a second index, and the writer has to count that copy too.

On the motion-capture library in [the measurements](#measurements), the string table took the
script and bone names from 417 KB to 287 KB.

### How the writer chooses

The format admits more than one encoding of most values. The reader accepts any of them; the
writer always picks the shortest, by these rules.

- **number.** An integer (not −0) takes the first that holds it: a fixint, then Int8/Uint8,
  Int16/Uint16 or Int32/Uint32. Anything else takes the first of Float16, Float32 and Float64 that
  holds it exactly. −0, NaN and the infinities are Float16.
- **bigint.** When its two's complement needs six bytes or fewer, BigInt. Otherwise BigInt64 or
  BigUint64 if it fits in either, and BigInt if not. Small bigints therefore cost three bytes, not
  nine.
- **string.** UTF-16 when it is strictly shorter than UTF-8, or when the string holds a lone
  surrogate: UTF-8 cannot represent one. Otherwise FixString up to 31 bytes, then String8. Keys
  follow the same rule.
- **Array and record.** The Fix form up to 15 items or entries, then the counted form.
- **JSON semantics.** In a record, `undefined`, functions and symbols are left out. In an array
  they become Null, as do holes. Only plain objects, whose prototype is `Object.prototype` or
  `null`, are records. Any other object is refused.

## Binary payloads

### Kind

| Kind | Type                | Element bytes |
| ---- | ------------------- | ------------- |
| 0    | `ArrayBuffer`       | 1             |
| 1    | `DataView`          | 1             |
| 2    | `Int8Array`         | 1             |
| 3    | `Uint8Array`        | 1             |
| 4    | `Uint8ClampedArray` | 1             |
| 5    | `Int16Array`        | 2             |
| 6    | `Uint16Array`       | 2             |
| 7    | `Int32Array`        | 4             |
| 8    | `Uint32Array`       | 4             |
| 9    | `BigInt64Array`     | 8             |
| 10   | `BigUint64Array`    | 8             |
| 11   | `Float16Array`      | 2             |
| 12   | `Float32Array`      | 4             |
| 13   | `Float64Array`      | 8             |

Elements are little-endian. The byte length must be a whole number of elements. A view stores only
its own range of its buffer. A `SharedArrayBuffer` is stored, and reads back, as an `ArrayBuffer`.
Subclasses, such as Node's `Buffer`, are stored as the type they extend.

### Packed

A packed payload is the element bytes passed through a filter and then raw deflate (RFC 1951, with
no zlib or gzip wrapper, since the document has its own checksum). The *byte length* is the length
before compression, and the inflated output must be exactly that long.

The filter sees the payload as **records** of `stride` elements: a vertex of eight floats, a
keyframe of three quantized components, an RGBA pixel of four bytes. Its two optional steps are
described by a flags byte and the stride:

```
flags   bit 0   delta
        bit 1   shuffle by element
        bit 2   shuffle by record      (never with bit 1)
        bits 3–7  reserved, must be 0
stride  varint, elements per record, at least 1
```

Encoding applies **delta**, then **shuffle**, then deflate. Decoding inflates, then reverses
shuffle, then delta.

- **Delta.** Each element is read as an unsigned integer of the element's width (`width` bytes,
  `bits` = 8 × width). Working backwards from the last element, each element `e[i]` at or past
  `stride` becomes the zigzag of its signed difference from `e[i − stride]`:

  ```
  d = sign-extend((e[i] − e[i − stride]) mod 2^bits)
  e[i] = ((d << 1) ^ (d >> (bits − 1))) mod 2^bits
  ```

  The first `stride` elements are kept as they are. Floats are filtered as their bit patterns, so
  the step is exact for every kind. Zigzag maps small steps in either direction to small numbers
  (0, −1, 1, −2 … become 0, 1, 2, 3 …). A plain wrapped difference would turn every small step down
  into a run of `0xFF` high bytes.
- **Shuffle.** For `count` units of `unit` bytes, byte `b` of unit `i` moves to `b × count + i`.
  The result is every unit's first byte, then every unit's second byte, and so on. By element, the
  unit is the element width, and the step does nothing when that is 1. By record, the unit is
  `stride × width` and the byte length must be a whole number of records. Each byte plane is then
  also one component of the record, so interleaved attributes stop mixing.

The writer stores a payload packed only when the whole packed encoding is strictly smaller than the
raw one.

#### Default filters

Defaults have no record layout to go on, so their stride is 1 except for RGBA.

| Kind                                | Filter                       | Why                                                       |
| ----------------------------------- | ---------------------------- | --------------------------------------------------------- |
| Float16/32/64, Int16/32, BigInt64   | shuffle by element           | sign and exponent bytes repeat; signed arrays are usually quantized interleaved components, where delta between neighbours is noise |
| Uint16/32, BigUint64                | delta, shuffle by element    | usually index buffers, which step through nearby vertices |
| Uint8Clamped                        | stride 4, delta              | `ImageData`: each RGBA channel against the last pixel's   |
| ArrayBuffer, DataView, Int8, Uint8  | none                         | nothing is known about the layout                         |

By default only payloads of 64 bytes or more are packed. Only the caller knows the record layout,
and passing it through the `pack` callback is where most of the remaining gain is:

| Data                                         | Best filter                                   |
| -------------------------------------------- | --------------------------------------------- |
| interleaved vertices (any attribute mix)     | `{ stride: elementsPerVertex, shuffle: 'record' }` |
| quantized keyframes, interleaved components  | `{ stride: componentsPerKey, delta: true, shuffle: 'element' }` |
| position tracks                              | `{ stride: 3, delta: true, shuffle: 'record' }` |
| index buffers                                | the default                                   |
| time tracks that repeat across channels      | `{}`: plain deflate keeps the repeats whole   |

Delta at the vertex stride does **not** help real meshes. Their vertex order follows draw groups,
not space, so neighbouring vertices are not close together. It looks good only on synthetic grids.

### Measurements

These are retail Freelancer assets, read with `@treewyrm/freelancer`. The baseline is the source
file compressed with gzip -9.

| Asset                                   | Source | gzip -9 | BJS default | BJS with layout hints |
| --------------------------------------- | ------ | ------- | ----------- | --------------------- |
| `rift_pylon.cmp`: 2 meshes, 3.5k vertices | 172 KB | 66 KB   | 64 KB (98%) | 45 KB (68%)           |
| `no2_boss.cmp`: 4 meshes, 28k vertices    | 1128 KB | 560 KB | 437 KB (78%) | 384 KB (69%)        |
| `bodygenericfemale.anm`: 542k keyframes, pooled columns | 7753 KB | 4217 KB | 2923 KB (69%) | 2334 KB (55%) |

## Errors

| Error        | When                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------ |
| `TypeError`  | not a document (magic), checksum mismatch, reserved tag, unknown kind, unknown or contradictory filter flags, malformed UTF-8, a root that is not a record, a damaged deflate stream |
| `RangeError` | unsupported version, truncation, a varint out of range, a key index past the dictionary, a string reference past the table, nesting deeper than `maxDepth`, a payload length that is not whole elements, a stride of 0, a record shuffle over a partial record, inflated length ≠ declared, bytes after the root |

The writer raises `TypeError` for a value it cannot store (a cycle, or an object that is not plain)
and names its path, such as `$.mesh.created`. It raises `RangeError` for a filter it could not
store: a stride that is not a positive integer, an unknown shuffle, or a record shuffle over a
partial record.
