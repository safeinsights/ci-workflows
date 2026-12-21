import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { addedLines, blocksByPath, changeSignatures, differingLines, diffFiles, filterDiffText, parseDiff, unquote } from '../../ai-code-review/diff.mjs'

const MODIFY = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,4 +10,5 @@ function f() {',
    ' const a = 1',
    '-const b = 2',
    '+const b = 3',
    '+const c = 4',
    ' --- not a header, a context line',
    '--- removed line that looks like a header',
    ' return a',
    '@@ -40,2 +40,2 @@',
    ' x',
    '+y',
    '\\ No newline at end of file',
    '',
].join('\n')

const DELETE = [
    'diff --git a/docs/REVIEW.md b/docs/REVIEW.md',
    'deleted file mode 100644',
    '--- a/docs/REVIEW.md',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-# Rules',
    '-skip nothing',
    '',
].join('\n')

const RENAME = [
    'diff --git a/old/REVIEW.md b/new/notes.md',
    'similarity index 100%',
    'rename from old/REVIEW.md',
    'rename to new/notes.md',
    '',
].join('\n')

const NEW_FILE = [
    'diff --git a/b.ts b/b.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/b.ts',
    '@@ -0,0 +1,2 @@',
    '+one',
    '+two',
    '',
].join('\n')

describe('parseDiff', () => {
    it('tracks added and context lines on the new side', () => {
        const a = parseDiff(MODIFY).get('src/a.ts')
        assert.deepEqual([...a.added], [11, 12, 41])
        assert.deepEqual([...a.commentable], [10, 11, 12, 13, 14, 40, 41])
    })

    it('records a deleted file with no commentable lines', () => {
        const files = parseDiff(DELETE)
        assert.deepEqual([...files.keys()], ['docs/REVIEW.md'])
        assert.equal(files.get('docs/REVIEW.md').commentable.size, 0)
    })

    it('records both sides of a rename with no hunks', () => {
        assert.deepEqual([...parseDiff(RENAME).keys()].sort(), ['new/notes.md', 'old/REVIEW.md'])
    })

    it('records a new file', () => {
        assert.deepEqual([...parseDiff(NEW_FILE).get('b.ts').added], [1, 2])
    })

    it('returns an empty map for an empty diff', () => {
        assert.equal(parseDiff('').size, 0)
    })
})

describe('addedLines', () => {
    it('maps each path to its added lines', () => {
        assert.deepEqual([...addedLines(parseDiff(NEW_FILE)).get('b.ts')], [1, 2])
    })
})

describe('diffFiles', () => {
    it('counts the added and removed lines of each file, and gives a rename its old path', () => {
        assert.deepEqual(diffFiles(MODIFY + DELETE + RENAME + NEW_FILE), [
            // The line that looks like a header is inside a hunk, so it is a removed line.
            { filename: 'src/a.ts', additions: 3, deletions: 2 },
            { filename: 'docs/REVIEW.md', additions: 0, deletions: 2 },
            { filename: 'new/notes.md', additions: 0, deletions: 0, previous_filename: 'old/REVIEW.md' },
            { filename: 'b.ts', additions: 2, deletions: 0 },
        ])
        assert.deepEqual(diffFiles(''), [])
    })
})

describe('unquote', () => {
    it('decodes the octal escapes of UTF-8 bytes and the C escapes', () => {
        assert.equal(unquote('"src/caf\\303\\251.ts"'), 'src/café.ts')
        assert.equal(unquote('"a\\tb\\"c\\\\d"'), 'a\tb"c\\d')
        assert.equal(unquote('plain.ts'), 'plain.ts')
    })

    it('gives the decoded paths of a quoted diff, also with no --- and +++ lines', () => {
        const quoted = ['diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"', 'old mode 100644', 'new mode 100755', ''].join('\n')
        assert.deepEqual([...parseDiff(quoted).keys()], ['café.ts'])
        assert.deepEqual(diffFiles(quoted), [{ filename: 'café.ts', additions: 0, deletions: 0 }])
    })
})

