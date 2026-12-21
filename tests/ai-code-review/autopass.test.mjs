import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { autoPass, changedPaths, nextStepLine, verdictLine, verdictSummary } from '../../ai-code-review/autopass.mjs'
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
    it('asks for changes, not a person, when a push can repair the rule', () => {
        const findings = autoPass({ ...facts, openImportant: 1 })
        assert.equal(verdictLine(findings, 'enforce'), 'Needs changes: rule 7. 1 Important and 0 Pre-existing finding(s) are open.')
        assert.equal(
            nextStepLine(findings),
            'Fix the problems and push. The review runs again on the push. Or a person must approve the head commit, then re-run this check.',
        )
        assert.equal(nextStepLine(autoPass({ ...facts, impact: 'high' })), 'A person must approve the head commit, then re-run this check.')
    })

    it('names the earlier approval', () => {
        const since = { login: 'ann', sha: '2'.repeat(40) }
        assert.equal(
            verdictLine({ ok: true, impact: 'low' }, 'enforce', { since }),
            "Passes without a new approval: the changes since ann's approval of commit 2222222 are low impact.",
        )
        assert.equal(
            verdictLine({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'enforce', { since }),
            "Needs a person: rule 8. The changes since ann's approval of commit 2222222 need a person. The judged impact is high.",
        )
    })
})

describe('verdictSummary', () => {
    const approval = 'a reviewer with write access approves the latest commit and re-runs this check.'
    const HEAD = '3'.repeat(40)
    const since = { login: 'ann', sha: '2'.repeat(40) }

    it('names the head commit in the next step', () => {
        const s = verdictSummary({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'enforce', { head: HEAD })
        assert.equal(s.lines.at(-1), '**Next step:** A reviewer with write access approves the latest commit (3333333) and re-runs this check.')
    })

    it('says whose approval the changes since it build on', () => {
        assert.deepEqual(verdictSummary({ ok: true, impact: 'low' }, 'enforce', { head: HEAD, since }), {
            title: 'approved',
            lines: [
                'ann approved commit 2222222. The changes since then have no blocking problems, and the risk is low. This PR does not need another review from a person.',
            ],
        })
        assert.match(verdictSummary({ ok: true, impact: 'medium' }, 'enforce', { since }).lines[0], /the risk is medium and the changes add tests\./)
        assert.match(
            verdictSummary({ ok: true, impact: 'low' }, 'enforce', { since: { ...since, empty: true } }).lines[0],
            /^ann approved commit 2222222\. The only changes since then come from merges of the base branch\./,
        )
        const fail = verdictSummary({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'enforce', { head: HEAD, since })
        assert.equal(fail.lines[0], '**Why:** ann approved commit 2222222, but the changes since then need a person. The judged impact is high.')
    })

    it('says why an earlier approval does not count', () => {
        const s = verdictSummary({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'enforce', {
            head: HEAD,
            ignored: { ...since, why: 'that commit is no longer in the history of the PR.' },
        })
        assert.equal(s.lines[1], "ann's approval of commit 2222222 does not count: that commit is no longer in the history of the PR.")
    })

    it('says that the PR is approved, with the risk', () => {
        assert.deepEqual(verdictSummary({ ok: true, impact: 'low' }, 'enforce'), {
            title: 'approved',
            lines: ['No blocking problems found, and the risk is low. This PR does not need a review from a person.'],
        })
        assert.match(verdictSummary({ ok: true, impact: 'medium' }, 'enforce').lines[0], /the risk is medium and the PR adds tests\./)
    })

    it('gives the reason, the next step and the rule when a person must approve', () => {
        const high = verdictSummary(autoPass({ ...facts, impact: 'high' }), 'enforce')
        assert.deepEqual(high, {
            title: 'a person must approve this PR',
            lines: ['**Why:** The judged impact is high.', `**Next step:** A${approval.slice(1)}`],
            rule: 8,
        })
    })

    it('asks the author for changes when a push can repair the rule, with approval as the way around', () => {
        const findings = verdictSummary(autoPass({ ...facts, openImportant: 1 }), 'enforce', { head: '3'.repeat(40) })
        assert.deepEqual(findings, {
            title: 'changes needed',
            lines: [
                '**Why:** The review found 1 Important problem. See the findings below.',
                '**Next step:** Fix the problems and push. The review runs again on the push. If a finding is wrong, a reviewer with write access can approve the latest commit (3333333) and re-run this check.',
            ],
            rule: 7,
        })
        const both = verdictSummary(autoPass({ ...facts, openImportant: 2, openPreExisting: 1 }), 'enforce')
        assert.equal(both.lines[0], '**Why:** The review found 2 Important problems and 1 Pre-existing problem. See the findings below.')
        const noTests = verdictSummary(autoPass({ ...facts, impact: 'medium', maxAutoPassImpact: 'medium', testPaths: ['**/*.test.*'] }), 'enforce')
        assert.equal(noTests.title, 'changes needed')
        assert.match(noTests.lines[1], /^\*\*Next step:\*\* Add tests and push\. The review runs again on the push\. If the change needs no tests, a reviewer/)
        // A finder that failed found nothing to correct.
        const failed = verdictSummary(autoPass({ ...facts, findersFailed: 1 }), 'enforce')
        assert.equal(failed.title, 'a person must approve this PR')
        assert.equal(failed.lines[1], `**Next step:** A${approval.slice(1)}`)
    })

    it('says that the changes since an approval need more work, when a push can repair them', () => {
        const since = { login: 'ann', sha: '2'.repeat(40) }
        const s = verdictSummary(autoPass({ ...facts, openImportant: 1 }), 'enforce', { since })
        assert.equal(s.lines[0], '**Why:** ann approved commit 2222222, but the changes since then need more work. The review found 1 Important problem. See the findings below.')
        assert.equal(verdictSummary(autoPass({ ...facts, openImportant: 1 }), 'observe').title, 'would need changes')
    })

    it('gives an error as the reason, with no rule', () => {
        const s = verdictSummary({ ok: false, error: 'The verdict is not available: HTTP 502' }, 'enforce')
        assert.equal(s.lines[0], '**Why:** The verdict is not available: HTTP 502')
        assert.equal(s.rule, undefined)
    })

    it('says what enforce mode would do in observe mode, with no next step', () => {
        const pass = verdictSummary({ ok: true, impact: 'low' }, 'observe')
        assert.equal(pass.title, 'would be approved')
        assert.match(pass.lines[1], /observe mode/)
        const failed = verdictSummary({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'observe')
        assert.equal(failed.title, 'would need a person')
        assert.equal(failed.lines.length, 2)
        assert.doesNotMatch(failed.lines.join(' '), /Next step/)
    })
})

describe('changedPaths', () => {
    it('includes the old path of a renamed file', () => {
        assert.deepEqual(changedPaths([{ filename: 'b', previous_filename: 'a' }, { filename: 'c' }]), ['b', 'a', 'c'])
    })
})
