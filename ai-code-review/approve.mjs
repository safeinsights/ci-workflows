// The approval rules of the v6 spec, in its order. Pure: the act job gathers the facts.
import { protectedHits } from './globs.mjs'

export const HOLD_LABEL = 'ai-hold'
const DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

export function humanDecided(reviews, headSha) {
    const latest = new Map()
    for (const r of reviews) {
        if (!r.user || r.user.type === 'Bot' || !DECIDING.has(r.state)) continue
        latest.set(r.user.login, r)
    }
    return [...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED' || (r.state === 'APPROVED' && r.commit_id === headSha))
}

export function settingsProblem(repoInfo, rules) {
    if (!repoInfo.allow_auto_merge) return 'Auto-merge is off for this repository.'
    const pr = rules.find((r) => r.type === 'pull_request')?.parameters
    if (!pr) return 'The default branch has no pull_request rule in a ruleset.'
    if (!(pr.required_approving_review_count >= 1)) return 'The pull_request rule requires no approval.'
    if (!pr.dismiss_stale_reviews_on_push) return 'The pull_request rule does not dismiss stale approvals on push.'
    if (!pr.require_code_owner_review) return 'The pull_request rule does not require code owner review.'
    return null
}

export function changedPaths(files) {
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]))
}

const fail = (rule, reason) => ({ ok: false, rule, reason })

export function evaluate(facts) {
    const { decision: d, expected, pull, reviews, membership, files, extraProtected, maxChangedLines, settings } = facts
    if (!d || d.repo !== expected.repo || d.pr !== expected.pr || d.depth !== expected.depth) {
        return fail(1, 'The decision file is missing or is not for this repository, PR and review depth.')
    }
    if (d.head !== pull.head.sha) return fail(2, `The decision is for ${d.head}, but the PR head is now ${pull.head.sha}.`)
    if (pull.state !== 'open' || pull.draft) return fail(3, 'The PR is not open, or it is a draft.')
    if (pull.labels.some((l) => l.name === HOLD_LABEL)) return fail(3, `The PR has the ${HOLD_LABEL} label.`)
    if (pull.base.ref !== pull.base.repo.default_branch) return fail(3, 'The PR does not target the default branch.')
    if (humanDecided(reviews, pull.head.sha)) return fail(4, 'A person has already approved or requested changes.')
    if (membership?.startsWith('The author')) return fail(5, membership)
    if (membership) return fail(6, membership)
    // The files API stops at 3000 entries; a protected path past the cut must not go unseen.
    if (files.length !== pull.changed_files) {
        return fail(7, `GitHub listed ${files.length} of the ${pull.changed_files} changed files, so protected paths cannot be checked.`)
    }
    const hits = protectedHits(changedPaths(files), extraProtected)
    if (hits.length) return fail(7, `The PR changes protected paths: ${hits.join(', ')}.`)
    if (d.ruleChanges.length) return fail(7, `The PR changes review rule files: ${d.ruleChanges.join(', ')}.`)
    const lines = files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0)
    if (lines > maxChangedLines) return fail(8, `The PR changes ${lines} lines; the limit is ${maxChangedLines}.`)
    if (d.openImportant || d.openPreExisting) {
        return fail(9, `${d.openImportant} Important and ${d.openPreExisting} Pre-existing finding(s) are open.`)
    }
    if (d.judge.impact !== 'low') return fail(10, `The judged impact is ${d.judge.impact}.`)
    if (settings) return fail(11, settings)
    return { ok: true }
}
