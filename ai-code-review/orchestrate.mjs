// The review stages. GitHub, Codex and file access come in through ctx so that tests can fake them.
import { filterDiffText, parseDiff } from './diff.mjs'
import { capNits, dropRepeats, mergeDuplicates, sortBySeverity, tallyVotes, validFinding } from './findings.mjs'
import { decide, hasHumanApproval, latestMarker } from './gate.mjs'
import { buildReview, withoutInline } from './payload.mjs'
import { fill, finderFocus } from './prompt.mjs'
import { changedRuleFiles, collectRules, renderRules } from './rules.mjs'

const SOL = 'openai.gpt-6.1-sol'
const TERRA = 'openai.gpt-6.1-terra'

export const DEPTHS = {
    quick: { finders: 1, finderModel: TERRA, verifiers: 1, required: 1 },
    standard: { finders: 2, finderModel: SOL, verifiers: 3, required: 2 },
    deep: { finders: 4, finderModel: SOL, verifiers: 3, required: 2 },
}
export const VERIFIER_MODEL = SOL
export const BATCH_SIZE = 15
export const MAX_NITS = 3

async function withRetry(log, label, fn) {
    try {
        return await fn()
    } catch (err) {
        log(`${label} failed (${err.message}); retrying once`)
        return fn()
    }
}

function chunk(items, size) {
    const out = []
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
    return out
}

const renderFindings = (batch) =>
    JSON.stringify(
        batch.map(({ id, file, line, severity, summary, evidence }) => ({ id, file, line, severity, summary, evidence })),
        null,
        2,
    )

async function roundDiffText(ctx, previous, headSha, fullText) {
    // A marker for the head itself (a re-run, or one posted by another workflow) is no proof of review.
    if (!previous || previous.head === headSha) return fullText
    try {
        return await ctx.github.diff(previous.head, headSha)
    } catch (err) {
        ctx.log(`Could not get the diff since ${previous.head} (${err.message}). Reviewing the full diff.`)
        return fullText
    }
}

async function runFinders(ctx, config, values, notes) {
    const runs = Array.from({ length: config.finders }, (_, i) =>
        withRetry(ctx.log, `Finder ${i + 1}`, async () => {
            const prompt = fill(ctx.templates.finder, { ...values, FOCUS: finderFocus(i, config.finders) })
            const out = await ctx.codex({ model: config.finderModel, schemaPath: ctx.schemas.finder, prompt })
            if (!Array.isArray(out?.findings)) throw new Error('output has no findings list')
            return out.findings
        }),
    )
    const results = await Promise.allSettled(runs)
    const ok = results.filter((r) => r.status === 'fulfilled')
    if (!ok.length) throw new Error(`All ${config.finders} finder runs failed: ${results[0].reason.message}`)
    const failed = results.length - ok.length
    if (failed) notes.push(`${failed} of ${results.length} finder runs failed, so this review may miss findings.`)
    const exists = (file) => ctx.readRepoFile(file) !== null
    return { runs: ok.length, findings: ok.flatMap((r) => r.value).map((f) => validFinding(f, exists)).filter(Boolean) }
}

async function runVerifiers(ctx, config, values, fresh, recheck) {
    const items = [
        ...fresh.map((f, i) => ({ ...f, id: `N${i + 1}` })),
        ...recheck.map((o, i) => ({
            ...o,
            severity: 'important',
            evidence: `Reported in an earlier round. Check whether the problem is still in the current code.${
                o.evidence ? `\nEvidence then: ${o.evidence}` : ''
            }`,
            id: `P${i + 1}`,
            stored: o,
        })),
    ]
    if (!items.length) return { fresh: [], recheck: [] }
    const batches = chunk(items, BATCH_SIZE)
    const verdictSets = await Promise.all(
        Array.from({ length: config.verifiers }, async (_, v) => {
            const outs = await Promise.all(
                batches.map((batch, b) =>
                    withRetry(ctx.log, `Verifier ${v + 1} batch ${b + 1}`, async () => {
                        const prompt = fill(ctx.templates.verifier, { ...values, FINDINGS: renderFindings(batch) })
                        const out = await ctx.codex({ model: VERIFIER_MODEL, schemaPath: ctx.schemas.verifier, prompt })
                        if (!Array.isArray(out?.verdicts)) throw new Error('output has no verdicts list')
                        const missing = batch.filter((item) => !out.verdicts.some((v) => v.id === item.id)).map((item) => item.id)
                        if (missing.length) throw new Error(`missing verdicts for ${missing.join(', ')}`)
                        return out.verdicts
                    }),
                ),
            )
            return outs.flat()
        }),
    )
    const kept = tallyVotes(items, verdictSets, config.required)
    return {
        fresh: kept.filter((k) => k.id.startsWith('N')).map(({ id, ...finding }) => finding),
        recheck: kept
            .filter((k) => k.id.startsWith('P'))
            .map((k) => k.stored),
    }
}

