// Parses the unified diff that the GitHub compare API returns.

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

// git C-quotes paths with unusual characters: a non-ASCII name is octal escapes of its UTF-8 bytes,
// so the protected-path rules must see the decoded name.
export function unquote(path) {
    if (!path.startsWith('"') || !path.endsWith('"') || path.length < 2) return path
    const bytes = []
    const body = path.slice(1, -1)
    for (let i = 0; i < body.length; i++) {
        const c = body[i]
        if (c !== '\\') {
            bytes.push(...new TextEncoder().encode(c))
            continue
        }
        const octal = /^[0-7]{3}/.exec(body.slice(i + 1))
        if (octal) {
            bytes.push(parseInt(octal[0], 8))
            i += 3
        } else if (body[i + 1] in ESCAPES) {
            bytes.push(ESCAPES[body[++i]])
        } else {
            bytes.push(92)
        }
    }
    return new TextDecoder().decode(new Uint8Array(bytes))
}

function stripSide(path, side) {
    const p = unquote(path)
    return p.startsWith(side) ? p.slice(side.length) : p
}

// The new path of a diff --git line; a block with no --- and +++ lines (a rename, a mode change or a
// binary file) has no other source for it.
function headerPath(line) {
    if (line.endsWith('"')) {
        const q = line.lastIndexOf(' "b/')
        return q === -1 ? null : stripSide(line.slice(q + 1), 'b/')
    }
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

// Only after \n: with the m flag, ^ also matches after \r, U+2028 and U+2029 inside a line.
const blocks = (text) => text.split(/(?<=\n)(?=diff --git )/).filter((block) => block.startsWith('diff --git '))

// The files of a diff in the shape of the PR files API, for the gate rules. A rename counts under its
// new path; its old path is listed with no lines, so a protected path that it leaves is still seen.
export function diffFiles(text) {
    const files = []
    for (const block of blocks(text)) {
        // parseDiff opens the new path (from the diff --git line) before the old path of a rename.
        const [filename, previous] = parseDiff(block).keys()
        if (!filename) continue
        let additions = 0
        let deletions = 0
        // The --- and +++ header lines come before the first hunk.
        const first = block.indexOf('\n@@ ')
        for (const line of first === -1 ? [] : block.slice(first + 1).split('\n')) {
            if (line.startsWith('+')) additions++
            else if (line.startsWith('-')) deletions++
        }
        files.push({ filename, additions, deletions, ...(previous ? { previous_filename: previous } : {}) })
    }
    return files
}

// What the diff does to each path, without line numbers: the header lines, and the hunk lines in order.
// A merge of the base branch that only moves a change keeps its signature. The context lines stay,
// so a commit that moves a changed line changes it. The index line is kept only for a binary file,
// whose content shows nowhere else.
export function changeSignatures(text) {
    const out = new Map()
    for (const block of blocks(text)) {
        const lines = block.split('\n')
        const binary = lines.some((l) => l.startsWith('Binary files ') || l === 'GIT binary patch')
        const first = lines.findIndex((l) => l.startsWith('@@ '))
        const header = (first === -1 ? lines : lines.slice(0, first)).filter((l) => l && (binary || !l.startsWith('index ')))
        // A hunk header becomes @@, so that two hunks do not join into one.
        const body = first === -1 ? [] : lines.slice(first).map((l) => (l.startsWith('@@ ') ? '@@' : l))
        const signature = [...header, ...body].join('\n')
        for (const path of parseDiff(block).keys()) out.set(path, (out.get(path) ?? '') + signature)
    }
    return out
}

// The diff text for each path, as git wrote it. A rename block is under its new and its old path.
export function blocksByPath(text) {
    const out = new Map()
    for (const block of blocks(text)) {
        for (const path of parseDiff(block).keys()) out.set(path, (out.get(path) ?? '') + block)
    }
    return out
}

// How the PR's change to a path differs between two diffs, without line numbers: additions are the
// added lines that only the later diff has, the lines that the PR now adds. Every other difference is
// a deletion, so a removed test line never counts as an added one. A change of context alone (a
// moved line) counts as 1 deletion, so the size rule still sees it.
export function differingLines(before = '', after = '') {
    // The hunks only: the header lines name the paths, which a rename changes.
    const hunks = (text) => {
        const lines = text.split('\n')
        const first = lines.findIndex((l) => l.startsWith('@@ '))
        return first === -1 ? [] : lines.slice(first)
    }
    // Inside a hunk, a line that starts with --- or +++ is a changed line, not a header.
    const changed = (text) => hunks(text).filter((l) => /^[+-]/.test(l))
    const counts = new Map()
    for (const l of changed(before)) counts.set(l, (counts.get(l) ?? 0) + 1)
    let additions = 0
    let deletions = 0
    for (const l of changed(after)) {
        if (counts.get(l) > 0) counts.set(l, counts.get(l) - 1)
        else if (l.startsWith('+')) additions++
        else deletions++
    }
    deletions += [...counts.values()].reduce((a, b) => a + b, 0)
    const body = (text) => hunks(text).map((l) => (l.startsWith('@@ ') ? '@@' : l)).join('\n')
    if (additions + deletions === 0 && body(before) !== body(after)) deletions = 1
    return { additions, deletions }
}

export function filterDiffText(text, keep) {
    return blocks(text)
        .filter((block) => [...parseDiff(block).keys()].some((p) => keep.has(p)))
        .join('')
}
