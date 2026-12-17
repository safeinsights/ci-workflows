import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_COMMITS, membershipProblem } from '../../ai-code-review/membership.mjs'

const members = new Set(['ann', 'bob'])
const isMember = async (login) => {
    if (login === 'flaky') throw new Error('HTTP 500')
    return members.has(login)
}
const commit = (author, committer = author, sha = 'c1') => ({
    sha,
    author: author ? { login: author } : null,
    committer: committer ? { login: committer } : null,
})

describe('membershipProblem', () => {
    it('passes a member author with member commits', async () => {
        assert.equal(await membershipProblem({ author: 'ann', commits: [commit('ann'), commit('bob', 'ann')], isMember }), null)
    })
    it('refuses an author who is not a member', async () => {
        assert.match(await membershipProblem({ author: 'eve', commits: [commit('ann')], isMember }), /eve does not have write access/)
    })
    it('refuses a commit by an outside author or committer', async () => {
        assert.match(await membershipProblem({ author: 'ann', commits: [commit('eve', 'ann', 'c9')], isMember }), /c9.*eve/)
        assert.match(await membershipProblem({ author: 'ann', commits: [commit('ann', 'eve', 'c9')], isMember }), /c9.*eve/)
    })
    it('refuses a commit with no linked GitHub account', async () => {
        assert.match(
            await membershipProblem({ author: 'ann', commits: [commit(null, 'ann', 'c9')], isMember }),
            /c9 has no linked GitHub account/,
        )
    })
    it('allows web-flow as committer when the author is a member', async () => {
        assert.equal(await membershipProblem({ author: 'ann', commits: [commit('ann', 'web-flow')], isMember }), null)
        assert.match(await membershipProblem({ author: 'ann', commits: [commit('web-flow', 'web-flow', 'c9')], isMember }), /c9/)
    })
    it('treats a failed permission request as no write access', async () => {
        assert.match(await membershipProblem({ author: 'flaky', commits: [], isMember }), /flaky does not have write access/)
    })
    it('refuses a PR that may have more commits than GitHub lists', async () => {
        const many = Array.from({ length: MAX_COMMITS }, (_, i) => commit('ann', 'ann', `c${i}`))
        assert.match(await membershipProblem({ author: 'ann', commits: many, isMember }), /250 commits/)
    })
})
