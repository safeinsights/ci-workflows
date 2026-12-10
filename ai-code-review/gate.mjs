import { readMarker } from './marker.mjs'

export const BOT_LOGIN = 'github-actions[bot]'
const DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])
// On a public repo anyone can submit an approval; only people with write access count.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

export function hasHumanApproval(reviews, headSha) {
    const latest = new Map()
    for (const review of reviews) {
        if (!review.user || review.user.type === 'Bot' || !DECIDING.has(review.state)) continue
        if (!TRUSTED.has(review.author_association)) continue
        latest.set(review.user.login, review)
    }
    return [...latest.values()].some((r) => r.state === 'APPROVED' && r.commit_id === headSha)
}

export function latestMarker(reviews) {
    for (let i = reviews.length - 1; i >= 0; i--) {
        if (reviews[i].user?.login !== BOT_LOGIN) continue
        const marker = readMarker(reviews[i].body)
        if (marker) return marker
    }
    return null
}

export function decide({ approved, open, ruleChanges, reviewed }) {
    if (approved) return { pass: true, reasons: ['A person approved the head commit.'] }
    const reasons = []
    if (!reviewed) reasons.push('The AI review has not reviewed the head commit yet.')
    if (open > 0) reasons.push(`${open} Important finding(s) are open. Fix them, or a person must approve the head commit.`)
    if (ruleChanges.length) {
        reasons.push(`The PR changes review rule files (${ruleChanges.join(', ')}). A person must approve the head commit.`)
    }
    return { pass: reasons.length === 0, reasons }
}
