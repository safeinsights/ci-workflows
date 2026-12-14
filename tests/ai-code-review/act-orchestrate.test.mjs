import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { REPORT_MARKER, runAct } from '../../ai-code-review/act-orchestrate.mjs'

const HEAD = 'a'.repeat(40)
const NEW = 'd'.repeat(40)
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
    judge: { impact: 'low', guide: 'default', votes: ['low', 'low', 'low'], reach: ['one screen'], reasons: 'Small change.' },
}
const pullAt = (sha) => ({
    number: 7,
    node_id: 'PR_7',
    state: 'open',
    draft: false,
    user: { login: 'ann' },
    head: { sha },
    base: { ref: 'main', repo: { default_branch: 'main' } },
    labels: [],
    changed_files: 1,
})
const rule = {
    type: 'pull_request',
    parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true, require_code_owner_review: true },
}

function setup({
    pulls = [pullAt(HEAD), pullAt(HEAD)],
    autoMerge = { ok: true },
    mode = 'enforce',
    text = JSON.stringify(decision),
    members = ['ann'],
} = {}) {
    const calls = []
    const github = {
        pull: async () => pulls.shift(),
        listReviews: async () => [],
        pullFiles: async () => [{ filename: 'src/a.ts', additions: 2, deletions: 1 }],
        pullCommits: async () => [{ sha: 'c1', author: { login: 'ann' }, committer: { login: 'ann' } }],
        isOrgMember: async (_org, login) => members.includes(login),
        repoInfo: async () => ({ allow_auto_merge: true }),
        branchRules: async () => [rule],
        createReview: async (n, review) => (calls.push(['review', n, review]), { ok: true }),
        enableAutoMerge: async (id, sha) => (calls.push(['auto', id, sha]), autoMerge),
        mergeNow: async (n, sha) => calls.push(['merge', n, sha]),
        upsertComment: async (n, marker, body, login) => calls.push(['comment', n, marker, body, login]),
    }
    const ctx = {
        mode,
        depth: 'standard',
        repo: 'o/r',
        prNumber: 7,
        decisionText: text,
        extraProtected: [],
        maxChangedLines: 400,
        appLogin: 'si-review[bot]',
        github,
        log: () => {},
    }
    return { ctx, calls }
}

const kinds = (calls) => calls.map((c) => c[0])

describe('runAct', () => {
    it('approves the judged head, turns on auto-merge and reports', async () => {
        const s = setup()
        const result = await runAct(s.ctx)
        assert.equal(result.outcome, 'approved')
        assert.deepEqual(kinds(s.calls), ['review', 'auto', 'comment'])
        const [, n, review] = s.calls[0]
        assert.equal(n, 7)
        assert.equal(review.event, 'APPROVE')
        assert.equal(review.commit_id, HEAD)
        assert.match(review.body, /Small change\./)
        assert.deepEqual(s.calls[1], ['auto', 'PR_7', HEAD])
        assert.ok(s.calls[2][3].startsWith(REPORT_MARKER))
        assert.equal(s.calls[2][4], 'si-review[bot]')
    })

    it('merges at once when the PR is already in clean status', async () => {
        const s = setup({ autoMerge: { ok: false, message: 'Pull request is in clean status' } })
        await runAct(s.ctx)
        assert.deepEqual(kinds(s.calls), ['review', 'auto', 'merge', 'comment'])
        assert.deepEqual(s.calls[2], ['merge', 7, HEAD])
    })

    it('throws when auto-merge fails for another reason', async () => {
        const s = setup({ autoMerge: { ok: false, message: 'Auto merge is not allowed' } })
        await assert.rejects(runAct(s.ctx), /Auto merge is not allowed/)
    })

    it('only reports in observe mode', async () => {
        const s = setup({ mode: 'observe' })
        const result = await runAct(s.ctx)
        assert.equal(result.outcome, 'would-approve')
        assert.deepEqual(kinds(s.calls), ['comment'])
        assert.match(s.calls[0][3], /Would approve and merge\./)
    })

    it('reports the first failing rule and does not approve', async () => {
        const s = setup({ members: [] })
        const result = await runAct(s.ctx)
        assert.equal(result.outcome, 'refused')
        assert.deepEqual(kinds(s.calls), ['comment'])
        assert.match(s.calls[0][3], /Needs a person: rule 5\. The author ann is not a member/)
    })

    it('stops without approving when the head moves before the approval', async () => {
        const s = setup({ pulls: [pullAt(HEAD), pullAt(NEW)] })
        const result = await runAct(s.ctx)
        assert.equal(result.outcome, 'head-moved')
        assert.deepEqual(kinds(s.calls), [])
    })

    it('refuses a decision file that does not parse or validate', async () => {
        for (const text of ['not json', JSON.stringify({ ...decision, version: 9 })]) {
            const s = setup({ text })
            const result = await runAct(s.ctx)
            assert.equal(result.outcome, 'refused')
            assert.match(s.calls.at(-1)[3], /rule 1/)
        }
    })

    it('does nothing without a decision file', async () => {
        const s = setup({ text: null })
        assert.deepEqual(await runAct(s.ctx), { outcome: 'skipped', report: null })
        assert.deepEqual(s.calls, [])
    })
})
