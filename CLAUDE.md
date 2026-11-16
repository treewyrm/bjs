# CLAUDE.md

**BJS**: a compact binary JSON format with bigint, typed arrays and raw `ArrayBuffer`, plus
per-payload compression aimed at mesh vertices, index buffers and RGBA bitmaps. It has one entry
point (`read`, `write`, the `Tag`/`Kind` enums, `VERSION`, `MAGIC`) and no dependencies. The wire
specification is [docs/FORMAT.md](docs/FORMAT.md); any change to the bytes changes that document
and `VERSION`.

## Commands

```sh
npm test          # node --import tsx --test "src/**/*.test.ts"
npm run coverage  # thresholds: lines 95, branches 90, functions 95 (types.ts excluded: declarations)
npm run build     # tsdown, platform neutral
npx tsc --noEmit && npx prettier --check src
```

## Layout

| File             | Role                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `types.ts`       | `Tag`, `Kind`, public types and options                                  |
| `bufferview.ts`  | growable little-endian cursor, varints, bounds-checked reads             |
| `binary.ts`      | binary value ↔ kind ↔ bytes                                              |
| `filter.ts`      | zigzag delta and element/record shuffle, default filter per kind, flags |
| `compression.ts` | raw deflate through `CompressionStream`, length-capped inflate           |
| `string.ts`      | UTF-8 or UTF-16LE, whichever is shorter; the string-table threshold      |
| `crc32.ts`       | CRC-32/IEEE                                                              |
| `write.ts`       | one synchronous pass; packed payloads are left as holes, filled after `Promise.all` |
| `read.ts`        | CRC first, then one synchronous pass; packed payloads fill placeholders after `Promise.all` |

## Invariants

- **Isomorphic.** Nothing outside `*.test.ts` imports `node:` or touches a Node global.
  `index.test.ts` enforces this. Tests may use `node:zlib` as an independent oracle.
- **The reader accepts any valid encoding; the writer emits the shortest.** Encoding choices
  belong in `write.ts` and are pinned by golden bytes in `write.test.ts`.
- **The string table is implicit.** The reader appends every inline string value of
  `MIN_SHARED_LENGTH` bytes or more, and the writer must count exactly the same strings, including
  a string it writes inline again. A mismatch makes every later reference point at the wrong
  string, and the checksum cannot catch it.
- **Never trust a declared length.** Every count and length is bounds-checked against the bytes
  that remain, and inflate is capped at the declared length.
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
