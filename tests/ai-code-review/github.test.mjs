import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GitHubError, createGitHub } from '../../ai-code-review/github.mjs'

function fakeFetch(responses) {
    const calls = []
    const fetchImpl = async (url, init) => {
        calls.push({ url, init })
        const r = responses.shift()
        return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 })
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
})
