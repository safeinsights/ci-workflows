// The act job's stages. GitHub comes in through ctx so that tests can fake it.
import { evaluate, settingsProblem } from './approve.mjs'
import { validateDecision } from './decision.mjs'
import { membershipProblem, ORG } from './membership.mjs'

export const REPORT_MARKER = '<!-- ai-code-review-act -->'

function parseDecision(text) {
    try {
        return validateDecision(JSON.parse(text))
    } catch {
        return null
    }
}

function judgeText(d) {
    if (!d) return []
    const reach = d.judge.reach.length ? d.judge.reach.join('; ') : 'not given'
    return [
        `Judged impact: ${d.judge.impact} (judges: ${d.judge.votes.join(', ') || 'none'}; ${d.judge.guide} guide).`,
        `Reach: ${reach}.`,
        `Reasons: ${d.judge.reasons}`,
    ]
}

export function renderReport({ mode, outcome, decision, head }) {
    const headlines = {
        approved: 'Approved; merges when the required checks pass.',
        'would-approve': 'Would approve and merge.',
    }
    const first = headlines[outcome.kind] ?? `Needs a person: rule ${outcome.rule}. ${outcome.reason}`
    return [REPORT_MARKER, `### AI approver (${mode}) for ${head}`, '', first, '', ...judgeText(decision)].join('\n')
}

async function gatherFacts(ctx, pull, decision) {
    const [reviews, files, commits, repoInfo, rules] = await Promise.all([
        ctx.github.listReviews(pull.number),
        ctx.github.pullFiles(pull.number),
        ctx.github.pullCommits(pull.number),
        ctx.github.repoInfo(),
        ctx.github.branchRules(pull.base.ref),
    ])
    const membership = await membershipProblem({
        author: pull.user.login,
        commits,
        isMember: (login) => ctx.github.isOrgMember(ORG, login),
    })
    return {
        decision,
        expected: { repo: ctx.repo, pr: ctx.prNumber, depth: ctx.depth },
        pull,
        reviews,
        membership,
        files,
        extraProtected: ctx.extraProtected,
        maxChangedLines: ctx.maxChangedLines,
        settings: settingsProblem(repoInfo, rules),
    }
}

async function approveAndMerge(ctx, pull, decision) {
    const body = ['Approved by the AI approver: no blocking findings, and the judged impact is low.', '', ...judgeText(decision)].join(
        '\n',
    )
    const posted = await ctx.github.createReview(pull.number, { commit_id: decision.head, event: 'APPROVE', body, comments: [] })
    if (!posted.ok) throw new Error(`GitHub refused the approval: ${posted.message}`)
    const auto = await ctx.github.enableAutoMerge(pull.node_id, decision.head)
    if (auto.ok) return
    // GitHub refuses auto-merge for a PR that can merge now; merge it directly, at the judged head.
    if (!/clean status/i.test(auto.message)) throw new Error(`Could not turn on auto-merge: ${auto.message}`)
    await ctx.github.mergeNow(pull.number, decision.head)
}

export async function runAct(ctx) {
    if (ctx.decisionText === null) return { outcome: 'skipped', report: null }
    const decision = parseDecision(ctx.decisionText)
    const pull = await ctx.github.pull(ctx.prNumber)
    const result = evaluate(await gatherFacts(ctx, pull, decision))

    let kind = 'refused'
    if (result.ok && ctx.mode !== 'enforce') kind = 'would-approve'
    if (result.ok && ctx.mode === 'enforce') {
        const again = await ctx.github.pull(ctx.prNumber)
        if (again.head.sha !== decision.head) {
            ctx.log(`The PR head moved to ${again.head.sha} after the rule check. Its own run decides.`)
            return { outcome: 'head-moved', report: null }
        }
        await approveAndMerge(ctx, pull, decision)
        kind = 'approved'
    }
    const report = renderReport({ mode: ctx.mode, outcome: { kind, ...result }, decision, head: pull.head.sha })
    await ctx.github.upsertComment(pull.number, REPORT_MARKER, report, ctx.appLogin)
    return { outcome: kind, report }
}
