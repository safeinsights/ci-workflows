import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { changedPaths, evaluate, humanDecided, settingsProblem } from '../../ai-code-review/approve.mjs'

const HEAD = 'a'.repeat(40)
const OLD = 'c'.repeat(40)
const decision = {
    version: 1,
    repo: 'o/r',
    pr: 7,
    head: HEAD,
    base: 'b'.repeat(40),
    depth: 'standard',
    round: 1,
    openImportant: 0,
    openPreExisting: 0,
    ruleChanges: [],
    judge: { impact: 'low', guide: 'default', votes: ['low', 'low', 'low'], reach: [], reasons: 'r' },
}
const pull = {
    number: 7,
    state: 'open',
    draft: false,
    head: { sha: HEAD },
    base: { ref: 'main', repo: { default_branch: 'main' } },
    labels: [],
    changed_files: 1,
}
const facts = {
    decision,
    expected: { repo: 'o/r', pr: 7, depth: 'standard' },
    pull,
    reviews: [],
    membership: null,
    files: [{ filename: 'src/a.ts', additions: 3, deletions: 1 }],
    extraProtected: ['src/lib/permissions.ts'],
    maxChangedLines: 400,
    settings: null,
}
const ruleOf = (overrides) => evaluate({ ...facts, ...overrides }).rule

describe('evaluate', () => {
    it('approves when every rule passes', () => assert.deepEqual(evaluate(facts), { ok: true }))
    it('rule 1: refuses a missing decision, another repo, another PR or another depth', () => {
        assert.equal(ruleOf({ decision: null }), 1)
        assert.equal(ruleOf({ decision: { ...decision, repo: 'x/y' } }), 1)
        assert.equal(ruleOf({ decision: { ...decision, pr: 8 } }), 1)
        assert.equal(ruleOf({ decision: { ...decision, depth: 'quick' } }), 1)
    })
    it('rule 2: refuses a decision for an older head', () => {
        assert.equal(ruleOf({ decision: { ...decision, head: OLD } }), 2)
    })
    it('rule 3: refuses a closed, draft, held or non-default-branch PR', () => {
        assert.equal(ruleOf({ pull: { ...pull, state: 'closed' } }), 3)
        assert.equal(ruleOf({ pull: { ...pull, draft: true } }), 3)
        assert.equal(ruleOf({ pull: { ...pull, labels: [{ name: 'ai-hold' }] } }), 3)
        assert.equal(ruleOf({ pull: { ...pull, base: { ref: 'dev', repo: { default_branch: 'main' } } } }), 3)
    })
    it('rule 4: steps aside when a person has decided', () => {
        const review = (state, commit_id) => ({ user: { login: 'ann', type: 'User' }, state, commit_id })
        assert.equal(ruleOf({ reviews: [review('APPROVED', HEAD)] }), 4)
        assert.equal(ruleOf({ reviews: [review('CHANGES_REQUESTED', OLD)] }), 4)
    })
    it('rule 5 and 6: passes the membership problem on', () => {
        assert.deepEqual(evaluate({ ...facts, membership: 'The author eve is not a member of safeinsights.' }), {
            ok: false,
            rule: 5,
            reason: 'The author eve is not a member of safeinsights.',
        })
        assert.equal(ruleOf({ membership: 'Commit c9 is by eve, who is not a member of safeinsights.' }), 6)
    })
    it('rule 7: refuses protected paths, renames away from them, and rule-file changes', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/lib/permissions.ts', additions: 1, deletions: 0 }] }), 7)
        assert.equal(
            ruleOf({ files: [{ filename: 'src/x.ts', previous_filename: '.github/CODEOWNERS', additions: 0, deletions: 0 }] }),
            7,
        )
        assert.equal(ruleOf({ decision: { ...decision, ruleChanges: ['CONVENTIONS.md'] } }), 7)
    })
    it('rule 8: refuses a PR over the size limit', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/a.ts', additions: 300, deletions: 101 }] }), 8)
    })
    it('rule 7: refuses a file list that the API cut off', () => {
        assert.equal(ruleOf({ pull: { ...pull, changed_files: 3001 } }), 7)
    })
    it('rule 9: refuses open Important or Pre-existing findings', () => {
        assert.equal(ruleOf({ decision: { ...decision, openImportant: 1 } }), 9)
        assert.equal(ruleOf({ decision: { ...decision, openPreExisting: 1 } }), 9)
    })
    it('rule 10: refuses any impact but low', () => {
        for (const impact of ['medium', 'high', 'unknown']) {
            assert.equal(ruleOf({ decision: { ...decision, judge: { ...decision.judge, impact } } }), 10)
        }
    })
    it('rule 11: refuses when repo settings are missing', () => {
        assert.equal(ruleOf({ settings: 'Auto-merge is off.' }), 11)
    })
})

describe('humanDecided', () => {
    const r = (login, state, commit_id, type = 'User') => ({ user: { login, type }, state, commit_id })
    it('uses the latest decision of each person and ignores bots and comments', () => {
        assert.equal(humanDecided([r('ann', 'CHANGES_REQUESTED', OLD), r('ann', 'APPROVED', OLD)], HEAD), false)
        assert.equal(humanDecided([r('ann', 'APPROVED', HEAD), r('ann', 'DISMISSED', HEAD)], HEAD), false)
        assert.equal(humanDecided([r('app[bot]', 'APPROVED', HEAD, 'Bot')], HEAD), false)
        assert.equal(humanDecided([r('ann', 'COMMENTED', HEAD)], HEAD), false)
    })
})

describe('settingsProblem', () => {
    const rule = {
        type: 'pull_request',
        parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: true },
    }
    it('accepts the required settings', () => assert.equal(settingsProblem({ allow_auto_merge: true }, [rule]), null))
    it('names each missing setting', () => {
        assert.match(settingsProblem({ allow_auto_merge: false }, [rule]), /Auto-merge/)
        assert.match(settingsProblem({ allow_auto_merge: true }, []), /pull_request rule/)
        const loose = { ...rule, parameters: { ...rule.parameters, dismiss_stale_reviews_on_push: false } }
        assert.match(settingsProblem({ allow_auto_merge: true }, [loose]), /stale approvals/)
    })
})

describe('changedPaths', () => {
    it('includes the old path of a renamed file', () => {
        assert.deepEqual(changedPaths([{ filename: 'b', previous_filename: 'a' }, { filename: 'c' }]), ['b', 'a', 'c'])
    })
})
