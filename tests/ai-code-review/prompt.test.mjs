import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { FOCUS, fill, finderFocus } from '../../ai-code-review/prompt.mjs'

const read = (path) => readFileSync(new URL(`../../ai-code-review/${path}`, import.meta.url), 'utf8')

describe('fill', () => {
    it('replaces known keys and leaves unknown ones', () => {
        assert.equal(fill('{{A}} {{B}} {{zz}}', { A: 1 }), '1 {{B}} {{zz}}')
    })
    it('does not expand $ patterns or placeholders inside values', () => {
        assert.equal(fill('{{A}}|{{B}}', { A: '$& $1 {{B}}', B: 'b' }), '$& $1 {{B}}|b')
    })
})

describe('finderFocus', () => {
    it('gives one finder every focus', () => {
        for (const focus of FOCUS) assert.ok(finderFocus(0, 1).includes(focus))
    })
    it('gives each of several finders its own focus', () => {
        assert.deepEqual([0, 1, 2, 3].map((i) => finderFocus(i, 4)), FOCUS)
    })
    it('covers every focus with two finders', () => {
        const both = finderFocus(0, 2) + finderFocus(1, 2)
        for (const focus of FOCUS) assert.ok(both.includes(focus), focus)
    })
})

describe('templates', () => {
    it('use only the documented keys', () => {
        const keys = (text) => [...new Set([...text.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]))].sort()
        assert.deepEqual(keys(read('prompts/finder.md')), ['DESCRIPTION', 'DIFF_PATH', 'FOCUS', 'PR', 'REPO', 'RULES', 'TITLE'])
        assert.deepEqual(keys(read('prompts/verifier.md')), ['DIFF_PATH', 'FINDINGS', 'PR', 'REPO', 'RULES'])
    })
})

describe('schemas', () => {
    it('are strict JSON schemas', () => {
        for (const name of ['finder', 'verifier']) {
            const schema = JSON.parse(read(`schemas/${name}.json`))
            assert.equal(schema.additionalProperties, false)
            const item = Object.values(schema.properties)[0].items
            assert.equal(item.additionalProperties, false)
            assert.deepEqual([...item.required].sort(), Object.keys(item.properties).sort())
        }
    })
})
