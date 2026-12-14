import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildDecision, validateDecision } from '../../ai-code-review/decision.mjs'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const judgement = { impact: 'low', guide: 'default', votes: ['low', 'low', 'low'], reach: ['one screen'], reasons: 'r' }
const open = [{ fingerprint: 'x' }, { fingerprint: 'y', severity: 'pre_existing' }, { fingerprint: 'z', severity: 'pre_existing' }]
const input = { repo: 'o/r', pr: 7, head: HEAD, base: BASE, depth: 'standard', round: 2, open, ruleChanges: [], judgement }

describe('buildDecision', () => {
    it('counts open findings by severity', () => {
        assert.deepEqual(buildDecision(input), {
            version: 1,
            repo: 'o/r',
            pr: 7,
            head: HEAD,
            base: BASE,
            depth: 'standard',
            round: 2,
            openImportant: 1,
            openPreExisting: 2,
            ruleChanges: [],
            judge: judgement,
        })
    })
})

describe('validateDecision', () => {
    const good = buildDecision(input)
    it('accepts a built decision and returns only known fields', () => {
        assert.deepEqual(validateDecision({ ...good, extra: 'x' }), good)
    })
    it('refuses wrong types and values', () => {
        for (const bad of [
            null,
            'text',
            { ...good, version: 2 },
            { ...good, head: 'abc' },
            { ...good, pr: '7' },
            { ...good, depth: 'huge' },
            { ...good, openImportant: -1 },
            { ...good, ruleChanges: [3] },
            { ...good, judge: { ...judgement, impact: 'tiny' } },
            { ...good, judge: { ...judgement, guide: 'mine' } },
            { ...good, judge: { ...judgement, votes: 'low' } },
        ]) {
            assert.equal(validateDecision(bad), null, JSON.stringify(bad))
        }
    })
})
