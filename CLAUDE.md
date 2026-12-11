# CLAUDE.md

**BJS**: a compact binary JSON format with bigint, typed arrays, raw `ArrayBuffer`, `Date`, `Map`,
`Set`, shared references, cycles, user extensions and columnar tables. Payload compression is aimed at mesh
vertices, index buffers, animation and RGBA bitmaps. It has one entry point (`read`, `write`, the
`Tag`/`Kind`/`Method`/`Column` enums, `VERSION`, `MAGIC`) and no dependencies. The wire
specification is [docs/FORMAT.md](docs/FORMAT.md); any change to the bytes changes that document
and `VERSION`.

## Commands

```sh
npm test          # node --import tsx --test "src/**/*.test.ts"
npm run coverage  # thresholds: lines 95, branches 90, functions 95 (types.ts excluded: declarations)
npm run build     # tsdown, platform neutral
npx tsc --noEmit && npx prettier --check src
UPDATE_VECTORS=1 npm test   # after a wire change: rewrites docs/vectors
```

## Layout

| File             | Role                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `types.ts`       | `Tag`, `Kind`, `Method`, `Column`, public types, `Extension`, `Dictionary`, options |
| `record.ts`      | what a record is, its written keys, `__proto__`-safe assignment          |
| `table.ts`       | whether an array is a table, each column's type, kind and default filter; string column decoding |
| `bufferview.ts`  | growable little-endian cursor, varints, bounds-checked reads             |
| `binary.ts`      | binary value ↔ kind ↔ bytes                                              |
| `filter.ts`      | zigzag delta and element/record shuffle, default filter per kind, flags |
| `compression.ts` | raw deflate through `CompressionStream`, length-capped inflate, `MAX_RATIO` |
| `dictionary.ts`  | key encoding, preset dictionary id                                       |
| `extension.ts`   | extension list checks                                                    |
| `string.ts`      | UTF-8 or UTF-16LE, whichever is shorter; the string-table threshold      |
| `crc32.ts`       | CRC-32/IEEE                                                              |
| `write.ts`       | one synchronous pass to the structure, then filter choice, grouping into blocks, deflate in parallel |
| `read.ts`        | CRC first, every block inflated in parallel, then payloads and the root in one synchronous pass |

## Invariants

- **Isomorphic.** Nothing outside `*.test.ts` imports `node:` or touches a Node global.
  `index.test.ts` enforces this. Tests may use `node:zlib` as an independent oracle.
- **The reader accepts any valid encoding; the writer emits the shortest.** Encoding choices
  belong in `write.ts` and are pinned by golden bytes in `write.test.ts`.
- **The string table is implicit.** The reader appends every inline string value of
  `MIN_SHARED_LENGTH` bytes or more, and the writer must count exactly the same strings, including
  a string it writes inline again. A mismatch makes every later reference point at the wrong
  string, and the checksum cannot catch it.
- **The object table is implicit too.** Every array, record, Date, Map, Set and extension value
  takes the next index as its tag is met, before its contents. Writer and reader must number the
  same objects in the same order, or every `Ref` after the first difference points elsewhere.
- **Tables number their rows.** A table's array takes its object index, then each row the next
  one, in order. A row met before the array keeps the array out of a table.
- **Table cells are checked, not trusted.** Rows are made only after every column has proved to
  hold exactly the row count (a nullable one, exactly what its validity bitmap marks present, with
  no bit set past the last row), and a table of no columns is refused. A Decimal is chosen only when
  the reader's division gives back each value exactly, as the stored integer (−0 never does).
- **Binaries are payloads.** A binary value is a payload index into the structure's table; one
  index reads back as one object. Payloads fill their blocks exactly, in index order.
- **Never trust a declared length.** Every count and length is bounds-checked against the bytes
  that remain, and inflate is capped at the declared length, which is itself capped at
  `MAX_RATIO` times the stored bytes before anything is allocated.
- **Decoded binaries own their buffer** from offset 0, so they are aligned and hold on to nothing
  larger than themselves.

## Code style

The same as `~/Desktop/freelancer` (see its `docs/refs/ARCHITECTURE.md`):

- Prettier with single quotes, no semicolons and width 100, for code only and never `.md`.
- `.js` import extensions and `import type` for type-only imports.
- Numeric wire codes are a TS `enum` with PascalCase members; exported constants are
  SCREAMING_SNAKE.
- Absence is `undefined`. JSON `null` is a value.
- The codec is a bare `read`/`write`.
- JSDoc says *why*.
