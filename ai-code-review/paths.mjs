import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'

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
    // Like realPath, but a missing file resolves to where it would be. A PR that deletes the target of
    // a rule symlink leaves the link dangling, and the deleted path must still match it.
    function resolvePath(path, hops = 0) {
        const safe = safeRepoPath(path)
        if (!safe || hops > 40) return null
        const real = realPath(safe)
        if (real !== null) return real
        const parent = posix.dirname(safe) === '.' ? '' : resolvePath(posix.dirname(safe), hops + 1)
        if (parent === null) return null
        const here = posix.join(parent, posix.basename(safe))
        let link
        try {
            if (!lstatSync(join(root, here)).isSymbolicLink()) return null
            link = readlinkSync(join(root, here))
        } catch {
            return here
        }
        if (isAbsolute(link)) {
            if (!link.startsWith(root + sep)) return null
            return resolvePath(relative(root, link).split(sep).join(posix.sep), hops + 1)
        }
        return resolvePath(posix.join(parent, link), hops + 1)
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
    readRepoFile.resolvePath = resolvePath
    return readRepoFile
}
