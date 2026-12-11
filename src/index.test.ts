import { deepStrictEqual, doesNotMatch } from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import * as BJS from './index.js'

const sources = readdirSync(new URL('.', import.meta.url))
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  .map((name) => [name, readFileSync(new URL(name, import.meta.url), 'utf8')] as const)

describe('index', () => {
  it('exports the codec, its enums and constants', () => {
    deepStrictEqual(Object.keys(BJS).sort(), [
      'Column',
      'Kind',
      'MAGIC',
      'Method',
      'Tag',
      'VERSION',
      'read',
      'write',
    ])
  })
})

/**
 * The library runs unchanged in a browser only so long as it touches nothing Node-specific; the
 * tests run in Node, so nothing else would notice if it did.
 */
describe('isomorphism', () => {
  it('imports no Node module', () => {
    for (const [name, text] of sources) doesNotMatch(text, /from ['"]node:/, name)
  })

  it('uses no Node global', () => {
    for (const [name, text] of sources)
      doesNotMatch(text, /(?<![\w`])(Buffer|process|require|__dirname)\s*[.(]/, name)
  })
})
