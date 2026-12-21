import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { approvalStands, botApprovals, decide, earlierApprovals, hasHumanApproval, importantCount, latestMarker, severityOf } from '../../ai-code-review/gate.mjs'
import { writeMarker } from '../../ai-code-review/marker.mjs'

describe('botApprovals', () => {
    it('returns only approvals that the bot gave', () => {
        const botUser = { login: 'github-actions[bot]', type: 'Bot' }
        const reviews = [
            { id: 1, user: botUser, state: 'APPROVED' },
            { id: 2, user: botUser, state: 'COMMENTED' },
            { id: 3, user: botUser, state: 'DISMISSED' },
            { id: 4, user: { login: 'ann', type: 'User' }, state: 'APPROVED' },
            { id: 5, user: null, state: 'APPROVED' },
        ]
        assert.deepEqual(botApprovals(reviews).map((r) => r.id), [1])
    })
})

describe('importantCount', () => {
    it('counts entries without severity as Important and skips Pre-existing', () => {
        const open = [{ fingerprint: 'a' }, { fingerprint: 'b', severity: 'pre_existing' }, { fingerprint: 'c', severity: 'important' }]
        assert.equal(importantCount(open), 2)
        assert.equal(severityOf(open[1]), 'pre_existing')
    })
})

const HEAD = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
// author_association is what the token can see, so a private org member shows as CONTRIBUTOR.
const person = (login, state, commit_id = HEAD, author_association = 'CONTRIBUTOR') => ({
    user: { login, type: 'User' },
    state,
    commit_id,
    author_association,
    body: '',
})
const permissions = { ann: 'write', owner: 'admin', lead: 'maintain', reader: 'read' }
const permissionOf = async (login) => permissions[login] ?? 'none'
const approved = (reviews) => hasHumanApproval(reviews, HEAD, permissionOf)

describe('hasHumanApproval', () => {
    it('is true for a person with write access who approved the head commit', async () => {
        assert.equal(await approved([person('ann', 'APPROVED')]), true)
    })
    it('ignores an approval of an older commit', async () => {
        assert.equal(await approved([person('ann', 'APPROVED', OLD)]), false)
    })
    it('ignores bots', async () => {
        assert.equal(await approved([{ ...person('ann', 'APPROVED'), user: { login: 'ann', type: 'Bot' } }]), false)
    })
    it('counts write, maintain and admin, whatever author_association says', async () => {
        assert.equal(await approved([person('owner', 'APPROVED', HEAD, 'NONE')]), true)
        assert.equal(await approved([person('lead', 'APPROVED')]), true)
    })
    it('ignores approvals from people without write access to the repo', async () => {
        assert.equal(await approved([person('reader', 'APPROVED', HEAD, 'MEMBER')]), false)
        assert.equal(await approved([person('stranger', 'APPROVED')]), false)
    })
    it('uses the latest deciding review of each person', async () => {
        assert.equal(await approved([person('ann', 'APPROVED'), person('ann', 'CHANGES_REQUESTED')]), false)
        assert.equal(await approved([person('ann', 'APPROVED'), person('ann', 'COMMENTED')]), true)
    })
})

describe('earlierApprovals', () => {
    const MID = 'c'.repeat(40)
    const earlier = (reviews) => earlierApprovals(reviews, HEAD, permissionOf)

    it('lists the approvals of earlier commits by people with write access, newest first', async () => {
        assert.deepEqual(await earlier([person('ann', 'APPROVED', OLD), person('lead', 'APPROVED', MID)]), [
            { login: 'lead', sha: MID },
            { login: 'ann', sha: OLD },
        ])
        // A later deciding review of the same person moves their approval to the front.
        assert.deepEqual(await earlier([person('lead', 'APPROVED', MID), person('ann', 'APPROVED', OLD), person('lead', 'APPROVED', OLD)]), [
            { login: 'lead', sha: OLD },
            { login: 'ann', sha: OLD },
        ])
    })
    it('is empty when no earlier approval still stands', async () => {
        assert.deepEqual(await earlier([]), [])
        assert.deepEqual(await earlier([person('ann', 'APPROVED')]), [])
        assert.deepEqual(await earlier([person('ann', 'APPROVED', OLD), person('ann', 'CHANGES_REQUESTED', OLD)]), [])
        assert.deepEqual(await earlier([person('ann', 'APPROVED', OLD), person('ann', 'DISMISSED', OLD)]), [])
    })
    it('ignores bots and people without write access', async () => {
        assert.deepEqual(await earlier([{ ...person('ann', 'APPROVED', OLD), user: { login: 'ann', type: 'Bot' } }]), [])
        assert.deepEqual(await earlier([person('ann', 'APPROVED', OLD), person('stranger', 'APPROVED', MID)]), [{ login: 'ann', sha: OLD }])
    })
})

describe('approvalStands', () => {
    it('is true only while the approval is still that person last deciding review', async () => {
        const ann = { login: 'ann', sha: OLD }
        assert.equal(await approvalStands([person('ann', 'APPROVED', OLD), person('lead', 'APPROVED', 'c'.repeat(40))], HEAD, permissionOf, ann), true)
        assert.equal(await approvalStands([person('ann', 'APPROVED', OLD), person('ann', 'CHANGES_REQUESTED', OLD)], HEAD, permissionOf, ann), false)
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
