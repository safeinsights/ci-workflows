// The review body carries the state of the review between rounds in a hidden HTML comment.

const PREFIX = '<!-- ai-code-review v5 '
const SUFFIX = ' -->'
const SHA = /^[0-9a-f]{40}$/

export function writeMarker(state) {
    // Escaping < and > keeps a summary from ending the comment or faking another marker prefix.
    const json = JSON.stringify(state).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
    return `${PREFIX}${json}${SUFFIX}`
}

const isOpenFinding = (o) =>
    o !== null &&
    typeof o === 'object' &&
    typeof o.fingerprint === 'string' &&
    typeof o.file === 'string' &&
    Number.isInteger(o.line) &&
    typeof o.summary === 'string' &&
    (o.evidence === undefined || typeof o.evidence === 'string') &&
    (o.severity === undefined || o.severity === 'important' || o.severity === 'pre_existing')

export function readMarker(body) {
    if (typeof body !== 'string') return null
    const start = body.lastIndexOf(PREFIX)
    if (start === -1) return null
    const end = body.indexOf(SUFFIX, start + PREFIX.length)
    if (end === -1) return null
    let state
    try {
        state = JSON.parse(body.slice(start + PREFIX.length, end))
    } catch {
        return null
    }
    if (state === null || typeof state !== 'object') return null
    if (!SHA.test(state.head) || !Number.isInteger(state.round) || state.round < 1) return null
    if (!Array.isArray(state.open) || !state.open.every(isOpenFinding)) return null
    if (!Array.isArray(state.fingerprints) || !state.fingerprints.every((f) => typeof f === 'string')) return null
    return { head: state.head, round: state.round, open: state.open, fingerprints: state.fingerprints }
}
