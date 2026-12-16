// Read from the base commit, so a PR cannot change the settings that judge it.
export const SETTINGS_PATH = '.github/ai-review.json'
const KEYS = ['depth', 'protectedPaths', 'maxChangedLines']
const DEPTH_NAMES = ['quick', 'standard', 'deep']

export function parseSettings(text, fallbackDepth) {
    const defaults = { depth: fallbackDepth || 'standard', protectedPaths: [], maxChangedLines: 400 }
    if (text === null) return defaults
    let raw
    try {
        raw = JSON.parse(text)
    } catch {
        throw new Error(`${SETTINGS_PATH} is not valid JSON.`)
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${SETTINGS_PATH} must hold a JSON object.`)
    const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k))
    if (unknown.length) throw new Error(`${SETTINGS_PATH} has unknown keys: ${unknown.join(', ')}.`)
    const depth = raw.depth ?? defaults.depth
    if (!DEPTH_NAMES.includes(depth)) throw new Error(`${SETTINGS_PATH}: depth must be quick, standard or deep.`)
    const protectedPaths = raw.protectedPaths ?? []
    if (!Array.isArray(protectedPaths) || !protectedPaths.every((p) => typeof p === 'string' && p.trim())) {
        throw new Error(`${SETTINGS_PATH}: protectedPaths must be a list of globs.`)
    }
    const maxChangedLines = raw.maxChangedLines ?? defaults.maxChangedLines
    if (!Number.isInteger(maxChangedLines) || maxChangedLines < 0) {
        throw new Error(`${SETTINGS_PATH}: maxChangedLines must be a whole number, 0 or more.`)
    }
    return { depth, protectedPaths, maxChangedLines }
}

// A failed read must not fall back to the defaults: the repo's own settings can be stricter.
export async function loadSettings(github, ref, fallbackDepth) {
    let text
    try {
        text = await github.fileAt(SETTINGS_PATH, ref)
    } catch (err) {
        throw new Error(`Could not read ${SETTINGS_PATH} at the base commit (${err.message}).`)
    }
    return parseSettings(text, fallbackDepth)
}
