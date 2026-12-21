// The rules for a pass without a person, in the spec's order. Pure: the caller gathers the facts.
import { matchingPaths, protectedHits } from './globs.mjs'
import { LEVELS } from './judge.mjs'

export function changedPaths(files) {
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]))
}

// fix: for the rules that a push can repair, what the author must change ({ why, next, override }).
// Then the review asks the author for changes; a person's approval is only the way around it.
const fail = (rule, reason, fix) => ({ ok: false, rule, reason, ...(fix ? { fix } : {}) })
const count = (n, kind) => (n ? `${n} ${kind} problem${n === 1 ? '' : 's'}` : '')

export function autoPass(facts) {
    const { pull, membership, files, protectedPaths, maxChangedLines, findersFailed, openImportant, openPreExisting, ruleChanges, impact } =
        facts
    // The fallbacks are the strictest values, for a caller that leaves the settings out.
    const { maxAutoPassImpact = 'low', testPaths = [] } = facts
    if (pull.base.ref !== pull.base.repo.default_branch) return fail(1, 'The PR does not target the default branch.')
    if (membership?.startsWith('The author')) return fail(2, membership)
    if (membership) return fail(3, membership)
    // The files API stops at 3000 entries; a protected path past the cut must not go unseen.
    if (files.length !== pull.changed_files) {
        return fail(4, `GitHub listed ${files.length} of the ${pull.changed_files} changed files, so protected paths cannot be checked.`)
    }
    const hits = protectedHits(changedPaths(files), protectedPaths)
    if (hits.length) return fail(5, `The PR changes protected paths: ${hits.join(', ')}.`)
    if (ruleChanges.length) return fail(5, `The PR changes review rule files: ${ruleChanges.join(', ')}.`)
    // A bound that no model decides: it limits what a PR that steers the finders or the judges can reach.
    const lines = files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0)
    if (lines > maxChangedLines) return fail(6, `The PR changes ${lines} lines; the limit is ${maxChangedLines}.`)
    // A failed finder reviewed nothing, so its empty list is no proof that the code has no problem.
    if (findersFailed) return fail(7, `${findersFailed} finder run(s) failed, so the review is not complete.`)
    if (openImportant || openPreExisting) {
        const found = [count(openImportant, 'Important'), count(openPreExisting, 'Pre-existing')].filter(Boolean).join(' and ')
        return fail(7, `${openImportant} Important and ${openPreExisting} Pre-existing finding(s) are open.`, {
            why: `The review found ${found}. See the findings below.`,
            next: 'Fix the problems and push. The review runs again on the push.',
            override: 'If a finding is wrong',
        })
    }
    // Unknown is not a level, so it always fails here.
    const rank = LEVELS.indexOf(impact)
    if (rank < 0 || rank > LEVELS.indexOf(maxAutoPassImpact)) return fail(8, `The judged impact is ${impact}.`)
    if (impact === 'medium') {
        // A rename or a deletion alone adds no test.
        const tests = matchingPaths(files.filter((f) => (f.additions ?? 0) > 0).map((f) => f.filename), testPaths)
        if (!tests.length) {
            return fail(9, 'The judged impact is medium and the PR adds no test lines.', {
                why: 'The risk is medium, and a medium-risk change passes only when it adds tests.',
                next: 'Add tests and push. The review runs again on the push.',
                override: 'If the change needs no tests',
            })
        }
    }
    return { ok: true, impact }
}

const OBSERVE_NOTE = 'This repo runs the review in observe mode: this is what enforce mode would do, and it does not change the result of this check.'

export const short = (sha) => String(sha).slice(0, 7)

// since: the earlier approval whose later changes this round reviewed ({ login, sha, empty }).
// ignored: an earlier approval that does not count ({ login, sha, why }).
const approvalOf = ({ login, sha }) => `${login}'s approval of commit ${short(sha)}`

// The top of the review body: the decision, the reason and the next step, for a person to read.
export function verdictSummary(result, mode, { head, since, ignored } = {}) {
    const enforce = mode === 'enforce'
    if (result.ok) {
        const subject = since ? 'the changes add tests' : 'the PR adds tests'
        const risk = result.impact === 'medium' ? `the risk is medium and ${subject}` : 'the risk is low'
        if (since) {
            const changes = since.empty
                ? 'The only changes since then come from merges of the base branch.'
                : `The changes since then have no blocking problems, and ${risk}.`
            return { title: 'approved', lines: [`${since.login} approved commit ${short(since.sha)}. ${changes} This PR does not need another review from a person.`] }
        }
        const found = `No blocking problems found, and ${risk}.`
        return enforce
            ? { title: 'approved', lines: [`${found} This PR does not need a review from a person.`] }
            : { title: 'would be approved', lines: [`${found} This PR would not need a review from a person.`, OBSERVE_NOTE] }
    }
    const { fix } = result
    const reason = fix ? fix.why : (result.error ?? result.reason)
    const need = fix ? 'need more work' : 'need a person'
    const why = since ? `**Why:** ${since.login} approved commit ${short(since.sha)}, but the changes since then ${need}. ${reason}` : `**Why:** ${reason}`
    if (!enforce) return { title: fix ? 'would need changes' : 'would need a person', lines: [why, OBSERVE_NOTE], rule: result.rule }
    const lines = [why]
    if (ignored) lines.push(`${approvalOf(ignored)} does not count: ${ignored.why}`)
    const latest = head ? `the latest commit (${short(head)})` : 'the latest commit'
    if (fix) {
        lines.push(`**Next step:** ${fix.next} ${fix.override}, a reviewer with write access can approve ${latest} and re-run this check.`)
        return { title: 'changes needed', lines, rule: result.rule }
    }
    lines.push(`**Next step:** A reviewer with write access approves ${latest} and re-runs this check.`)
    return { title: 'a person must approve this PR', lines, rule: result.rule }
}

// One line, for the check log and the dismissal message.
export function verdictLine(result, mode, { since } = {}) {
    if (result.ok) {
        if (since) return `Passes without a new approval: the changes since ${approvalOf(since)} are ${result.impact} impact.`
        const at = result.impact === 'medium' ? ' at medium impact' : ''
        return mode === 'enforce' ? `Passes without a person${at}.` : `Would pass without a person${at}.`
    }
    if (result.error) return `Needs a person. ${result.error}`
    const need = result.fix ? 'need more work' : 'need a person'
    const scope = since ? ` The changes since ${approvalOf(since)} ${need}.` : ''
    return `${result.fix ? 'Needs changes' : 'Needs a person'}: rule ${result.rule}.${scope} ${result.reason}`
}

// The check log's next step: the author's fix first, when a push can repair the rule.
export function nextStepLine(result) {
    const approve = 'a person must approve the head commit, then re-run this check.'
    return result.fix ? `${result.fix.next} Or ${approve}` : `A${approve.slice(1)}`
}
