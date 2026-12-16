import { createHash } from 'node:crypto'
import { safeRepoPath } from './paths.mjs'

export const SEVERITIES = ['important', 'pre_existing', 'nit']

export function validFinding(raw, fileExists) {
    if (raw === null || typeof raw !== 'object') return null
    const file = safeRepoPath(raw.file)
    if (!file || !fileExists(file)) return null
    if (!Number.isInteger(raw.line) || raw.line < 1) return null
    if (!SEVERITIES.includes(raw.severity)) return null
    if (typeof raw.summary !== 'string' || !raw.summary.trim() || typeof raw.evidence !== 'string') return null
    return { file, line: raw.line, severity: raw.severity, summary: raw.summary.trim(), evidence: raw.evidence.trim() }
}

export function fingerprint({ file, summary }) {
    const words = summary.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    return createHash('sha256').update(`${file}\n${words}`).digest('hex').slice(0, 16)
}

const words = (summary) => new Set(summary.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])

// Two finders word the same bug differently; two different bugs on nearby lines share few words.
export function sameProblem(a, b) {
    const wa = words(a.summary)
    const wb = words(b.summary)
    const shared = [...wa].filter((w) => wb.has(w)).length
    return shared / (new Set([...wa, ...wb]).size || 1) >= 0.5
}

export function mergeDuplicates(findings) {
    const kept = []
    for (const f of findings) {
        const i = kept.findIndex(
            (k) => k.file === f.file && k.severity === f.severity && Math.abs(k.line - f.line) <= 3 && sameProblem(k, f),
        )
        if (i === -1) kept.push(f)
        else if (f.evidence.length > kept[i].evidence.length) kept[i] = f
    }
    return kept
}

export function dropRepeats(findings, priorFingerprints, added) {
    const prior = new Set(priorFingerprints)
    return findings.filter((f) => !prior.has(fingerprint(f)) || added.get(f.file)?.has(f.line))
}

// A new blocking finding that an open finding of the same severity already tracks moves that
// finding's line, so the gate counts the problem once. The open line is current (the recheck gives
// it), so a match must also be near it: the same wording elsewhere in the file is a different bug.
export function absorbOpen(findings, open) {
    const updated = open.map((o) => ({ ...o }))
    const kept = []
    for (const f of findings) {
        const match =
            f.severity !== 'nit' &&
            updated.find(
                (o) =>
                    (o.severity ?? 'important') === f.severity &&
                    o.file === f.file &&
                    Math.abs(o.line - f.line) <= 3 &&
                    (o.fingerprint === fingerprint(f) || sameProblem(o, f)),
            )
        if (match) match.line = f.line
        else kept.push(f)
    }
    return { findings: kept, open: updated }
}

export function tallyVotes(items, verdictSets, required) {
    const confirms = (set, id) => set.find((v) => v.id === id)?.verdict === 'confirm'
    return items.filter((item) => verdictSets.filter((set) => confirms(set, item.id)).length >= required)
}

export function sortBySeverity(findings) {
    return [...findings].sort(
        (a, b) =>
            SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.file.localeCompare(b.file) || a.line - b.line,
    )
}

export function capNits(sorted, max) {
    let nits = 0
    return sorted.filter((f) => f.severity !== 'nit' || ++nits <= max)
}

export function countBySeverity(findings) {
    const counts = { important: 0, pre_existing: 0, nit: 0 }
    for (const f of findings) counts[f.severity]++
    return counts
}
