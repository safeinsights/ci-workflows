// Paths that always need a person, for every repo (see the v6 spec, Approval rules).
export const BUILT_IN_PROTECTED = [
    '.github/**',
    '**/CODEOWNERS',
    '**/CLAUDE.md',
    '**/AGENTS.md',
    '**/AGENTS.override.md',
    '**/REVIEW.md',
    '**/package.json',
    '**/pnpm-lock.yaml',
    '**/package-lock.json',
    '**/yarn.lock',
    'pnpm-workspace.yaml',
    '**/.npmrc',
    '.gitmodules',
    '**/.nvmrc',
    '**/.tool-versions',
    // Codex reads project config from the checkout; a PR must not steer its own review.
    '.codex/**',
    '**/requirements*.txt',
    '**/requirements*.in',
    '**/Dockerfile*',
    '**/*.tf',
]

export function parseGlobs(text) {
    return (text ?? '').split(/\s+/).filter(Boolean)
}

export function globToRegExp(glob) {
    let re = ''
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i]
        if (c === '*' && glob[i + 1] === '*') {
            i++
            if (glob[i + 1] === '/') {
                i++
                re += '(?:.*/)?'
            } else {
                re += '.*'
            }
        } else if (c === '*') {
            re += '[^/]*'
        } else if (c === '?') {
            re += '[^/]'
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
        }
    }
    return new RegExp(`^${re}$`)
}

export function protectedHits(paths, extra) {
    const patterns = [...BUILT_IN_PROTECTED, ...extra].map(globToRegExp)
    return [...new Set(paths)].filter((p) => patterns.some((r) => r.test(p)))
}
