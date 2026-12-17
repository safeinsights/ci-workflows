// Builds the body of the PR review (POST /repos/{repo}/pulls/{n}/reviews).
import { countBySeverity, fingerprint } from './findings.mjs'
import { severityOf } from './gate.mjs'
import { writeMarker } from './marker.mjs'

const TAG = { important: 'Important', pre_existing: 'Pre-existing', nit: 'Nit' }
const BLOCKING = new Set(['important', 'pre_existing'])
const FOOTER_START = '\n<sub>Round '

export function formatCount({ important, pre_existing, nit }) {
    return `${important} important, ${pre_existing} pre-existing, ${nit} ${nit === 1 ? 'nit' : 'nits'}`
}

const at = (f) => `\`${f.file}:${f.line}\``

function outsideItem(f) {
    const evidence = f.evidence ? f.evidence.split('\n').map((l) => `\n  ${l}`).join('') : ''
    return `- **${TAG[f.severity]}** ${at(f)}: ${f.summary}${evidence}`
}

function headline({ emptyRound, finderRuns, findings }, inlineCount) {
    if (emptyRound) return 'No new changes to review since the last round.'
    if (!findings.length) {
        const reviewers = finderRuns === 1 ? '1 reviewer' : `${finderRuns} reviewers`
        return `No problems found. ${reviewers} checked this round's changes against the repo rules.`
    }
    return `${formatCount(countBySeverity(findings))}.${inlineCount ? ' See the inline comments.' : ''}`
}

// Kept for the recheck in later rounds; the evidence is cut so the review body stays small.
export function openEntry(f) {
    return {
        fingerprint: fingerprint(f),
        file: f.file,
        line: f.line,
        summary: f.summary,
        evidence: f.evidence.slice(0, 500),
        severity: f.severity,
    }
}

export function buildReview(input) {
    const { headSha, round, depth, findings, stillOpen, priorFingerprints, commentable, ruleChanges, notes, verdict, risk, approve } = input
    const inline = findings.filter((f) => commentable.get(f.file)?.has(f.line))
    const outside = findings.filter((f) => !commentable.get(f.file)?.has(f.line))
    const open = [...findings.filter((f) => BLOCKING.has(f.severity)).map(openEntry), ...stillOpen]

    // The decision first, then the findings, then the risk: a reader needs them in that order.
    const lines = [verdict ? `## AI review: ${verdict.title}` : '## AI review']
    if (verdict) lines.push('', verdict.lines.join('\n\n'))
    lines.push('', '### Findings', headline(input, inline.length))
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
    const footer = [`Round ${round}`, `${depth} depth`, ...(verdict?.rule ? [`rule ${verdict.rule}`] : [])]
    lines.push('', `<sub>${footer.join(' · ')}</sub>`, '', writeMarker({ head: headSha, round, open, fingerprints }))

    return {
        open,
        review: {
            commit_id: headSha,
            event: approve ? 'APPROVE' : 'COMMENT',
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
    // Before the footer, which is the last one in the body: model text can hold the same characters.
    const i = review.body.lastIndexOf(FOOTER_START)
    return {
        ...review,
        comments: [],
        body: `${review.body.slice(0, i)}\nGitHub refused these as inline comments:\n${moved.join('\n')}\n${review.body.slice(i)}`,
    }
}
