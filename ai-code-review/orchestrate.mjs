// The review stages. GitHub, Codex and file access come in through ctx so that tests can fake them.
import { autoPass, verdictLine, verdictSummary } from './autopass.mjs'
import { filterDiffText, parseDiff } from './diff.mjs'
import { absorbOpen, capNits, dropRepeats, mergeDuplicates, sortBySeverity, tallyVotes, validFinding } from './findings.mjs'
import { botApprovals, canWrite, decide, hasHumanApproval, importantCount, latestMarker } from './gate.mjs'
import { loadGuide } from './guide.mjs'
import { riskSection, runJudges, skippedJudgement } from './judge.mjs'
import { membershipProblem } from './membership.mjs'
import { buildReview, openEntry, withoutInline } from './payload.mjs'
import { fill, finderFocus } from './prompt.mjs'
import { withRetry } from './retry.mjs'
import { changedRuleFiles, collectRules, renderRules } from './rules.mjs'
import { loadSettings } from './settings.mjs'

const SOL = 'openai.gpt-6.2-sol'
const TERRA = 'openai.gpt-6.1-terra'

export const DEPTHS = {
    quick: { finders: 1, finderModel: TERRA, verifiers: 1, required: 1 },
    standard: { finders: 2, finderModel: SOL, verifiers: 3, required: 2 },
    deep: { finders: 4, finderModel: SOL, verifiers: 3, required: 2 },
}
export const VERIFIER_MODEL = SOL
export const BATCH_SIZE = 15
export const MAX_NITS = 3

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

// The diff since the last reviewed head, or the full PR diff with incremental false.
async function roundDiffText(ctx, previous, headSha, fullText) {
    const full = { text: fullText, incremental: false }
    // A marker for the head itself (a re-run, or one posted by another workflow) is no proof of review.
    if (!previous || previous.head === headSha) return full
    try {
        // After a rebase or force-push the compare diff starts at the old merge base and repeats the PR.
        const status = await ctx.github.compareStatus(previous.head, headSha)
        if (status !== 'ahead') {
            ctx.log(`${previous.head} is not an ancestor of the head (${status}). Reviewing the full diff.`)
            return full
        }
        return { text: await ctx.github.diff(previous.head, headSha), incremental: true }
    } catch (err) {
        ctx.log(`Could not get the diff since ${previous.head} (${err.message}). Reviewing the full diff.`)
        return full
    }
}

// The line of the first confirming verdict that gives one; verifiers find moved code from the evidence.
function currentLine(id, verdictSets, fallback) {
    for (const set of verdictSets) {
        const v = set.find((x) => x.id === id)
        if (v?.verdict === 'confirm' && Number.isInteger(v.line) && v.line >= 1) return v.line
    }
    return fallback
}

async function runFinders(ctx, config, values, notes, prFiles) {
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
    // A file that the PR deletes is not in the checkout, but a finding on it is real.
    const exists = (file) => prFiles.has(file) || ctx.readRepoFile(file) !== null
    return { runs: ok.length, failed, findings: ok.flatMap((r) => r.value).map((f) => validFinding(f, exists)).filter(Boolean) }
}

