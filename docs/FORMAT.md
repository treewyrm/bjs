# BJS wire format, version 1

Every multi-byte number is little-endian. A **varint** is unsigned LEB128: seven bits a byte, low
group first, high bit set on every byte but the last. Readers accept at most eight bytes and at most
`Number.MAX_SAFE_INTEGER`.

## Document

```
offset  size     field
0       3        magic  'B' 'J' 'S'  (42 4A 53)
3       1        version             (01)
4       1        flags               bit 0: a dictionary id follows; bits 1–7 reserved, 0
5       4        dictionary id       only with flag bit 0
…       …        blocks, one after another; the first is the structure
end-4   4        CRC-32 of every preceding byte
```

The checksum is CRC-32/IEEE (reflected, polynomial `0xEDB88320`, initial and final XOR
`0xFFFFFFFF`), the one zlib, gzip and PNG use. Readers verify it before parsing anything else.

The smallest document, `{}`, is 14 bytes: `42 4A 53 01 00 | 00 03 00 00 30 | CRC`.

### Blocks

Blocks run from after the header to the checksum. There is always at least one.

```
u8       method          0 stored, 1 deflate
varint   byte length     of the decoded bytes
varint   stored length   deflate only
…        stored bytes    byte length of them when stored, stored length when deflated
```

Deflate is raw deflate (RFC 1951), with no zlib or gzip wrapper, since the document has its own
checksum. A deflated block must inflate to exactly its byte length. That length must also be at
most 1032 times its stored length, deflate's highest ratio. A reader checks this before it
allocates, so a document cannot claim a gigabyte out of a few bytes.

The method byte leaves room for brotli or zstd once the platforms' compression streams offer them.
A reader refuses a method it does not know.

The **first block is the structure**. Every other block is a **data block**, numbered from 0, and
holds payloads.

### Structure

The decoded bytes of the first block are, in order:

```
varint   key count
…        keys, in index order
varint   payload count
…        payload descriptors, in index order
…        root value          (must be a Record or FixRecord)
```

The root value must end exactly where the structure does.

### Key dictionary

