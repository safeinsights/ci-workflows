import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readMarker, writeMarker } from '../../ai-code-review/marker.mjs'

const HEAD = 'a'.repeat(40)
const STATE = {
    head: HEAD,
    round: 2,
    open: [{ fingerprint: '0123456789abcdef', file: 'src/a.ts', line: 3, summary: 'Ends early --> and $& stays' }],
    fingerprints: ['0123456789abcdef'],
}

describe('marker', () => {
    it('keeps the severity of an open finding and refuses an unknown one', () => {
        const pre = { ...STATE, open: [{ ...STATE.open[0], severity: 'pre_existing' }] }
        assert.deepEqual(readMarker(writeMarker(pre)), pre)
        assert.equal(readMarker(writeMarker({ ...STATE, open: [{ ...STATE.open[0], severity: 'nit' }] })), null)
    })

    it('round-trips a state', () => {
        assert.deepEqual(readMarker(`text\n\n${writeMarker(STATE)}`), STATE)
    })

    it('escapes --> so the HTML comment does not end early', () => {
        const marker = writeMarker(STATE)
        assert.equal(marker.indexOf('-->'), marker.length - 3)
    })

    it('reads the last marker in the body', () => {
        const body = `${writeMarker({ ...STATE, round: 1 })}\n${writeMarker(STATE)}`
        assert.equal(readMarker(body).round, 2)
    })

    it('returns null for no marker, bad JSON or a bad state', () => {
        assert.equal(readMarker('no marker'), null)
        assert.equal(readMarker(undefined), null)
        assert.equal(readMarker('<!-- ai-code-review v5 {nope} -->'), null)
        assert.equal(readMarker(writeMarker({ ...STATE, head: 'short' })), null)
        assert.equal(readMarker(writeMarker({ ...STATE, round: 0 })), null)
        assert.equal(readMarker(writeMarker({ ...STATE, open: [{ file: 'x' }] })), null)
        assert.equal(readMarker(writeMarker({ ...STATE, fingerprints: [1] })), null)
        assert.equal(readMarker(writeMarker({ ...STATE, open: [{ ...STATE.open[0], evidence: 3 }] })), null)
    })

    it('round-trips a summary that contains the marker prefix', () => {
        const state = { ...STATE, open: [{ ...STATE.open[0], summary: 'see <!-- ai-code-review v5 {} --!> here' }] }
        assert.deepEqual(readMarker(`x\n${writeMarker(state)}`), state)
    })

    it('ignores a v4 marker', () => {
        assert.equal(readMarker('<!-- ai-code-review -->\n### AI code review'), null)
    })
})
