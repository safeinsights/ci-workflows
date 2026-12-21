import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { changesScope, FOCUS, fill, finderFocus } from '../../ai-code-review/prompt.mjs'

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
        assert.deepEqual(keys(read('prompts/finder.md')), ['DESCRIPTION', 'FOCUS', 'PR', 'REPO', 'RULES', 'SCOPE', 'TITLE'])
        assert.deepEqual(keys(read('prompts/verifier.md')), ['FINDINGS', 'PR', 'REPO', 'RULES', 'SCOPE'])
    })
})

describe('changesScope', () => {
    it('names the diff, or the PR change at both commits after an approval', () => {
        assert.equal(changesScope('/tmp/r.diff', null, 'Review'), 'The changes to review are the unified diff in /tmp/r.diff.')
        const since = changesScope('/tmp/s.diff', { login: 'ann', sha: 'abc' }, 'Check')
        assert.match(since, /approved an earlier commit \(abc\)/)
        assert.match(since, /Check only how the change at the head differs from the approved change\./)
        assert.match(since, /Code that is in neither change comes from the base branch/)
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
