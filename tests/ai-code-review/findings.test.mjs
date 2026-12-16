import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { safeRepoPath } from '../../ai-code-review/paths.mjs'
import {
    absorbOpen,
    capNits,
    countBySeverity,
    dropRepeats,
    fingerprint,
    mergeDuplicates,
    sortBySeverity,
    tallyVotes,
    validFinding,
} from '../../ai-code-review/findings.mjs'

const f = (over = {}) => ({ file: 'src/a.ts', line: 10, severity: 'important', summary: 'Null crash', evidence: 'e', ...over })
const exists = (path) => path === 'src/a.ts'

describe('safeRepoPath', () => {
    it('normalizes a relative path', () => {
        assert.equal(safeRepoPath('src/./a/../b.ts'), 'src/b.ts')
    })
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', '.', 'a\0b', 42, null]) {
        it(`rejects ${JSON.stringify(bad)}`, () => assert.equal(safeRepoPath(bad), null))
    }
})

describe('validFinding', () => {
    it('accepts and trims a good finding', () => {
        assert.deepEqual(validFinding(f({ summary: ' x ', evidence: ' y ' }), exists), f({ summary: 'x', evidence: 'y' }))
    })
    it('rejects a path outside the repo', () => assert.equal(validFinding(f({ file: '../../etc/passwd' }), () => true), null))
    it('rejects an absolute path', () => assert.equal(validFinding(f({ file: '/etc/passwd' }), () => true), null))
    it('rejects a missing file', () => assert.equal(validFinding(f({ file: 'nope.ts' }), exists), null))
    it('rejects line 0 and non-integers', () => {
        assert.equal(validFinding(f({ line: 0 }), exists), null)
        assert.equal(validFinding(f({ line: 1.5 }), exists), null)
    })
    it('rejects an unknown severity', () => assert.equal(validFinding(f({ severity: 'blocker' }), exists), null))
    it('rejects an empty summary', () => assert.equal(validFinding(f({ summary: '  ' }), exists), null))
    it('rejects a non-object', () => assert.equal(validFinding('x', exists), null))
})

describe('fingerprint', () => {
    it('ignores case and punctuation', () => {
        assert.equal(fingerprint(f({ summary: 'Null crash!' })), fingerprint(f({ summary: 'null  CRASH' })))
    })
    it('depends on the file', () => {
        assert.notEqual(fingerprint(f()), fingerprint(f({ file: 'src/b.ts' })))
    })
    it('is 16 hex characters', () => assert.match(fingerprint(f()), /^[0-9a-f]{16}$/))
})

describe('mergeDuplicates', () => {
    it('merges same file and severity within 3 lines, keeping the longer evidence', () => {
        const merged = mergeDuplicates([f({ evidence: 'short' }), f({ line: 13, evidence: 'much longer' })])
        assert.deepEqual(merged, [f({ line: 13, evidence: 'much longer' })])
    })
    it('keeps findings 4 lines apart', () => assert.equal(mergeDuplicates([f(), f({ line: 14 })]).length, 2))
    it('keeps nearby findings with different summaries', () => {
        const other = f({ line: 11, summary: 'Race between the two writes loses an update' })
        assert.equal(mergeDuplicates([f(), other]).length, 2)
    })
    it('merges nearby findings whose summaries share most words', () => {
        const a = f({ summary: 'The null user crashes the handler' })
        const b = f({ line: 12, summary: 'Handler crashes when the user is null', evidence: 'longer evidence' })
        assert.deepEqual(mergeDuplicates([a, b]), [b])
    })
    it('keeps different severities', () => assert.equal(mergeDuplicates([f(), f({ severity: 'nit' })]).length, 2))
})

describe('absorbOpen', () => {
    const open = { fingerprint: fingerprint(f()), file: 'src/a.ts', line: 10, summary: 'Null crash' }
    it('absorbs a matching finding within 3 lines and moves the open line', () => {
        assert.deepEqual(absorbOpen([f({ line: 13 })], [open]), { findings: [], open: [{ ...open, line: 13 }] })
    })
    it('keeps a matching finding more than 3 lines away as a new finding', () => {
        assert.deepEqual(absorbOpen([f({ line: 40 })], [open]), { findings: [f({ line: 40 })], open: [open] })
    })
    it('absorbs a Pre-existing finding only into a Pre-existing open finding', () => {
        const pre = { ...open, severity: 'pre_existing' }
        const found = f({ line: 11, severity: 'pre_existing' })
        assert.deepEqual(absorbOpen([found], [pre]), { findings: [], open: [{ ...pre, line: 11 }] })
        assert.deepEqual(absorbOpen([found], [open]), { findings: [found], open: [open] })
    })
})

describe('dropRepeats', () => {
    it('drops a finding reported in an earlier round', () => {
        assert.deepEqual(dropRepeats([f()], [fingerprint(f())], new Map()), [])
    })
    it('keeps a repeat whose line was added in this round', () => {
        assert.equal(dropRepeats([f()], [fingerprint(f())], new Map([['src/a.ts', new Set([10])]])).length, 1)
    })
})

describe('tallyVotes', () => {
    const items = [{ id: 'N1' }, { id: 'N2' }]
    it('keeps items with enough confirm votes, counting the first verdict of each set', () => {
        const sets = [
            [{ id: 'N1', verdict: 'confirm' }, { id: 'N2', verdict: 'reject' }, { id: 'N2', verdict: 'confirm' }],
            [{ id: 'N1', verdict: 'confirm' }, { id: 'N2', verdict: 'confirm' }],
            [{ id: 'N1', verdict: 'reject' }],
        ]
        assert.deepEqual(tallyVotes(items, sets, 2), [{ id: 'N1' }])
    })
})

describe('sort, cap and count', () => {
    const list = [f({ severity: 'nit', line: 1 }), f({ severity: 'pre_existing' }), f(), f({ severity: 'nit', line: 2 })]
    it('sorts important, pre-existing, nit', () => {
        assert.deepEqual(sortBySeverity(list).map((x) => x.severity), ['important', 'pre_existing', 'nit', 'nit'])
    })
    it('caps nits', () => assert.equal(capNits(sortBySeverity(list), 1).length, 3))
    it('counts by severity', () => assert.deepEqual(countBySeverity(list), { important: 1, pre_existing: 1, nit: 2 }))
})
