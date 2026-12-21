import { fill } from './prompt.mjs'
import { withRetry } from './retry.mjs'

export const JUDGES = 3
export const JUDGE_MODEL = 'openai.gpt-6.2-sol'
export const LEVELS = ['low', 'medium', 'high']

const isLevel = (v) => LEVELS.includes(v)

// Low only by a unanimous vote; any doubt moves the PR to a person.
export function combineVotes(votes) {
    if (votes.length !== JUDGES || !votes.every(isLevel)) return 'unknown'
    return votes.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a), 'low')
}

export function skippedJudgement(reasons, impact = 'unknown') {
    return { impact, guide: 'skipped', votes: [], reach: [], reasons }
}

// What the judges rate: the whole PR, or only the changes since a person approved an earlier commit.
export function judgeScope(diffPath, since) {
    if (!since) return `The complete changes of the pull request are the unified diff in ${diffPath}.`
    return (
        `A person with write access approved an earlier commit (${since.sha}) of this pull request. Judge only the changes ` +
        `since that commit, which are the unified diff in ${diffPath}. The code that the person approved is not part of the question.`
    )
}

function validJudge(out) {
    if (!isLevel(out?.impact)) throw new Error('output has no valid impact')
    if (!Array.isArray(out.reach) || !out.reach.every((r) => typeof r === 'string')) throw new Error('output has no reach list')
    if (typeof out.reasons !== 'string') throw new Error('output has no reasons')
    return out
}

export async function runJudges(ctx, values, guide) {
    if (guide.source === 'unreadable') {
        return { impact: 'unknown', guide: 'unreadable', votes: [], reach: [], reasons: 'The risk guide could not be read.' }
    }
    const prompt = fill(ctx.templates.judge, { ...values, GUIDE: guide.text })
    const results = await Promise.allSettled(
        Array.from({ length: JUDGES }, (_, i) =>
            withRetry(ctx.log, `Judge ${i + 1}`, async () =>
                validJudge(await ctx.codex({ model: JUDGE_MODEL, schemaPath: ctx.schemas.judge, prompt })),
            ),
        ),
    )
    const outs = results.filter((r) => r.status === 'fulfilled').map((r) => r.value)
    const votes = outs.map((o) => o.impact)
    const impact = outs.length === JUDGES ? combineVotes(votes) : 'unknown'
    const worst = outs.reduce((a, b) => (!a || LEVELS.indexOf(b.impact) > LEVELS.indexOf(a.impact) ? b : a), null)
    const reasons = outs.length === JUDGES ? worst.reasons : `${JUDGES - outs.length} of ${JUDGES} judge runs failed.`
    return { impact, guide: guide.source, votes, reach: worst?.reach ?? [], reasons }
}

// Limits that keep model text from filling the review body.
export const MAX_REACH = 5
export const MAX_REACH_TEXT = 200
export const MAX_REASONS = 800

const oneLine = (text) => text.replace(/\s+/g, ' ').trim()
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

const GUIDES = {
    default: 'They used the default risk guide.',
    repo: "They used this repo's risk guide.",
    unreadable: "The repo's risk guide could not be read.",
}

function votesLine(j, subject) {
    if (!j.votes.length) return 'No judge gave a rating.'
    if (j.votes.length < JUDGES) return `Only ${j.votes.length} of ${JUDGES} judges gave a rating (${j.votes.join(', ')}), so the risk is not known.`
    if (j.votes.every((v) => v === j.votes[0])) return `All ${JUDGES} judges rated ${subject} as ${j.votes[0]} risk.`
    return `The judges rated ${subject} ${j.votes.join(', ')}. The highest rating counts.`
}

// The reach and the reasons let a person audit each pass. subject: what the judges rated.
export function riskSection(j, subject = 'this PR') {
    if (j.guide === 'skipped') return `### Risk: not judged\n${j.reasons}`
    const lines = [`### Risk: ${j.impact}`, [votesLine(j, subject), GUIDES[j.guide]].filter(Boolean).join(' ')]
    const reach = j.reach.slice(0, MAX_REACH).map((r) => `- ${cut(oneLine(r), MAX_REACH_TEXT)}`)
    if (j.reach.length > MAX_REACH) reach.push(`- ${j.reach.length - MAX_REACH} more`)
    if (reach.length) lines.push('', '**What a bug could affect**', ...reach)
    if (j.reasons) {
        lines.push('', '<details><summary>Why the judges gave this rating</summary>', '', cut(oneLine(j.reasons), MAX_REASONS), '', '</details>')
    }
    return lines.join('\n')
}
