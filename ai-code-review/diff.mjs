// Parses the unified diff that the GitHub compare API returns.

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

// git C-quotes paths with unusual characters; JSON.parse reads the common escapes.
function unquote(path) {
    if (!path.startsWith('"')) return path
    try {
        return JSON.parse(path)
    } catch {
        return path.slice(1, -1)
    }
}

function stripSide(path, side) {
    const p = unquote(path)
    return p.startsWith(side) ? p.slice(side.length) : p
}

function headerPath(line) {
    const i = line.lastIndexOf(' b/')
    return i === -1 ? null : line.slice(i + 3)
}

export function parseDiff(text) {
    const files = new Map()
    const open = (path) => {
        if (!files.has(path)) files.set(path, { added: new Set(), commentable: new Set() })
        return files.get(path)
    }
    let current = null
    let oldPath = null
    let inHunk = false
    let line = 0

    for (const raw of text.split('\n')) {
        if (raw.startsWith('diff --git ')) {
            inHunk = false
            oldPath = null
            const path = headerPath(raw)
            current = path ? open(path) : null
            continue
        }
        if (!inHunk) {
            if (raw.startsWith('rename from ')) {
                open(unquote(raw.slice('rename from '.length)))
                continue
            }
            if (raw.startsWith('--- ')) {
                const source = raw.slice(4)
                oldPath = source === '/dev/null' ? null : stripSide(source, 'a/')
                continue
            }
            if (raw.startsWith('+++ ')) {
                const target = raw.slice(4)
                const path = target === '/dev/null' ? oldPath : stripSide(target, 'b/')
                if (path) current = open(path)
                continue
            }
        }
        const hunk = HUNK.exec(raw)
        if (hunk) {
            inHunk = true
            line = Number(hunk[1])
            continue
        }
        if (!inHunk || !current) continue
        if (raw.startsWith('+')) {
            current.added.add(line)
            current.commentable.add(line)
            line++
        } else if (raw.startsWith(' ')) {
            current.commentable.add(line)
            line++
        } else if (!raw.startsWith('-') && !raw.startsWith('\\')) {
            inHunk = false
        }
    }
    return files
}

export function addedLines(files) {
    return new Map([...files].map(([path, f]) => [path, f.added]))
}

export function filterDiffText(text, keep) {
    return text
        // Only after \n: with the m flag, ^ also matches after \r, U+2028 and U+2029 inside a line.
        .split(/(?<=\n)(?=diff --git )/)
        .filter((block) => block.startsWith('diff --git ') && [...parseDiff(block).keys()].some((p) => keep.has(p)))
        .join('')
}