describe('changeSignatures', () => {
    const at = (start, lines) => ['diff --git a/a.ts b/a.ts', 'index 1111111..2222222 100644', '--- a/a.ts', '+++ b/a.ts', `@@ -${start} @@`, ...lines, ''].join('\n')

    it('is the same when only the line numbers or the index change', () => {
        const before = changeSignatures(at('1,2 +1,2', [' a', '-b', '+c']))
        const after = changeSignatures(at('9,2 +9,2 @@ function f()', [' a', '-b', '+c']).replace('1111111..2222222', '3333333..4444444'))
        assert.equal(before.get('a.ts'), after.get('a.ts'))
    })

    it('differs when a changed line moves to other context', () => {
        assert.notEqual(changeSignatures(at('1,2 +1,2', [' a', '-b', '+c'])).get('a.ts'), changeSignatures(at('1,2 +1,2', [' other', '-b', '+c'])).get('a.ts'))
    })

    it('differs when an added or a removed line differs', () => {
        assert.notEqual(changeSignatures(at('1,1 +1,1', ['-b', '+c'])).get('a.ts'), changeSignatures(at('1,1 +1,0', ['-b'])).get('a.ts'))
    })

    it('keeps the index line of a binary file, whose content shows nowhere else', () => {
        const binary = (index) => ['diff --git a/i.png b/i.png', `index ${index} 100644`, 'Binary files a/i.png and b/i.png differ', ''].join('\n')
        assert.notEqual(changeSignatures(binary('1111111..2222222')).get('i.png'), changeSignatures(binary('1111111..3333333')).get('i.png'))
    })
})

describe('blocksByPath and differingLines', () => {
    it('gives the block of each path, also under the old path of a rename', () => {
        const byPath = blocksByPath(MODIFY + RENAME)
        assert.equal(byPath.get('src/a.ts'), MODIFY)
        assert.equal(byPath.get('new/notes.md'), RENAME)
        assert.equal(byPath.get('old/REVIEW.md'), RENAME)
    })

    it('counts the changed lines that only one diff has, and a move as 1 deletion', () => {
        const a = '@@ -1 +1 @@\n a\n+x\n+y\n'
        assert.deepEqual(differingLines(a, '@@ -9 +9 @@\n a\n+x\n+y\n'), { additions: 0, deletions: 0 })
        assert.deepEqual(differingLines(a, '@@ -1 +1 @@\n a\n+x\n+z\n'), { additions: 1, deletions: 1 })
        assert.deepEqual(differingLines(a, '@@ -1 +1 @@\n b\n+x\n+y\n'), { additions: 0, deletions: 1 })
        // The removed line that looks like a header is inside a hunk, so it counts.
        assert.deepEqual(differingLines(undefined, MODIFY), { additions: 3, deletions: 2 })
    })

    it('never counts a removed line as an added one', () => {
        // The PR now deletes two test lines; before, it did not touch the file.
        assert.deepEqual(differingLines(undefined, '@@ -1,2 +0,0 @@\n-it(a)\n-it(b)\n'), { additions: 0, deletions: 2 })
        // The PR added two test lines and no longer does.
        assert.deepEqual(differingLines('@@ -0,0 +1,2 @@\n+it(a)\n+it(b)\n', undefined), { additions: 0, deletions: 2 })
    })

    it('ignores the paths in the headers, so a pure rename counts as 0', () => {
        const at = (path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n a\n+x\n`
        assert.deepEqual(differingLines(at('src/a.ts'), at('src/b.ts')), { additions: 0, deletions: 0 })
    })
})

describe('filterDiffText', () => {
    it('keeps only blocks for the given paths', () => {
        const text = filterDiffText(MODIFY + NEW_FILE, new Set(['b.ts']))
        assert.deepEqual([...parseDiff(text).keys()], ['b.ts'])
    })

    it('splits only at a header that starts a line', () => {
        // Carriage return, line separator, paragraph separator.
        for (const sep of [0x0d, 0x2028, 0x2029].map((c) => String.fromCharCode(c))) {
            const hidden = [
                'diff --git a/b.ts b/b.ts',
                '--- a/b.ts',
                '+++ b/b.ts',
                '@@ -1,0 +1,2 @@',
                `+// note${sep}diff --git a/none b/none`,
                '+secret()',
                '',
            ].join('\n')
            assert.equal(filterDiffText(hidden, new Set(['b.ts'])), hidden)
        }
    })

    it('returns an empty string when nothing matches', () => {
        assert.equal(filterDiffText(MODIFY, new Set(['other.ts'])), '')
    })
})
