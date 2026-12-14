import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GitHubError, createGitHub } from '../../ai-code-review/github.mjs'

function fakeFetch(responses) {
    const calls = []
    const fetchImpl = async (url, init) => {
        calls.push({ url, init })
        const r = responses.shift()
        const text = r.body === null ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
        return new Response(text, { status: r.status ?? 200 })
    }
    return { calls, fetchImpl }
}

describe('createGitHub', () => {
    it('gets a diff with the diff media type and the token', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: 'diff text' }])
        const gh = createGitHub({ token: 't0k', repo: 'o/r', fetchImpl })
        assert.equal(await gh.diff('b1', 'h1'), 'diff text')
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/compare/b1...h1')
        assert.equal(calls[0].init.headers.accept, 'application/vnd.github.diff')
        assert.equal(calls[0].init.headers.authorization, 'Bearer t0k')
    })

    it('reads the compare status of two commits', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: { status: 'diverged', files: [] } }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal(await gh.compareStatus('b1', 'h1'), 'diverged')
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/compare/b1...h1?per_page=1')
    })

    it('throws GitHubError with the status for a failed diff', async () => {
        const { fetchImpl } = fakeFetch([{ status: 404, body: 'nope' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        await assert.rejects(gh.diff('x', 'y'), (err) => err instanceof GitHubError && err.status === 404)
    })

    it('reads a file at a ref as raw text, and returns null for 404', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: 'guide text' }, { status: 404, body: 'nope' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal(await gh.fileAt('.github/ai-review-risk.md', 'b1'), 'guide text')
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/contents/.github/ai-review-risk.md?ref=b1')
        assert.equal(calls[0].init.headers.accept, 'application/vnd.github.raw+json')
        assert.equal(await gh.fileAt('x.md', 'b1'), null)
    })

    it('throws for a file read that fails with another status', async () => {
        const { fetchImpl } = fakeFetch([{ status: 500, body: 'boom' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        await assert.rejects(gh.fileAt('x.md', 'b1'), (err) => err instanceof GitHubError && err.status === 500)
    })

    it('reads every page of reviews', async () => {
        const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i }))
        const { calls, fetchImpl } = fakeFetch([{ body: page1 }, { body: [{ id: 100 }] }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal((await gh.listReviews(7)).length, 101)
        assert.equal(calls[1].url, 'https://api.github.com/repos/o/r/pulls/7/reviews?per_page=100&page=2')
    })

    it('reads the repo permission of a user, and none for a user who is not a collaborator', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: { permission: 'write' } }, { status: 404, body: 'not a collaborator' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal(await gh.permission('ann'), 'write')
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/collaborators/ann/permission')
        assert.equal(await gh.permission('bob'), 'none')
    })

    it('throws for a failed permission read', async () => {
        const { fetchImpl } = fakeFetch([{ status: 403, body: 'forbidden' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        await assert.rejects(gh.permission('ann'), GitHubError)
    })

    it('posts a review and reports a 422 without throwing', async () => {
        const { calls, fetchImpl } = fakeFetch([{ status: 200, body: {} }, { status: 422, body: 'line not in diff' }, { status: 500, body: 'x' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.deepEqual(await gh.createReview(7, { body: 'b' }), { ok: true })
        assert.equal(calls[0].init.method, 'POST')
        assert.deepEqual(JSON.parse(calls[0].init.body), { body: 'b' })
        assert.deepEqual(await gh.createReview(7, { body: 'b' }), { ok: false, message: 'line not in diff' })
        await assert.rejects(gh.createReview(7, { body: 'b' }), GitHubError)
    })

    it('reads the PR, its files and its commits page by page', async () => {
        const files = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` }))
        const { calls, fetchImpl } = fakeFetch([
            { body: { number: 7 } },
            { body: files },
            { body: [{ filename: 'last' }] },
            { body: [{ sha: 'c1' }] },
        ])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal((await gh.pull(7)).number, 7)
        assert.equal((await gh.pullFiles(7)).length, 101)
        assert.deepEqual(await gh.pullCommits(7), [{ sha: 'c1' }])
        assert.equal(calls[1].url, 'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=1')
        assert.equal(calls[3].url, 'https://api.github.com/repos/o/r/pulls/7/commits?per_page=100&page=1')
    })

    it('checks org membership: 204 yes, 404 and 302 no, other statuses throw', async () => {
        const { calls, fetchImpl } = fakeFetch([
            { status: 204, body: null },
            { status: 404, body: '' },
            { status: 302, body: '' },
            { status: 500, body: 'x' },
        ])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal(await gh.isOrgMember('safeinsights', 'ann'), true)
        assert.equal(await gh.isOrgMember('safeinsights', 'bob'), false)
        assert.equal(await gh.isOrgMember('safeinsights', 'cy'), false)
        await assert.rejects(gh.isOrgMember('safeinsights', 'dee'), (err) => err.status === 500)
        assert.equal(calls[0].url, 'https://api.github.com/orgs/safeinsights/members/ann')
        assert.equal(calls[0].init.redirect, 'manual')
    })

    it('edits the marked comment of the given login, or creates one', async () => {
        const comments = [
            { id: 1, user: { login: 'other[bot]' }, body: '<!-- m --> a' },
            { id: 2, user: { login: 'app[bot]' }, body: '<!-- m --> b' },
        ]
        const { calls, fetchImpl } = fakeFetch([{ body: comments }, { body: {} }, { body: [] }, { body: {} }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        await gh.upsertComment(7, '<!-- m -->', '<!-- m --> new', 'app[bot]')
        assert.equal(calls[1].url, 'https://api.github.com/repos/o/r/issues/comments/2')
        assert.equal(calls[1].init.method, 'PATCH')
        await gh.upsertComment(7, '<!-- m -->', '<!-- m --> new', 'app[bot]')
        assert.equal(calls[3].url, 'https://api.github.com/repos/o/r/issues/7/comments')
        assert.equal(calls[3].init.method, 'POST')
    })

    it('turns on auto-merge with the expected head, and reports a GraphQL error', async () => {
        const { calls, fetchImpl } = fakeFetch([
            { body: { data: { enablePullRequestAutoMerge: { clientMutationId: null } } } },
            { body: { errors: [{ message: 'Pull request is in clean status' }] } },
        ])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.deepEqual(await gh.enableAutoMerge('PR_1', 'h1'), { ok: true })
        const sent = JSON.parse(calls[0].init.body)
        assert.equal(calls[0].url, 'https://api.github.com/graphql')
        assert.deepEqual(sent.variables, { id: 'PR_1', head: 'h1' })
        assert.match(sent.query, /mergeMethod: SQUASH/)
        assert.deepEqual(await gh.enableAutoMerge('PR_1', 'h1'), { ok: false, message: 'Pull request is in clean status' })
    })

    it('merges at once with the expected head', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: { merged: true } }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        await gh.mergeNow(7, 'h1')
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/pulls/7/merge')
        assert.equal(calls[0].init.method, 'PUT')
        assert.deepEqual(JSON.parse(calls[0].init.body), { sha: 'h1', merge_method: 'squash' })
    })

    it('reads the repo and the rules of a branch', async () => {
        const { calls, fetchImpl } = fakeFetch([{ body: { allow_auto_merge: true } }, { body: [{ type: 'pull_request' }] }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal((await gh.repoInfo()).allow_auto_merge, true)
        assert.deepEqual(await gh.branchRules('main'), [{ type: 'pull_request' }])
        assert.equal(calls[1].url, 'https://api.github.com/repos/o/r/rules/branches/main?per_page=100')
    })
})
