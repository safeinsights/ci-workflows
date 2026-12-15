import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { autoPass, changedPaths, verdictLine } from '../../ai-code-review/autopass.mjs'

const pull = { changed_files: 1, base: { ref: 'main', repo: { default_branch: 'main' } } }
const facts = {
    pull,
    membership: null,
    files: [{ filename: 'src/a.ts', additions: 3, deletions: 1 }],
    protectedPaths: ['src/lib/permissions.ts'],
    maxChangedLines: 400,
    openImportant: 0,
    openPreExisting: 0,
    ruleChanges: [],
    impact: 'low',
}
const ruleOf = (overrides) => autoPass({ ...facts, ...overrides }).rule

describe('autoPass', () => {
    it('passes when every rule passes', () => assert.deepEqual(autoPass(facts), { ok: true }))
    it('rule 1: refuses a PR that does not target the default branch', () => {
        assert.equal(ruleOf({ pull: { ...pull, base: { ref: 'dev', repo: { default_branch: 'main' } } } }), 1)
    })
    it('rules 2 and 3: pass the membership problem on', () => {
        assert.equal(ruleOf({ membership: 'The author eve is not a public member of safeinsights.' }), 2)
        assert.equal(ruleOf({ membership: 'Commit c9 is by eve, who is not a public member of safeinsights.' }), 3)
    })
    it('rule 4: refuses a file list that the API cut off', () => {
        assert.equal(ruleOf({ pull: { ...pull, changed_files: 3001 } }), 4)
    })
    it('rule 5: refuses protected paths, renames away from them, and rule-file changes', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/lib/permissions.ts', additions: 1, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ files: [{ filename: 'src/x.ts', previous_filename: '.github/CODEOWNERS', additions: 0, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ ruleChanges: ['CONVENTIONS.md'] }), 5)
    })
    it('rule 6: refuses a PR over the size limit', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/a.ts', additions: 300, deletions: 101 }] }), 6)
    })
    it('rule 7: refuses open Important or Pre-existing findings', () => {
        assert.equal(ruleOf({ openImportant: 1 }), 7)
        assert.equal(ruleOf({ openPreExisting: 1 }), 7)
    })
    it('rule 7: refuses a review in which a finder run failed', () => {
        assert.equal(ruleOf({ findersFailed: 1 }), 7)
    })
    it('rule 8: refuses any impact but low', () => {
        for (const impact of ['medium', 'high', 'unknown']) assert.equal(ruleOf({ impact }), 8)
    })
})

describe('verdictLine', () => {
    it('says what the check does in each mode', () => {
        assert.equal(verdictLine({ ok: true }, 'enforce'), 'Passes without a person.')
        assert.equal(verdictLine({ ok: true }, 'observe'), 'Would pass without a person.')
        assert.equal(
            verdictLine({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'observe'),
            'Needs a person: rule 8. The judged impact is high.',
        )
        assert.equal(verdictLine({ ok: false, error: 'The verdict is not available: HTTP 502' }, 'enforce'), 'Needs a person. The verdict is not available: HTTP 502')
    })
})

describe('changedPaths', () => {
    it('includes the old path of a renamed file', () => {
        assert.deepEqual(changedPaths([{ filename: 'b', previous_filename: 'a' }, { filename: 'c' }]), ['b', 'a', 'c'])
    })
})
