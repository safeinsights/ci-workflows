import { readFileSync, realpathSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'

export function safeRepoPath(path) {
    if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\0')) return null
    const normal = posix.normalize(path)
    if (normal === '.' || normal === '..' || normal.startsWith('../')) return null
    return normal
}

// Resolves symlinks before the containment check: a PR could add REVIEW.md -> /proc/self/environ,
// and whatever this returns goes into the model prompts.
export function createRepoReader(workspace) {
    const root = realpathSync(workspace)
    // The repo path that `path` resolves to after all symlinks, or null if it is missing or leaves the repo.
    function realPath(path) {
        const safe = safeRepoPath(path)
        if (!safe) return null
        try {
            const real = realpathSync(join(root, safe))
            if (!real.startsWith(root + sep)) return null
            return relative(root, real).split(sep).join(posix.sep)
        } catch {
            return null
        }
    }
    function readRepoFile(path) {
        const real = realPath(path)
        if (real === null) return null
        try {
            return readFileSync(join(root, real), 'utf8')
        } catch {
            return null
        }
    }
    readRepoFile.realPath = realPath
    return readRepoFile
}
