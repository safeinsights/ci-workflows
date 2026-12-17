import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fingerprint } from '../../ai-code-review/findings.mjs'
import { readMarker } from '../../ai-code-review/marker.mjs'
import { buildReview, formatCount, withoutInline } from '../../ai-code-review/payload.mjs'

const HEAD = 'c'.repeat(40)
const imp = { file: 'src/a.ts', line: 5, severity: 'important', summary: 'Crash on null', evidence: 'a.b when a is null' }
const nit = { file: 'src/a.ts', line: 99, severity: 'nit', summary: 'Typo', evidence: 'teh' }
const old = { fingerprint: 'f'.repeat(16), file: 'src/z.ts', line: 1, summary: 'Old bug' }
const input = (over = {}) => ({
    headSha: HEAD,
    round: 1,
    depth: 'standard',
    emptyRound: false,
    finderRuns: 2,
    findings: [imp, nit],
    stillOpen: [],
    priorFingerprints: ['0'.repeat(16)],
    commentable: new Map([['src/a.ts', new Set([5])]]),
    ruleChanges: [],
    notes: [],
    ...over,
})

describe('formatCount', () => {
    it('writes the count', () => assert.equal(formatCount({ important: 2, pre_existing: 1, nit: 1 }), '2 important, 1 pre-existing, 1 nit'))
    it('pluralizes nits', () => assert.equal(formatCount({ important: 0, pre_existing: 0, nit: 0 }), '0 important, 0 pre-existing, 0 nits'))
})

describe('buildReview', () => {
    it('puts diff lines inline and other lines in the body', () => {
        const { review } = buildReview(input())
        assert.deepEqual(review.comments, [
            { path: 'src/a.ts', line: 5, side: 'RIGHT', body: '**Important**: Crash on null\n\na.b when a is null' },
        ])
        assert.match(review.body, /^## AI review\n\n### Findings\n1 important, 0 pre-existing, 1 nit\. See the inline comments\./)
        assert.match(review.body, /\n\n<sub>Round 1 · standard depth<\/sub>\n\n<!-- ai-code-review v5 /)
        assert.match(review.body, /Outside the diff:\n- \*\*Nit\*\* `src\/a\.ts:99`: Typo/)
        assert.equal(review.commit_id, HEAD)
        assert.equal(review.event, 'COMMENT')
    })

    it('approves only when asked, and keeps the approval when the inline comments move to the body', () => {
        const { review } = buildReview(input({ approve: true }))
        assert.equal(review.event, 'APPROVE')
        assert.equal(withoutInline(review).event, 'APPROVE')
        assert.equal(buildReview(input({ approve: false })).review.event, 'COMMENT')
    })

    it('gives the evidence of findings outside the diff', () => {
        const { review } = buildReview(input({ findings: [{ ...nit, evidence: 'line one\nline two' }] }))
        assert.match(review.body, /`src\/a\.ts:99`: Typo\n  line one\n  line two\n/)
    })

    it('cuts the evidence in the marker to 500 characters', () => {
        const { open } = buildReview(input({ findings: [{ ...imp, evidence: 'x'.repeat(900) }] }))
        assert.equal(open[0].evidence.length, 500)
    })

    it('writes a marker with new and still-open Important findings and all fingerprints', () => {
        const { open, review } = buildReview(input({ stillOpen: [old] }))
        const marker = readMarker(review.body)
        assert.deepEqual(open, [
            {
                fingerprint: fingerprint(imp),
                file: 'src/a.ts',
                line: 5,
                summary: 'Crash on null',
                evidence: 'a.b when a is null',
                severity: 'important',
            },
            old,
        ])
        assert.deepEqual(marker.open, open)
        assert.deepEqual(marker.fingerprints, ['0'.repeat(16), fingerprint(imp), fingerprint(nit)])
        assert.match(review.body, /Still open from earlier rounds:\n- \*\*Important\*\* `src\/z\.ts:1`: Old bug/)
    })

    it('keeps Pre-existing findings open in the marker and tags them in the still-open list', () => {
        const pre = { ...imp, severity: 'pre_existing', summary: 'Old crash' }
        const oldPre = { ...old, severity: 'pre_existing' }
        const { open, review } = buildReview(input({ findings: [pre], stillOpen: [oldPre] }))
        assert.deepEqual(open.map((o) => o.severity), ['pre_existing', 'pre_existing'])
        assert.match(review.body, /Still open from earlier rounds:\n- \*\*Pre-existing\*\* `src\/z\.ts:1`/)
    })

    it('says no problems found', () => {
        assert.match(buildReview(input({ findings: [] })).review.body, /### Findings\nNo problems found\. 2 reviewers checked/)
        assert.match(buildReview(input({ findings: [], finderRuns: 1 })).review.body, /No problems found\. 1 reviewer checked/)
    })

    it('puts the decision first, then the findings, the risk and the footer with the rule', () => {
        const verdict = { title: 'a person must approve this PR', lines: ['**Why:** The judged impact is high.', '**Next step:** A reviewer approves.'], rule: 8 }
        const { review } = buildReview(input({ findings: [], verdict, risk: '### Risk: high\nAll 3 judges rated this PR as high risk.' }))
        assert.match(
            review.body,
            /^## AI review: a person must approve this PR\n\n\*\*Why:\*\* The judged impact is high\.\n\n\*\*Next step:\*\* A reviewer approves\.\n\n### Findings\nNo problems found\..*\n\n### Risk: high\nAll 3 judges.*\n\n<sub>Round 1 · standard depth · rule 8<\/sub>\n\n<!-- /,
        )
    })

    it('says there was nothing new to review', () => {
        assert.match(buildReview(input({ findings: [], emptyRound: true, finderRuns: 0 })).review.body, /No new changes to review/)
    })

    it('names changed rule files, asks to reconsider from round 4, and adds notes', () => {
        const { review } = buildReview(input({ ruleChanges: ['REVIEW.md'], round: 4, notes: ['1 of 2 finder runs failed.'] }))
        assert.match(review.body, /changes review rule files \(`REVIEW\.md`\)/)
        assert.match(review.body, /review round 4/)
        assert.match(review.body, /> 1 of 2 finder runs failed\./)
    })
})

describe('withoutInline', () => {
    it('moves comments into the body before the marker', () => {
        const { review } = buildReview(input())
        const moved = withoutInline(review)
        assert.deepEqual(moved.comments, [])
        assert.match(moved.body, /GitHub refused these as inline comments:\n- `src\/a\.ts:5` \*\*Important\*\*: Crash on null\n\n<sub>Round 1 /)
        assert.deepEqual(readMarker(moved.body), readMarker(review.body))
    })
})
