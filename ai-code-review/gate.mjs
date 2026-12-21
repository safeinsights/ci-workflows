import { readMarker } from './marker.mjs'

// v5 markers tracked only Important findings, so an entry without severity is Important.
export const severityOf = (o) => o.severity ?? 'important'
export const importantCount = (open) => open.filter((o) => severityOf(o) === 'important').length

export const BOT_LOGIN = 'github-actions[bot]'
const DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])
// On a public repo anyone can submit an approval; only people with write access count. Ask for the
// permission: author_association shows a private org member as CONTRIBUTOR to GITHUB_TOKEN.
const WRITE = new Set(['admin', 'maintain', 'write'])
export const canWrite = (permission) => WRITE.has(permission)

// The last deciding review of each person, oldest first.
function latestDeciding(reviews) {
    const latest = new Map()
    for (const review of reviews) {
        if (!review.user || review.user.type === 'Bot' || !DECIDING.has(review.state)) continue
        // Delete first, so the Map order is the order of each person's last deciding review.
        latest.delete(review.user.login)
        latest.set(review.user.login, review)
    }
    return [...latest.values()]
}

export async function hasHumanApproval(reviews, headSha, permissionOf) {
    for (const r of latestDeciding(reviews)) {
        if (r.state === 'APPROVED' && r.commit_id === headSha && WRITE.has(await permissionOf(r.user.login))) return true
    }
    return false
}

// The approvals of earlier commits by people with write access that are still each person's last
// deciding review, newest first. The caller checks that the commit is an ancestor of the head.
export async function earlierApprovals(reviews, headSha, permissionOf) {
    const approvals = latestDeciding(reviews).filter((r) => r.state === 'APPROVED' && r.commit_id && r.commit_id !== headSha)
    const out = []
    for (const r of approvals.reverse()) {
        if (WRITE.has(await permissionOf(r.user.login))) out.push({ login: r.user.login, sha: r.commit_id })
    }
    return out
}

export async function approvalStands(reviews, headSha, permissionOf, { login, sha }) {
    return (await earlierApprovals(reviews, headSha, permissionOf)).some((a) => a.login === login && a.sha === sha)
}

// Any workflow in the repo posts as this bot, so these can include approvals that the gate never gave.
export const botApprovals = (reviews) => reviews.filter((r) => r.user?.login === BOT_LOGIN && r.state === 'APPROVED')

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
