// Builds the body of the PR review (POST /repos/{repo}/pulls/{n}/reviews).
import { countBySeverity, fingerprint } from './findings.mjs'
import { severityOf } from './gate.mjs'
import { writeMarker } from './marker.mjs'

const TAG = { important: 'Important', pre_existing: 'Pre-existing', nit: 'Nit' }
const BLOCKING = new Set(['important', 'pre_existing'])
const MARKER_START = '\n<!-- ai-code-review v5 '

export function formatCount({ important, pre_existing, nit }) {
    return `${important} important, ${pre_existing} pre-existing, ${nit} ${nit === 1 ? 'nit' : 'nits'}`
}

const at = (f) => `\`${f.file}:${f.line}\``

function outsideItem(f) {
    const evidence = f.evidence ? f.evidence.split('\n').map((l) => `\n  ${l}`).join('') : ''
    return `- **${TAG[f.severity]}** ${at(f)}: ${f.summary}${evidence}`
}

function headline({ emptyRound, finderRuns, findings }) {
    if (emptyRound) return 'No new changes to review since the last round.'
    if (!findings.length) {
        return `No issues found. ${finderRuns} finder run(s) checked this round's changes against the repo rules.`
    }
    return `${formatCount(countBySeverity(findings))}.`
}

export function buildReview(input) {
    const { headSha, round, depth, findings, stillOpen, priorFingerprints, commentable, ruleChanges, notes, risk } = input
    const inline = findings.filter((f) => commentable.get(f.file)?.has(f.line))
    const outside = findings.filter((f) => !commentable.get(f.file)?.has(f.line))
    const open = [
        ...findings
            .filter((f) => BLOCKING.has(f.severity))
            .map((f) => ({
                fingerprint: fingerprint(f),
                file: f.file,
                line: f.line,
                summary: f.summary,
                // Kept for the recheck in later rounds; cut so the review body stays small.
                evidence: f.evidence.slice(0, 500),
                severity: f.severity,
            })),
        ...stillOpen,
    ]

    const lines = [`### AI code review (round ${round}, ${depth})`, '', headline(input)]
    if (outside.length) {
        lines.push('', 'Outside the diff:', ...outside.map(outsideItem))
    }
    if (stillOpen.length) {
        lines.push('', 'Still open from earlier rounds:', ...stillOpen.map((f) => `- **${TAG[severityOf(f)]}** ${at(f)}: ${f.summary}`))
    }
    if (ruleChanges.length) {
        const names = ruleChanges.map((p) => `\`${p}\``).join(', ')
        lines.push('', `This PR changes review rule files (${names}). A person must approve the PR before this check passes.`)
    }
    if (round >= 4) {
        lines.push(
            '',
            `This is review round ${round}. Before you fix each finding, consider whether a different approach removes the whole class of problem.`,
        )
    }
    if (risk) lines.push('', risk)
    for (const note of notes) lines.push('', `> ${note}`)
    const fingerprints = [...new Set([...priorFingerprints, ...findings.map(fingerprint)])]
    lines.push('', writeMarker({ head: headSha, round, open, fingerprints }))

    return {
        open,
        review: {
            commit_id: headSha,
            event: 'COMMENT',
            body: lines.join('\n'),
            comments: inline.map((f) => ({
                path: f.file,
                line: f.line,
                side: 'RIGHT',
                body: `**${TAG[f.severity]}**: ${f.summary}\n\n${f.evidence}`,
            })),
        },
    }
}

export function withoutInline(review) {
    if (!review.comments.length) return review
    const moved = review.comments.map((c) => `- \`${c.path}:${c.line}\` ${c.body.split('\n')[0]}`)
    const i = review.body.lastIndexOf(MARKER_START)
    return {
        ...review,
        comments: [],
        body: `${review.body.slice(0, i)}\n\nGitHub refused these as inline comments:\n${moved.join('\n')}\n${review.body.slice(i)}`,
    }
}