async function runVerifiers(ctx, config, values, fresh, recheck) {
    const items = [
        ...fresh.map((f, i) => ({ ...f, id: `N${i + 1}` })),
        ...recheck.map((o, i) => ({
            ...o,
            severity: o.severity ?? 'important',
            evidence: `Reported in an earlier round. Check whether the problem is still in the current code. The line can be different now: find the code from the summary and the evidence.${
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
            .map((k) => ({ ...k.stored, line: currentLine(k.id, verdictSets, k.stored.line) })),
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

// The judge is skipped when approval is impossible anyway, to save the model calls.
async function judgeRound(ctx, pr, { fullText, rules, open, ruleChanges }) {
    if (open.length || ruleChanges.length) {
        return skippedJudgement('Not judged: findings or rule-file changes block approval.')
    }
    const guide = await loadGuide(ctx.github, pr.base.sha)
    const diffPath = await ctx.writeTemp('full.diff', fullText)
    const values = {
        PR: pr.number,
        REPO: ctx.repo,
        TITLE: pr.title ?? '',
        DESCRIPTION: pr.body ?? '',
        DIFF_PATH: diffPath,
        RULES: renderRules(rules),
    }
    return runJudges(ctx, values, guide)
}

// A repo's own risk guide can predate medium auto-pass and rate as medium a change that a revert
// does not repair. With that guide, medium passes only when the repo sets it.
const defaultAutoPassImpact = (guide) => (guide === 'default' ? 'medium' : 'low')

async function gateRound(ctx, pr, settings, { findersFailed, open, ruleChanges, judgement }) {
    // These lists describe the PR as it is now. Files first, then commits: if the last commit is still
    // the reviewed head, no push came before either read.
    const files = await ctx.github.pullFiles(pr.number)
    const commits = await ctx.github.pullCommits(pr.number)
    const listedHead = commits.at(-1)?.sha
    if (listedHead !== pr.head.sha) {
        return { ok: false, rule: 4, reason: `The PR head is now ${listedHead}, not the reviewed ${pr.head.sha}.` }
    }
    const membership = await membershipProblem({
        author: pr.user.login,
        commits,
        isMember: async (login) => canWrite(await ctx.github.permission(login)),
    })
    const openImportant = importantCount(open)
    return autoPass({
        pull: pr,
        membership,
        files,
        protectedPaths: settings.protectedPaths,
        maxChangedLines: settings.maxChangedLines,
        findersFailed,
        openImportant,
        openPreExisting: open.length - openImportant,
        ruleChanges,
        impact: judgement.impact,
        maxAutoPassImpact: settings.maxAutoPassImpact ?? defaultAutoPassImpact(judgement.guide),
        testPaths: settings.testPaths,
    })
}

// An earlier round, or another workflow, may have approved as the bot. Only a gate that passes in
// this run may leave a bot approval. A dismissal that fails throws, so the check fails and does not
// leave it in place.
async function dismissBotApprovals(ctx, pr, reviews, message) {
    for (const r of botApprovals(reviews)) {
        try {
            await ctx.github.dismissReview(pr.number, r.id, message)
        } catch (err) {
            throw new Error(`Could not dismiss the bot approval ${r.id} (${err.message}). A person must dismiss it.`)
        }
    }
}

const PERSON_APPROVED_DISMISSAL = 'A person approved the head commit, so the AI review did not run. Only that approval counts.'

function enforceResult(approved, gate, body) {
    if (approved) return { pass: true, reasons: ['A person approved the head commit.'], body }
    if (gate.ok) return { pass: true, reasons: [`Passes without a person: ${gate.impact} impact, no blocking findings.`], body }
    const reason = `${verdictLine(gate, 'enforce')} A person must approve the head commit, then re-run this check.`
    return { pass: false, reasons: [reason], body }
}

// An API or model error must not lose the findings: the review is still posted. Observe mode keeps
// the v5 result; enforce mode fails, because the gate did not run.
async function verdictRound(ctx, pr, settings, facts) {
    try {
        const judgement = await judgeRound(ctx, pr, facts)
        return { judgement, gate: await gateRound(ctx, pr, settings, { ...facts, judgement }) }
    } catch (err) {
        ctx.log(`The verdict is not available (${err.message}).`)
        const reason = `The verdict is not available: ${err.message}`
        return { judgement: skippedJudgement(reason), gate: { ok: false, error: reason } }
    }
}

// The gate ran for minutes. If a person approved in that time, a bot approval would stay behind
// their approval and count as the required one after theirs is dismissed. If the head moved, the
// approval would be for code that the next run has not reviewed.
async function recheckBeforeApproval(ctx, pr, permissionOf, gate) {
    const commits = await ctx.github.pullCommits(pr.number)
    const listedHead = commits.at(-1)?.sha
    if (listedHead !== pr.head.sha) {
        return { ok: false, rule: 4, reason: `The PR head is now ${listedHead}, not the reviewed ${pr.head.sha}.` }
    }
    const reviews = await ctx.github.listReviews(pr.number)
    if (await hasHumanApproval(reviews, pr.head.sha, permissionOf)) {
        return { ok: false, error: 'A person approved the head commit during the review, so only that approval counts.' }
    }
    return gate
}

export async function runReview(ctx) {
    const pr = ctx.event.pull_request
    const head = pr.head.sha
    const enforce = ctx.mode === 'enforce'
    const reviews = await ctx.github.listReviews(pr.number)
    const permissionOf = (login) => ctx.github.permission(login)
    const approved = await hasHumanApproval(reviews, head, permissionOf)
    if (approved && (enforce || ctx.eventName === 'pull_request_review')) {
        // The gate does not run, so no bot approval may stay: if the person's approval is dismissed
        // later, the bot approval would count as the required approval while this check stays green.
        if (enforce) await dismissBotApprovals(ctx, pr, reviews, PERSON_APPROVED_DISMISSAL)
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
    const ruleChanges = changedRuleFiles(changedFiles, rules, ctx.readRepoFile.resolvePath)
    const prior = latestMarker(reviews)

    if (ctx.eventName === 'pull_request_review') {
        const current = prior?.head === head ? prior : null
        return decide({ approved, open: importantCount(current?.open ?? []), ruleChanges, reviewed: Boolean(current) })
    }

    const settings = await loadSettings(ctx.github, pr.base.sha, ctx.depth)
    const config = DEPTHS[settings.depth]
    // reopened and ready_for_review continue the rounds of the earlier marker.
    const continued = ctx.event.action === 'opened' ? null : prior
    // Any workflow can post a marker, so enforce mode reviews from scratch and uses the marker only to
    // avoid posting the same comment twice.
    const previous = enforce ? null : continued
    const round = continued ? continued.round + 1 : 1
    const { text: rawText, incremental } = await roundDiffText(ctx, previous, head, fullText)
    const { prAdded, baseAdded, keep } = splitRoundLines(parseDiff(rawText), full)
    const roundText = filterDiffText(rawText, keep)
    const roundDiff = parseDiff(roundText)
    const notes = []
    let findings = []
    // Every open finding is rechecked in every round: it costs only verifier calls, and an open
    // finding in a file that no push changes again has no other way to close.
    let stillOpen = previous?.open ?? []
    let finderRuns = 0
    let findersFailed = 0

    if (roundDiff.size > 0 || stillOpen.length) {
        const diffPath = await ctx.writeTemp('round.diff', roundText)
        const shared = { PR: pr.number, REPO: ctx.repo, DIFF_PATH: diffPath, RULES: renderRules(rules) }
        let fresh = []
        if (roundDiff.size > 0) {
            const values = { ...shared, TITLE: pr.title ?? '', DESCRIPTION: pr.body ?? '' }
            const found = await runFinders(ctx, config, values, notes, full)
            finderRuns = found.runs
            findersFailed = found.failed
            const ownCode = found.findings.filter((f) => !baseAdded.get(f.file)?.has(f.line))
            // In a full-diff round every PR line counts as added, so a known fingerprint is always a repeat.
            fresh = dropRepeats(mergeDuplicates(ownCode), previous?.fingerprints ?? [], incremental ? prAdded : new Map())
        }
        const verified = await runVerifiers(ctx, config, shared, fresh, stillOpen)
        const absorbed = absorbOpen(verified.fresh, verified.recheck)
        findings = capNits(sortBySeverity(absorbed.findings), MAX_NITS)
        stillOpen = absorbed.open
    }

    if (enforce) {
        const shown = dropRepeats(findings, continued?.fingerprints ?? [], new Map())
        const hidden = findings.filter((f) => !shown.includes(f) && f.severity !== 'nit').map(openEntry)
        findings = shown
        stillOpen = hidden
    }

    const commentable = new Map([...full].map(([path, f]) => [path, f.commentable]))
    const reviewInput = {
        headSha: head,
        round,
        depth: settings.depth,
        emptyRound: roundDiff.size === 0,
        finderRuns,
        findings,
        stillOpen,
        priorFingerprints: (enforce ? continued : previous)?.fingerprints ?? [],
        commentable,
        ruleChanges,
        notes,
    }
    // buildReview gives the open list that the judge and the gate need; the risk lines are added after.
    const { open } = buildReview(reviewInput)
    const verdict =
        enforce || ctx.judge
            ? await verdictRound(ctx, pr, settings, { fullText, rules, findersFailed, open, ruleChanges })
            : { judgement: null, gate: null }
    const { judgement } = verdict
    const gate = enforce && verdict.gate.ok ? await recheckBeforeApproval(ctx, pr, permissionOf, verdict.gate) : verdict.gate
    const summary = judgement ? verdictSummary(gate, ctx.mode) : null
    const risk = judgement ? riskSection(judgement) : null
    // Only the pinned ruleset run approves: a repo's own caller runs code that the PR can change.
    const approve = enforce && gate.ok
    const { review } = buildReview({ ...reviewInput, verdict: summary, risk, approve })
    await postReview(ctx, pr.number, review)
    // Read approvals again: one that arrived during the Codex stages must not be overwritten by this result.
    const reviewsNow = await ctx.github.listReviews(pr.number)
    const approvedNow = await hasHumanApproval(reviewsNow, head, permissionOf)
    if (enforce && !gate.ok) {
        await dismissBotApprovals(ctx, pr, reviewsNow, `The AI review no longer passes this PR. ${verdictLine(gate, 'enforce')}`)
    }
    if (enforce) return enforceResult(approvedNow, gate, review.body)
    return { ...decide({ approved: approvedNow, open: importantCount(open), ruleChanges, reviewed: true }), body: review.body }
}
