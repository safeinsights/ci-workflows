import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { decide, hasHumanApproval, latestMarker } from '../../ai-code-review/gate.mjs'
import { writeMarker } from '../../ai-code-review/marker.mjs'

const HEAD = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const person = (login, state, commit_id = HEAD, author_association = 'MEMBER') => ({
    user: { login, type: 'User' },
    state,
    commit_id,
    author_association,
    body: '',
})

describe('hasHumanApproval', () => {
    it('is true for a person who approved the head commit', () => {
        assert.equal(hasHumanApproval([person('ann', 'APPROVED')], HEAD), true)
    })
    it('ignores an approval of an older commit', () => {
        assert.equal(hasHumanApproval([person('ann', 'APPROVED', OLD)], HEAD), false)
    })
    it('ignores bots', () => {
        assert.equal(hasHumanApproval([{ ...person('dependabot[bot]', 'APPROVED'), user: { login: 'dependabot[bot]', type: 'Bot' } }], HEAD), false)
    })
    it('ignores approvals from people without write access to the repo', () => {
        assert.equal(hasHumanApproval([person('stranger', 'APPROVED', HEAD, 'NONE')], HEAD), false)
        assert.equal(hasHumanApproval([person('past', 'APPROVED', HEAD, 'CONTRIBUTOR')], HEAD), false)
        assert.equal(hasHumanApproval([person('owner', 'APPROVED', HEAD, 'OWNER')], HEAD), true)
        assert.equal(hasHumanApproval([person('collab', 'APPROVED', HEAD, 'COLLABORATOR')], HEAD), true)
    })
    it('uses the latest deciding review of each person', () => {
        assert.equal(hasHumanApproval([person('ann', 'APPROVED'), person('ann', 'CHANGES_REQUESTED')], HEAD), false)
        assert.equal(hasHumanApproval([person('ann', 'APPROVED'), person('ann', 'COMMENTED')], HEAD), true)
    })
})

describe('latestMarker', () => {
    const bot = (state) => ({ user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'COMMENTED', body: writeMarker(state) })
    const state = (round) => ({ head: HEAD, round, open: [], fingerprints: [] })

    it('returns the newest bot marker', () => {
        assert.equal(latestMarker([bot(state(1)), bot(state(2)), person('ann', 'COMMENTED')]).round, 2)
    })
    it('ignores a marker that a person wrote', () => {
        assert.equal(latestMarker([{ ...person('ann', 'COMMENTED'), body: writeMarker(state(9)) }]), null)
    })
})

describe('decide', () => {
    const base = { approved: false, open: 0, ruleChanges: [], reviewed: true }
    it('passes a clean review', () => assert.equal(decide(base).pass, true))
    it('fails on open Important findings', () => assert.equal(decide({ ...base, open: 1 }).pass, false))
    it('fails on rule-file changes', () => {
        const result = decide({ ...base, ruleChanges: ['REVIEW.md'] })
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /REVIEW\.md/)
    })
    it('fails when the head is not reviewed', () => assert.equal(decide({ ...base, reviewed: false }).pass, false))
    it('passes everything when a person approved', () => {
        assert.equal(decide({ approved: true, open: 3, ruleChanges: ['CLAUDE.md'], reviewed: false }).pass, true)
    })
})
