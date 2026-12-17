import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { autoPass, changedPaths, verdictLine } from '../../ai-code-review/autopass.mjs'
import { parseSettings } from '../../ai-code-review/settings.mjs'

const pull = { changed_files: 1, base: { ref: 'main', repo: { default_branch: 'main' } } }
const facts = {
    pull,
    membership: null,
    files: [{ filename: 'src/a.ts', additions: 3, deletions: 1 }],
    protectedPaths: ['src/lib/permissions.ts'],
    maxChangedLines: 1500,
    openImportant: 0,
    openPreExisting: 0,
    ruleChanges: [],
    impact: 'low',
}
const ruleOf = (overrides) => autoPass({ ...facts, ...overrides }).rule

describe('autoPass', () => {
    it('passes when every rule passes', () => assert.deepEqual(autoPass(facts), { ok: true, impact: 'low' }))
    it('rule 1: refuses a PR that does not target the default branch', () => {
        assert.equal(ruleOf({ pull: { ...pull, base: { ref: 'dev', repo: { default_branch: 'main' } } } }), 1)
    })
    it('rules 2 and 3: pass the membership problem on', () => {
        assert.equal(ruleOf({ membership: 'The author eve does not have write access to the repo.' }), 2)
        assert.equal(ruleOf({ membership: 'Commit c9 is by eve, who does not have write access to the repo.' }), 3)
    })
    it('rule 4: refuses a file list that the API cut off', () => {
        assert.equal(ruleOf({ pull: { ...pull, changed_files: 3001 } }), 4)
    })
    it('rule 5: refuses protected paths, renames away from them, and rule-file changes', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/lib/permissions.ts', additions: 1, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ files: [{ filename: 'src/x.ts', previous_filename: '.github/CODEOWNERS', additions: 0, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ ruleChanges: ['CONVENTIONS.md'] }), 5)
    })
    it("rule 5: this repo's settings protect the gate's own code", () => {
        const { protectedPaths } = parseSettings(readFileSync(new URL('../../.github/ai-review.json', import.meta.url), 'utf8'))
        for (const filename of ['ai-code-review/orchestrate.mjs', 'ai-code-review/prompts/judge.md', '.github/workflows/ai-code-review.yaml']) {
            assert.equal(ruleOf({ protectedPaths, files: [{ filename, additions: 1, deletions: 0 }] }), 5, filename)
        }
    })
    it('rule 6: refuses a PR over the size limit', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/a.ts', additions: 1000, deletions: 501 }] }), 6)
        assert.equal(ruleOf({ files: [{ filename: 'src/a.ts', additions: 1000, deletions: 500 }] }), undefined)
    })
    it('rule 7: refuses open Important or Pre-existing findings', () => {
        assert.equal(ruleOf({ openImportant: 1 }), 7)
        assert.equal(ruleOf({ openPreExisting: 1 }), 7)
    })
    it('rule 7: refuses a review in which a finder run failed', () => {
        assert.equal(ruleOf({ findersFailed: 1 }), 7)
    })
    it('rule 8: refuses any impact but low by default', () => {
        for (const impact of ['medium', 'high', 'unknown']) assert.equal(ruleOf({ impact }), 8)
    })
    it('passes a low impact with the impact in the result', () => {
        assert.deepEqual(autoPass({ ...facts, maxAutoPassImpact: 'medium' }), { ok: true, impact: 'low' })
    })

    describe('when the repo lets medium impact pass', () => {
        const medium = {
            ...facts,
            pull: { ...pull, changed_files: 2 },
            files: [
                { filename: 'src/a.ts', additions: 3, deletions: 1 },
                { filename: 'src/a.test.ts', additions: 10, deletions: 0 },
            ],
            impact: 'medium',
            maxAutoPassImpact: 'medium',
            testPaths: ['**/*.test.*'],
        }
        const mediumRuleOf = (overrides) => autoPass({ ...medium, ...overrides }).rule

        it('passes a medium PR that adds tests', () => assert.deepEqual(autoPass(medium), { ok: true, impact: 'medium' }))
        it('rule 8: still refuses high and unknown', () => {
            for (const impact of ['high', 'unknown']) assert.equal(mediumRuleOf({ impact }), 8)
        })
        it('has no smaller size limit for a medium PR', () => {
            const large = [{ filename: 'src/a.ts', additions: 1400, deletions: 0 }, medium.files[1]]
            assert.deepEqual(autoPass({ ...medium, files: large }), { ok: true, impact: 'medium' })
        })
        it('rule 9: refuses a medium PR that adds no test lines', () => {
            const onlySource = [{ filename: 'src/a.ts', additions: 3, deletions: 1 }]
            assert.equal(mediumRuleOf({ pull, files: onlySource }), 9)
            const deletedTest = [onlySource[0], { filename: 'src/a.test.ts', additions: 0, deletions: 4 }]
            assert.equal(mediumRuleOf({ files: deletedTest }), 9)
        })
        it('does not apply the medium checks to a low PR', () => {
            assert.deepEqual(autoPass({ ...medium, impact: 'low', testPaths: ['nothing'] }), { ok: true, impact: 'low' })
        })
    })
})

describe('verdictLine', () => {
    it('says what the check does in each mode', () => {
        assert.equal(verdictLine({ ok: true }, 'enforce'), 'Passes without a person.')
        assert.equal(verdictLine({ ok: true }, 'observe'), 'Would pass without a person.')
        assert.equal(verdictLine({ ok: true, impact: 'medium' }, 'enforce'), 'Passes without a person at medium impact.')
        assert.equal(verdictLine({ ok: true, impact: 'medium' }, 'observe'), 'Would pass without a person at medium impact.')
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
