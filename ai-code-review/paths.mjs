import { posix } from 'node:path'

export function safeRepoPath(path) {
    if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\0')) return null
    const normal = posix.normalize(path)
    if (normal === '.' || normal === '..' || normal.startsWith('../')) return null
    return normal
}
