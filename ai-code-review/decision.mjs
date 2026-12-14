// The signed file that the review job hands to the act job.
import { severityOf } from './gate.mjs'

export const DECISION_VERSION = 1
const SHA = /^[0-9a-f]{40}$/
const DEPTH_NAMES = ['quick', 'standard', 'deep']
const IMPACTS = ['low', 'medium', 'high', 'unknown']
const GUIDES = ['default', 'repo', 'unreadable', 'skipped']

const count = (n) => Number.isInteger(n) && n >= 0
const strings = (a) => Array.isArray(a) && a.every((s) => typeof s === 'string')

export function buildDecision({ repo, pr, head, base, depth, round, open, ruleChanges, judgement }) {
    return {
        version: DECISION_VERSION,
        repo,
        pr,
        head,
        base,
        depth,
        round,
        openImportant: open.filter((o) => severityOf(o) === 'important').length,
        openPreExisting: open.filter((o) => severityOf(o) === 'pre_existing').length,
        ruleChanges,
        judge: judgement,
    }
}

function validJudgement(j) {
    return (
        j !== null &&
        typeof j === 'object' &&
        IMPACTS.includes(j.impact) &&
        GUIDES.includes(j.guide) &&
        strings(j.votes) &&
        strings(j.reach) &&
        typeof j.reasons === 'string'
    )
}

export function validateDecision(d) {
    if (d === null || typeof d !== 'object') return null
    const ok =
        d.version === DECISION_VERSION &&
        typeof d.repo === 'string' &&
        Number.isInteger(d.pr) &&
        d.pr > 0 &&
        SHA.test(d.head) &&
        SHA.test(d.base) &&
        DEPTH_NAMES.includes(d.depth) &&
        Number.isInteger(d.round) &&
        d.round >= 1 &&
        count(d.openImportant) &&
        count(d.openPreExisting) &&
        strings(d.ruleChanges) &&
        validJudgement(d.judge)
    if (!ok) return null
    const j = d.judge
    return {
        version: d.version,
        repo: d.repo,
        pr: d.pr,
        head: d.head,
        base: d.base,
        depth: d.depth,
        round: d.round,
        openImportant: d.openImportant,
        openPreExisting: d.openPreExisting,
        ruleChanges: d.ruleChanges,
        judge: { impact: j.impact, guide: j.guide, votes: j.votes, reach: j.reach, reasons: j.reasons },
    }
}
