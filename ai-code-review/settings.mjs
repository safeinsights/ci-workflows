// Read from the base commit, so a PR cannot change the settings that judge it.
export const SETTINGS_PATH = '.github/ai-review.json'
const KEYS = ['depth', 'protectedPaths', 'maxChangedLines', 'maxAutoPassImpact', 'maxChangedLinesMedium', 'testPaths']
const DEPTH_NAMES = ['quick', 'standard', 'deep']
const AUTO_PASS_IMPACTS = ['low', 'medium']

// A medium-risk PR passes without a person only when it also changes a file that matches one of these.
export const DEFAULT_TEST_PATHS = ['**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.py', '**/tests/**', '**/test/**', '**/__tests__/**']

const isGlobList = (v) => Array.isArray(v) && v.every((p) => typeof p === 'string' && p.trim())
const isCount = (v) => Number.isInteger(v) && v >= 0

export function parseSettings(text, fallbackDepth) {
    const defaults = {
        depth: fallbackDepth || 'standard',
        protectedPaths: [],
        maxChangedLines: 400,
        // Unset: the gate allows medium with the default risk guide and only low with a repo's own guide.
        maxAutoPassImpact: null,
        maxChangedLinesMedium: 200,
        testPaths: DEFAULT_TEST_PATHS,
    }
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
    if (!isGlobList(protectedPaths)) throw new Error(`${SETTINGS_PATH}: protectedPaths must be a list of globs.`)
    const maxChangedLines = raw.maxChangedLines ?? defaults.maxChangedLines
    if (!isCount(maxChangedLines)) throw new Error(`${SETTINGS_PATH}: maxChangedLines must be a whole number, 0 or more.`)
    const maxAutoPassImpact = raw.maxAutoPassImpact ?? defaults.maxAutoPassImpact
    if (maxAutoPassImpact !== null && !AUTO_PASS_IMPACTS.includes(maxAutoPassImpact)) throw new Error(`${SETTINGS_PATH}: maxAutoPassImpact must be low or medium.`)
    const maxChangedLinesMedium = raw.maxChangedLinesMedium ?? defaults.maxChangedLinesMedium
    if (!isCount(maxChangedLinesMedium)) {
        throw new Error(`${SETTINGS_PATH}: maxChangedLinesMedium must be a whole number, 0 or more.`)
    }
    const testPaths = raw.testPaths ?? defaults.testPaths
    if (!isGlobList(testPaths) || !testPaths.length) throw new Error(`${SETTINGS_PATH}: testPaths must be a non-empty list of globs.`)
    return { depth, protectedPaths, maxChangedLines, maxAutoPassImpact, maxChangedLinesMedium, testPaths }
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
