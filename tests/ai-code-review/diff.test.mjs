import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { addedLines, diffFiles, filterDiffText, parseDiff } from '../../ai-code-review/diff.mjs'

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
