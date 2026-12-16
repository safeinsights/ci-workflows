import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRepoReader } from '../../ai-code-review/paths.mjs'

describe('createRepoReader', () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'))
    writeFileSync(join(outside, 'secret'), 'TOKEN=abc')
    const repo = mkdtempSync(join(tmpdir(), 'repo-'))
    mkdirSync(join(repo, 'src'))
    writeFileSync(join(repo, 'REVIEW.md'), 'rules')
    symlinkSync(join(outside, 'secret'), join(repo, 'src', 'REVIEW.md'))
    symlinkSync(outside, join(repo, 'linked-dir'))
    symlinkSync('../REVIEW.md', join(repo, 'src', 'inside.md'))
    const read = createRepoReader(repo)

    it('reads a file in the repo', () => assert.equal(read('REVIEW.md'), 'rules'))
    it('follows a symlink that stays in the repo', () => assert.equal(read('src/inside.md'), 'rules'))
    it('refuses a symlinked file that points outside the repo', () => assert.equal(read('src/REVIEW.md'), null))
    it('refuses a path through a symlinked directory outside the repo', () => assert.equal(read('linked-dir/secret'), null))
    it('gives the repo path behind a symlink', () => {
        assert.equal(read.realPath('src/inside.md'), 'REVIEW.md')
        assert.equal(read.realPath('src/REVIEW.md'), null)
    })
    it('resolves a missing path to where it would be, through symlinks', () => {
        symlinkSync('src', join(repo, 'src-link'))
        symlinkSync('src/gone.md', join(repo, 'dangling.md'))
        assert.equal(read.resolvePath('src/inside.md'), 'REVIEW.md')
        assert.equal(read.resolvePath('src-link/new.md'), 'src/new.md')
        assert.equal(read.resolvePath('dangling.md'), 'src/gone.md')
        assert.equal(read.resolvePath('missing/dir/x.md'), 'missing/dir/x.md')
        assert.equal(read.resolvePath('linked-dir/x'), null)
        assert.equal(read.resolvePath('src/REVIEW.md'), null)
    })
    it('returns null for a missing file, a directory and an unsafe path', () => {
        assert.equal(read('nope.md'), null)
        assert.equal(read('src'), null)
        assert.equal(read('../x'), null)
    })
})