// Lines that the round added but the PR diff does not contain come from a merge of the base branch.
function splitRoundLines(rawRound, full) {
    const prAdded = new Map()
    const baseAdded = new Map()
    const keep = new Set()
    for (const [path, f] of rawRound) {
        const inPr = full.get(path)
        if (!inPr) continue
        const own = new Set([...f.added].filter((l) => inPr.added.has(l)))
        prAdded.set(path, own)
        baseAdded.set(path, new Set([...f.added].filter((l) => !inPr.added.has(l))))
        if (own.size > 0 || f.added.size === 0) keep.add(path)
    }
    return { prAdded, baseAdded, keep }
}

async function postReview(ctx, pr, review) {
    const first = await ctx.github.createReview(pr, review)
    if (first.ok) return
    ctx.log(`GitHub refused the inline comments (${first.message}). Posting them in the review body.`)
    const second = await ctx.github.createReview(pr, withoutInline(review))
    if (!second.ok) throw new Error(`GitHub refused the review: ${second.message}`)
}

export async function runReview(ctx) {
    const pr = ctx.event.pull_request
    const head = pr.head.sha
    const reviews = await ctx.github.listReviews(pr.number)
    const approved = hasHumanApproval(reviews, head)
    if (ctx.eventName === 'pull_request_review' && approved) {
        return decide({ approved, open: 0, ruleChanges: [], reviewed: true })
    }
    let fullText
    try {
        fullText = await ctx.github.diff(pr.base.sha, head)
    } catch (err) {
        throw new Error(`Could not get the PR diff (${err.message}). A person must approve the head commit to pass this check.`)
    }
    const full = parseDiff(fullText)
    const changedFiles = [...full.keys()]
    const rules = collectRules(changedFiles, ctx.readRepoFile)
    const ruleChanges = changedRuleFiles(changedFiles, rules.imports)
    const prior = latestMarker(reviews)

    if (ctx.eventName === 'pull_request_review') {
        const current = prior?.head === head ? prior : null
        return decide({ approved, open: current?.open.length ?? 0, ruleChanges, reviewed: Boolean(current) })
    }

    const config = DEPTHS[ctx.depth]
    if (!config) throw new Error(`Unknown depth "${ctx.depth}". Use quick, standard or deep.`)
    const previous = ctx.event.action === 'synchronize' ? prior : null
    const round = previous ? previous.round + 1 : 1
    const rawText = await roundDiffText(ctx, previous, head, fullText)
    const pushed = parseDiff(rawText)
    const { prAdded, baseAdded, keep } = splitRoundLines(pushed, full)
    const roundText = filterDiffText(rawText, keep)
    const roundDiff = parseDiff(roundText)
    const notes = []
    let findings = []
    let stillOpen = previous?.open ?? []
    let finderRuns = 0
    // Files outside the PR diff never show up in a round diff, so they are rechecked in every review
    // round, and in any round whose push changed (for example reverted) them.
    const needsRecheck = (o) => pushed.has(o.file) || (roundDiff.size > 0 && !full.has(o.file))
    const recheck = stillOpen.filter(needsRecheck)

    if (roundDiff.size > 0 || recheck.length) {
        const diffPath = await ctx.writeTemp('round.diff', roundText)
        const shared = { PR: pr.number, REPO: ctx.repo, DIFF_PATH: diffPath, RULES: renderRules(rules) }
        let fresh = []
        if (roundDiff.size > 0) {
            const found = await runFinders(ctx, config, { ...shared, TITLE: pr.title ?? '', DESCRIPTION: pr.body ?? '' }, notes)
            finderRuns = found.runs
            const ownCode = found.findings.filter((f) => !baseAdded.get(f.file)?.has(f.line))
            fresh = dropRepeats(mergeDuplicates(ownCode), previous?.fingerprints ?? [], prAdded)
        }
        const verified = await runVerifiers(ctx, config, shared, fresh, recheck)
        findings = capNits(sortBySeverity(verified.fresh), MAX_NITS)
        stillOpen = [...stillOpen.filter((o) => !needsRecheck(o)), ...verified.recheck]
    }

    const commentable = new Map([...full].map(([path, f]) => [path, f.commentable]))
    const { open, review } = buildReview({
        headSha: head,
        round,
        depth: ctx.depth,
        emptyRound: roundDiff.size === 0,
        finderRuns,
        findings,
        stillOpen,
        priorFingerprints: previous?.fingerprints ?? [],
        commentable,
        ruleChanges,
        notes,
    })
    await postReview(ctx, pr.number, review)
    // Read approvals again: one that arrived during the Codex stages must not be overwritten by this result.
    const approvedNow = hasHumanApproval(await ctx.github.listReviews(pr.number), head)
    return { ...decide({ approved: approvedNow, open: open.length, ruleChanges, reviewed: true }), body: review.body }
}
