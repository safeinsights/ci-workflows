// The review stages. GitHub, Codex and file access come in through ctx so that tests can fake them.
import { autoPass, nextStepLine, short, verdictLine, verdictSummary } from './autopass.mjs'
import { blocksByPath, changeSignatures, differingLines, diffFiles, filterDiffText, parseDiff } from './diff.mjs'
import { absorbOpen, capNits, dropRepeats, mergeDuplicates, sortBySeverity, tallyVotes, validFinding } from './findings.mjs'
import { approvalStands, botApprovals, canWrite, decide, earlierApprovals, hasHumanApproval, importantCount, latestMarker } from './gate.mjs'
import { loadGuide } from './guide.mjs'
import { judgeScope, riskSection, runJudges, skippedJudgement } from './judge.mjs'
import { membershipProblem } from './membership.mjs'
import { buildReview, openEntry, withoutInline } from './payload.mjs'
import { changesScope, fill, finderFocus } from './prompt.mjs'
import { withRetry } from './retry.mjs'
import { changedRuleFiles, collectRules, renderRules } from './rules.mjs'
import { loadSettings } from './settings.mjs'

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

// An approval of an earlier commit counts for the code up to that commit. Then this round reviews only
// the changes since it, so a small push after an approval (a test that the reviewer asked for) does
// not need the reviewer again. The commit must still be an ancestor of the head: after a rebase or a
// force-push, the approved code is gone.
// Tries the approvals newest first, and uses the first whose commit is still in the history; ignored
// names the newest one that did not count, so the review can say why.
async function approvalBase(ctx, pr, reviews, head, permissionOf) {
    let ignored
    for (const found of await earlierApprovals(reviews, head, permissionOf)) {
        try {
            const status = await ctx.github.compareStatus(found.sha, head)
            if (status !== 'ahead') {
                ignored ??= { ...found, why: 'that commit is no longer in the history of the PR, for example after a rebase or a force-push.' }
                continue
            }
            const [text, approvedText] = await Promise.all([ctx.github.diff(found.sha, head), ctx.github.diff(pr.base.sha, found.sha)])
            return { since: found, text, approvedText, ...(ignored ? { ignored } : {}) }
        } catch (err) {
            ignored ??= { ...found, why: `the changes since that commit could not be read (${err.message}).` }
        }
    }
    return ignored ? { ignored } : {}
}