Every distinct record key in the document is stored once, numbered in the order the writer first
met it. Records refer to keys by index. A [preset dictionary](#preset-dictionary)'s keys come first;
the document then stores only the keys it adds.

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
| `13`        | Binary         | varint index into the [payload table](#payloads)                 | binary   |
| `14`        | Ref            | varint index into the [object table](#object-table)              | object   |
| `15`        | StringRef      | varint index into the [string table](#string-table)              | string   |
| `16`        | Date           | one number value: milliseconds since the epoch                   | `Date`   |
| `17`        | Map            | varint count, then that many (key value, value) pairs            | `Map`    |
| `18`        | Set            | varint count, then that many values                              | `Set`    |
| `19`        | Extension      | varint type, then one value: what the extension encoded          | anything |
| `1A`–`1F`   | —              | reserved                                                         |          |
| `20`–`2F`   | FixArray       | count is `tag & 0x0F`, then the values                           | array    |
| `30`–`3F`   | FixRecord      | count is `tag & 0x0F`, then the pairs                            | object   |
| `40`–`5F`   | FixString      | UTF-8 of `tag & 0x1F` bytes                                      | string   |
| `60`–`7F`   | NegativeFixInt | value is `tag − 0x80`: −32 to −1                                 | number   |
| `80`–`FF`   | PositiveFixInt | value is `tag & 0x7F`: 0 to 127                                  | number   |

A reader treats a reserved tag as an error.

### String table

Repeated string values are written once and referred to after that. No table is stored: the reader
builds one as it goes, and the writer keeps the same count.

- A [preset dictionary](#preset-dictionary)'s strings start the table, at any length.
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

### Object table

An object referred to from more than one place is written once, and as a **Ref** after that, so
that it reads back as one object. That keeps shared values shared and lets a cycle close. Like the
string table, the object table is not stored: reader and writer count the same objects.

- Every **array, record, Date, Map, Set and Extension** value takes the next index when its tag is
  met, **before** its contents are read. A Ref inside a container can therefore refer to the
  container itself, or to any container still open around it, which is what a cycle is.
- The root record is index 0.
- A **Ref** reads as the object at that index. It adds nothing to the table.
- Binary values are not in this table: the [payload index](#payloads) does the same for them. One
  payload index always reads back as one object.
- An Extension value's slot is empty until its encoded value has been read and decoded. A Ref to an
  empty slot is an error, and so a cycle cannot pass through an extension value; the writer refuses
  one.

The writer uses a Ref for every object it meets again, even where the inline form is shorter, as
for an empty array: writing it again would read back as a second object.

### Date, Map and Set

- **Date** is followed by one value, which must be a number: the time in milliseconds since the
  epoch, NaN for an invalid date. The writer stores it as any number, so the epoch takes two bytes
  with its tag, and a present-day time ten.
- **Map** holds its entries in insertion order, key then value, each any value. Keys can be
  objects, references included.
- **Set** holds its values in insertion order.

### Extensions

An application stores a type the format does not know by registering an extension for it: a type
number of its choosing, a test for the values it covers, and a function each way between a value
and something the format does store. The document holds the type and the encoded value. A reader
refuses a type it has no extension for.

The type numbers are the application's to assign. Reader and writer must agree on them.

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
- **Objects.** An object met again is a Ref. Otherwise: a binary value is a payload; an array an
  array; an object whose prototype is `Object.prototype` or `null` a record; then a value a
  registered extension claims; then Map, Set and Date. Anything else is refused. Extensions are
  asked before Map, Set and Date, so one can take over those.
- **JSON semantics.** In a record, `undefined`, functions and symbols are left out. In an array, a
  Map or a Set they become Null, as do holes.

## Payloads

Binary values are kept out of the structure. Each distinct binary value is a **payload**: an entry
in the payload table, whose bytes lie in a data block. The structure refers to it by index.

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

Elements are little-endian. A view stores only its own range of its buffer. A `SharedArrayBuffer`
is stored, and reads back, as an `ArrayBuffer`. Subclasses, such as Node's `Buffer`, are stored as
the type they extend.

### Descriptor

```
u8       kind
u8       filter flags
varint   stride            only when the flags include delta or a record shuffle; 1 otherwise
varint   block             data block number
varint   byte length       a whole number of elements
```

Within a data block, its payloads lie back to back in payload index order and must fill it exactly.
Payload *i*'s bytes therefore start where the block's previous payload ended. A reader refuses a
block number past the last data block, a payload that runs past the end of its block, and a block
with bytes left over.

A reader decodes every payload before it reads the root value, and each payload reads back as one
object that owns its buffer.

### Filter

The filter sees the payload as **records** of `stride` elements: a vertex of eight floats, a
keyframe of three quantized components, an RGBA pixel of four bytes. Its two optional steps are
described by the flags byte and the stride:

```
flags   bit 0   delta
        bit 1   shuffle by element
        bit 2   shuffle by record      (never with bit 1)
        bits 3–7  reserved, must be 0
stride  varint, elements per record, at least 1
```

Encoding applies **delta** and then **shuffle**, and the result is what goes into the block.
Decoding reverses shuffle, then delta.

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

### How the writer packs

**Blocks.** Payloads are filtered, then sorted into blocks:

- A payload of **32 KB or more** gets a data block of its own. Deflate looks back only 32 KB, so it
  would gain nothing from neighbours, and a block of its own compresses in parallel with the rest.
- **Smaller payloads of the same kind and filter share a block**, in document order, up to 1 MB a
  block. They are the most alike, and deflate finds what repeats between them: thousands of short
  animation channels compress as one stream rather than thousands.
- Payloads to be stored raw share a stored block.

Every block of 64 bytes or more, the structure included, is deflated, and kept deflated only when
that is strictly smaller than storing it.

**Default filters.** These have no record layout to go on, so their stride is 1 except for RGBA.

| Kind                                | Filter                       | Why                                                       |
| ----------------------------------- | ---------------------------- | --------------------------------------------------------- |
| Float16/32/64, Int16/32, BigInt64   | shuffle by element           | sign and exponent bytes repeat; signed arrays are usually quantized interleaved components, where delta between neighbours is noise |
| Uint16/32, BigUint64                | delta, shuffle by element    | usually index buffers, which step through nearby vertices |
| Uint8Clamped                        | stride 4, delta              | `ImageData`: each RGBA channel against the last pixel's   |
| ArrayBuffer, DataView, Int8, Uint8  | none                         | nothing is known about the layout                         |

**Search.** Asked to search, the writer tries several filters instead of the default and keeps the
smallest: none, then the default's steps one at a time (shuffle, delta and shuffle; or delta, and
delta at stride 4 for RGBA). A caller can name its own candidates. A large payload is judged alone.
Small payloads that would share a block are judged together, all of a kind joined, which is how
they will be stored. Judged alone, a small payload's deflated size is mostly deflate's own overhead.

**Caller filters.** Only the caller knows the record layout, and naming it is where most of the
remaining gain is:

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

| Asset                                   | Source  | gzip -9 | BJS default   | `search: true` | layout described |
| --------------------------------------- | ------- | ------- | ------------- | -------------- | ---------------- |
| `rift_pylon.cmp`: 2 meshes, 3.5k vertices | 172 KB  | 66 KB   | 60 KB (91%)   | 60 KB (91%)    | 40 KB (61%)      |
| `no2_boss.cmp`: 4 meshes, 28k vertices    | 1128 KB | 560 KB  | 427 KB (76%)  | 425 KB (76%)   | 374 KB (67%)     |
| `bodygenericfemale.anm`, 11k channels as they are | 7753 KB | 4217 KB | 2886 KB (68%) | 2689 KB (64%) | 2194 KB (52%) |
| the same, columns pooled by hand          | 7753 KB | 4217 KB | 2723 KB (65%) | 2558 KB (61%) | 2135 KB (51%)    |

The animation's 11k channels write in about 80 ms (180 ms with search) and read in about 40 ms.
Before payloads shared blocks, the same document was 3682 KB and took 900 ms to write.

## Preset dictionary

Many small documents of one shape repeat the same keys and strings. Reader and writer can agree on
them beforehand, as a list of keys and a list of strings. Preset keys take key indices 0 onwards,
and preset strings take string table indices 0 onwards. The document then stores neither, and
refers to them by index.

A document written with a dictionary sets flag bit 0 and carries the dictionary's **id**: the
CRC-32 of its keys, then its strings, each list written as a varint count and then each string as a
[key](#key-dictionary) is. A reader without that dictionary, or with another, refuses the document.
Reading with the wrong one would otherwise put every preset index on the wrong text.

## Test vectors

[`vectors/`](vectors/) holds one `.bjs` document and one `.json` description for each feature. The
description gives the value in tagged JSON:

| JSON                                   | Value                                                    |
| -------------------------------------- | -------------------------------------------------------- |
| `null`, `true`, a finite number, a string, an array, an object | the same                         |
| `{ "$number": "-0" }`, `"NaN"`, `"Infinity"`, `"-Infinity"` | the number                          |
| `{ "$bigint": "123" }`                 | bigint                                                   |
| `{ "$binary": "Float32Array", "hex": "…" }` | that type over these bytes                          |
| `{ "$date": n }`                       | `Date` of that time; `n` may itself be tagged            |
| `{ "$map": [[key, value], …] }`        | `Map`                                                    |
| `{ "$set": [value, …] }`               | `Set`                                                    |
| `{ "$extension": type, "value": v }`   | an extension value: its type and what it encoded to      |
| `{ "$ref": [path…] }`                  | the object first met at that path: keys and indices from the root; a Map entry is its position, then 0 for the key or 1 for the value |

A description may also give the `options` it was written with: `pack` (`false`, or one filter for
every payload), `dictionary`, and `extensions` (the types in use). An implementation should read
every document as its description says. Writing the description should give the same blocks, though
deflated ones may differ in their compressed bytes between deflate implementations.

## Errors

| Error        | When                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------ |
| `TypeError`  | not a document (magic), checksum mismatch, unknown document flags, a missing or different dictionary, unknown block method, a damaged deflate stream, reserved tag, unknown kind, unknown or contradictory filter flags, an unknown extension type, a Ref into an extension value from inside it, a Date that is not a number, malformed UTF-8, a root that is not a record |
| `RangeError` | unsupported version, truncation, a varint out of range, an index past its table (key, string, object, payload or block), nesting deeper than `maxDepth`, a payload length that is not whole elements, a stride of 0, a record shuffle over a partial record, a payload past the end of its block, a block with bytes no payload claims, inflated length ≠ declared, a declared length deflate could not reach, bytes after the root |

The writer raises `TypeError` for a value it cannot store: an object no extension claims, or a
cycle back through an extension value. The message names the path, such as `$.mesh.created`. It
raises `RangeError` for a filter it could not store (a stride that is not a positive integer, an
unknown shuffle, a record shuffle over a partial record) and for an extension type that is not a
non-negative integer or is registered twice.
