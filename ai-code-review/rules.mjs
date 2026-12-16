// Finds the review rules that the repository under review supplies.
import { posix } from 'node:path'
import { safeRepoPath } from './paths.mjs'

export const RULE_FILE_NAMES = ['CLAUDE.md', 'AGENTS.md', 'REVIEW.md']
export const MAX_RULE_CHARS = 40_000

export function parseImports(text) {
    const paths = []
    for (const match of text.matchAll(/^@(\S+)[ \t]*$/gm)) {
        const path = safeRepoPath(match[1])
        if (path && !path.startsWith('~')) paths.push(path)
    }
    return paths
}

const clip = (text) =>
    text.length > MAX_RULE_CHARS ? `${text.slice(0, MAX_RULE_CHARS)}\n\n[truncated at ${MAX_RULE_CHARS} characters]` : text

export function collectRules(changedFiles, readRepoFile) {
    const resolvePath = readRepoFile.resolvePath ?? ((path) => path)
    const root = []
    const imports = new Set()
    // A rule link whose target the PR deleted reads as missing. Its target is still a rule source.
    const dangling = []
    const read = (path) => {
        const text = readRepoFile(path)
        if (text === null) dangling.push(path)
        return text
    }
    for (const name of RULE_FILE_NAMES) {
        const text = read(name)
        if (text === null) continue
        root.push({ path: name, text: clip(text) })
        for (const path of parseImports(text)) imports.add(path)
    }
    for (const path of imports) {
        if (RULE_FILE_NAMES.includes(path)) continue
        const text = read(path)
        if (text !== null) root.push({ path, text: clip(text) })
    }

    const nested = new Map()
    for (const file of changedFiles) {
        for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
            const path = `${dir}/REVIEW.md`
            const text = read(path)
            if (text === null) continue
            if (!nested.has(path)) nested.set(path, { path, text: clip(text), appliesTo: [] })
            nested.get(path).appliesTo.push(file)
            break
        }
    }
    const found = [...root, ...nested.values()].map((r) => resolvePath(r.path))
    const targets = dangling.map((path) => [path, resolvePath(path)]).filter(([path, target]) => target !== path).map(([, target]) => target)
    const sources = [...new Set([...found, ...targets])].filter((path) => path !== null)
    return { root, nested: [...nested.values()], imports: [...imports], sources }
}

// A rule file can be a symlink, or sit under a symlinked folder. A PR that changes the target, or a
// link on the way to it, changes the rules as much as an edit of the rule file itself. resolvePath
// must resolve a deleted file too.
export function changedRuleFiles(changedFiles, { imports, sources = [] }, resolvePath = (path) => path) {
    const imported = new Set(imports)
    const leadsToRule = (file) => {
        const real = resolvePath(file)
        return real !== null && sources.some((source) => source === real || source.startsWith(`${real}/`))
    }
    return changedFiles.filter((file) => RULE_FILE_NAMES.includes(posix.basename(file)) || imported.has(file) || leadsToRule(file))
}

export function renderRules({ root, nested }) {
    if (!root.length && !nested.length) return 'The repository has no review rule files.'
    return [
        ...root.map((r) => `### ${r.path}\n\n${r.text}`),
        ...nested.map((n) => `### ${n.path} (applies to: ${n.appliesTo.join(', ')})\n\n${n.text}`),
    ].join('\n\n')
}