// The paths whose change by the PR differs between the approved commit and the head. A path that only
// a merge of the base branch changed has the same PR change at both, so the approval covers it. A
// deletion, a revert to the base text, or a file the PR adds and then deletes changes the PR change,
// so it is reviewed: an added line alone does not show these. A path that is the same at both commits
// but whose PR change still differs (a merge conflict resolved to the PR's version undoes a base
// change) is reviewed too.
//
// text is a unified diff of those paths, for the path rules. view is what the models read: the PR's
// change to each path at both commits. The diff between the commits is not shown, because in a file
// that a merge changed, the base branch's lines show in it as additions of the PR.
function changedSinceApproval(rawText, approvedText, fullText, since, head) {
    const raw = parseDiff(rawText)
    const before = changeSignatures(approvedText)
    const after = changeSignatures(fullText)
    const approvedBlocks = blocksByPath(approvedText)
    const headBlocks = blocksByPath(fullText)
    // A rename since the approval, by the PR or by a merge: the new path's change is compared with the
    // approved change of the old path, and the old path is shown and counted under the new one. Both
    // paths stay in the path rules.
    // A rename of a file that the PR changes at neither commit came from the base branch.
    const renamed = new Map(diffFiles(rawText).flatMap((f) => (f.previous_filename ? [[f.filename, f.previous_filename]] : [])))
    const newPath = new Map([...renamed].map(([to, from]) => [from, to]))
    const sources = new Set(newPath.keys())
    const approvedOf = (path) => approvedBlocks.get(path) ?? approvedBlocks.get(renamed.get(path))
    const touched = (path) => headBlocks.has(path) || approvedOf(path) !== undefined
    const differs = (path) => {
        if (renamed.has(path)) return touched(path)
        if (sources.has(path)) return touched(newPath.get(path))
        return before.get(path) !== after.get(path)
    }
    const changed = new Set([...raw.keys()].filter(differs))
    const undone = new Set([...after.keys()].filter((path) => !raw.has(path) && differs(path)))
    const paths = [...changed, ...undone].filter((path) => !sources.has(path))
    const lines = new Map(paths.map((path) => [path, differingLines(approvedOf(path), headBlocks.get(path))]))
    const view = paths
        .map((path) =>
            [
                `=== ${path}${renamed.has(path) ? ` (renamed from ${renamed.get(path)} since the approved commit)` : ''}`,
                `--- The pull request's change to this file at the approved commit ${short(since.sha)} (approved):`,
                approvedOf(path) ?? '(The pull request did not change this file at that commit.)\n',
                `--- The pull request's change to this file at the head ${short(head)}:`,
                headBlocks.get(path) ?? '(The pull request no longer changes this file.)\n',
            ].join('\n'),
        )
        .join('\n')
    return { text: filterDiffText(rawText, changed) + filterDiffText(fullText, undone), view, lines }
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
async function judgeRound(ctx, pr, { judgeText, since, rules, open, ruleChanges }) {
    if (open.length || ruleChanges.length) {
        return skippedJudgement('Not judged: findings or rule-file changes block approval.')
    }
    if (since?.empty) return skippedJudgement('Not judged: the only changes since the approval come from merges of the base branch.', 'low')
    const guide = await loadGuide(ctx.github, pr.base.sha)
    const diffPath = await ctx.writeTemp(since ? 'since-approval.diff' : 'full.diff', judgeText)
    const values = {
        PR: pr.number,
        REPO: ctx.repo,
        TITLE: pr.title ?? '',
        DESCRIPTION: pr.body ?? '',
        DIFF_PATH: diffPath,
        SCOPE: judgeScope(diffPath, since),
        RULES: renderRules(rules),
    }
    return runJudges(ctx, values, guide)
}

// A repo's own risk guide can predate medium auto-pass and rate as medium a change that a revert
// does not repair. With that guide, medium passes only when the repo sets it.
const defaultAutoPassImpact = (guide) => (guide === 'default' ? 'medium' : 'low')

async function gateRound(ctx, pr, settings, { findersFailed, open, ruleChanges, judgement, since, deltaFiles }) {
    // These lists describe the PR as it is now. Files first, then commits: if the last commit is still
    // the reviewed head, no push came before either read. After an earlier approval, the path and
    // size rules apply to the changes since it; the commit rules still apply to every commit.
    const files = since ? deltaFiles : await ctx.github.pullFiles(pr.number)
    const pull = since ? { ...pr, changed_files: files.length } : pr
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
        pull,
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

function enforceResult(approved, gate, body, since) {
    if (approved) return { pass: true, reasons: ['A person approved the head commit.'], body }
    if (gate.ok) {
        if (since) return { pass: true, reasons: [`${verdictLine(gate, 'enforce', { since })} No blocking findings.`], body }
        return { pass: true, reasons: [`Passes without a person: ${gate.impact} impact, no blocking findings.`], body }
    }
    const reason = `${verdictLine(gate, 'enforce', { since })} ${nextStepLine(gate)}`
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
// The earlier approval must also still stand: its author can request changes while the review runs.
async function recheckBeforeApproval(ctx, pr, permissionOf, gate, since) {
    const commits = await ctx.github.pullCommits(pr.number)
    const listedHead = commits.at(-1)?.sha
    if (listedHead !== pr.head.sha) {
        return { ok: false, rule: 4, reason: `The PR head is now ${listedHead}, not the reviewed ${pr.head.sha}.` }
    }
    const reviews = await ctx.github.listReviews(pr.number)
    if (await hasHumanApproval(reviews, pr.head.sha, permissionOf)) {
        return { ok: false, error: 'A person approved the head commit during the review, so only that approval counts.' }
    }
    if (since && !(await approvalStands(reviews, pr.head.sha, permissionOf, since))) return approvalChanged(since)
    return gate
}

const approvalChanged = (since) => ({ ok: false, error: `${since.login}'s approval of commit ${since.sha.slice(0, 7)} changed during the review.` })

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
    let rules = collectRules(changedFiles, ctx.readRepoFile)
    let ruleChanges = changedRuleFiles(changedFiles, rules, ctx.readRepoFile.resolvePath)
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
    // Only the pinned enforce run approves, so only it reviews from an earlier approval.
    const base = enforce ? await approvalBase(ctx, pr, reviews, head, permissionOf) : {}
    if (base.ignored) ctx.log(`${base.ignored.login}'s approval of ${base.ignored.sha} does not count: ${base.ignored.why}`)
    const { text: rawText, incremental } = base.since ? { text: base.text, incremental: true } : await roundDiffText(ctx, previous, head, fullText)
    const split = splitRoundLines(parseDiff(rawText), full)
    const { prAdded } = split
    // Since an approval, every line of a reviewed file counts: a line put back to its base text is not
    // an added line of the PR diff, but it is the change to review.
    const baseAdded = base.since ? new Map() : split.baseAdded
    const delta = base.since ? changedSinceApproval(rawText, base.approvedText, fullText, base.since, head) : null
    const roundText = delta ? delta.text : filterDiffText(rawText, split.keep)
    const roundDiff = parseDiff(roundText)
    const since = base.since ? { ...base.since, empty: roundDiff.size === 0 } : null
    // What the models read: the PR's change at both commits after an approval, else the round diff.
    const promptText = delta ? delta.view : roundText
    if (since) {
        // The rule files that govern the changes since the approval; the approved code had its review.
        const scope = [...roundDiff.keys()]
        rules = collectRules(scope, ctx.readRepoFile)
        ruleChanges = changedRuleFiles(scope, rules, ctx.readRepoFile.resolvePath)
    }
    const notes = []
    let findings = []
    // Every open finding is rechecked in every round: it costs only verifier calls, and an open
    // finding in a file that no push changes again has no other way to close.
    let stillOpen = previous?.open ?? []
    let finderRuns = 0
    let findersFailed = 0

    if (roundDiff.size > 0 || stillOpen.length) {
        const diffPath = await ctx.writeTemp(since ? 'since-approval.diff' : 'round.diff', promptText)
        const shared = { PR: pr.number, REPO: ctx.repo, DIFF_PATH: diffPath, RULES: renderRules(rules), SCOPE: changesScope(diffPath, since, 'Check') }
        let fresh = []
        if (roundDiff.size > 0) {
            const values = { ...shared, TITLE: pr.title ?? '', DESCRIPTION: pr.body ?? '', SCOPE: changesScope(diffPath, since, 'Review') }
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
    const judgeText = since ? promptText : fullText
    // After an approval the path rules read the changed files, and the size rule counts only the lines
    // whose PR change differs: a merged file's base lines are not changes of the PR.
    // A file with no count of its own keeps the line counts of the diff, so none counts as 0.
    const deltaFiles = delta
        ? diffFiles(roundText).map((f) => ({ ...f, ...(delta.lines.get(f.filename) ?? delta.lines.get(f.previous_filename) ?? {}) }))
        : null
    const verdict =
        enforce || ctx.judge
            ? await verdictRound(ctx, pr, settings, { judgeText, since, deltaFiles, rules, findersFailed, open, ruleChanges })
            : { judgement: null, gate: null }
    const { judgement } = verdict
    const gate = enforce && verdict.gate.ok ? await recheckBeforeApproval(ctx, pr, permissionOf, verdict.gate, since) : verdict.gate
    const summary = judgement ? verdictSummary(gate, ctx.mode, { head, since, ignored: base.ignored }) : null
    const risk = judgement ? riskSection(judgement, since ? 'the changes since the approval' : 'this PR') : null
    // Only the pinned ruleset run approves: a repo's own caller runs code that the PR can change.
    const approve = enforce && gate.ok
    const { review } = buildReview({ ...reviewInput, verdict: summary, risk, approve })
    await postReview(ctx, pr.number, review)
    // Read approvals again: one that arrived during the Codex stages must not be overwritten by this result.
    const reviewsNow = await ctx.github.listReviews(pr.number)
    const approvedNow = await hasHumanApproval(reviewsNow, head, permissionOf)
    // The approval that the bot built on can be withdrawn between the last check and the post.
    const final = approve && since && !approvedNow && !(await approvalStands(reviewsNow, head, permissionOf, since)) ? approvalChanged(since) : gate
    if (enforce && !final.ok) {
        await dismissBotApprovals(ctx, pr, reviewsNow, `The AI review no longer passes this PR. ${verdictLine(final, 'enforce', { since })}`)
    }
    if (enforce) return enforceResult(approvedNow, final, review.body, since)
    return { ...decide({ approved: approvedNow, open: importantCount(open), ruleChanges, reviewed: true }), body: review.body }
}
