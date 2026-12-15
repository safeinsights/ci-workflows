// The rules for a pass without a person, in the spec's order. Pure: the caller gathers the facts.
import { protectedHits } from './globs.mjs'

export function changedPaths(files) {
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]))
}

const fail = (rule, reason) => ({ ok: false, rule, reason })

export function autoPass(facts) {
    const { pull, membership, files, protectedPaths, maxChangedLines, findersFailed, openImportant, openPreExisting, ruleChanges, impact } =
        facts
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
    const lines = files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0)
    if (lines > maxChangedLines) return fail(6, `The PR changes ${lines} lines; the limit is ${maxChangedLines}.`)
    // A failed finder reviewed nothing, so its empty list is no proof that the code has no problem.
    if (findersFailed) return fail(7, `${findersFailed} finder run(s) failed, so the review is not complete.`)
    if (openImportant || openPreExisting) {
        return fail(7, `${openImportant} Important and ${openPreExisting} Pre-existing finding(s) are open.`)
    }
    if (impact !== 'low') return fail(8, `The judged impact is ${impact}.`)
    return { ok: true }
}

export function verdictLine(result, mode) {
    if (result.ok) return mode === 'enforce' ? 'Passes without a person.' : 'Would pass without a person.'
    if (result.error) return `Needs a person. ${result.error}`
    return `Needs a person: rule ${result.rule}. ${result.reason}`
}
