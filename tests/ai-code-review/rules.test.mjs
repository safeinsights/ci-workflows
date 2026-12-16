import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_RULE_CHARS, changedRuleFiles, collectRules, parseImports, renderRules } from '../../ai-code-review/rules.mjs'
import { createRepoReader } from '../../ai-code-review/paths.mjs'

const repo = (files) => (path) => (Object.hasOwn(files, path) ? files[path] : null)

describe('parseImports', () => {
    it('reads @path lines and rejects unsafe paths', () => {
        const text = '# Rules\n@CONVENTIONS.md\n@docs/a.md  \nsee @inline.md\n@../outside.md\n@/etc/passwd\n@~/home.md\n'
        assert.deepEqual(parseImports(text), ['CONVENTIONS.md', 'docs/a.md'])
    })
})

describe('collectRules', () => {
    const files = {
        'CLAUDE.md': 'root claude\n@CONVENTIONS.md\n@AGENTS.md\n',
        'AGENTS.md': 'agents',
        'CONVENTIONS.md': 'conventions',
        'src/REVIEW.md': 'src rules',
        'src/server/REVIEW.md': 'server rules',
    }

    it('reads root files once, then imports', () => {
        const rules = collectRules([], repo(files))
        assert.deepEqual(rules.root.map((r) => r.path), ['CLAUDE.md', 'AGENTS.md', 'CONVENTIONS.md'])
        assert.deepEqual(rules.imports, ['CONVENTIONS.md', 'AGENTS.md'])
    })

    it('applies the nearest REVIEW.md to each changed file', () => {
        const rules = collectRules(['src/server/a.ts', 'src/b.ts', 'src/server/x/c.ts', 'top.ts'], repo(files))
        assert.deepEqual(rules.nested, [
            { path: 'src/server/REVIEW.md', text: 'server rules', appliesTo: ['src/server/a.ts', 'src/server/x/c.ts'] },
            { path: 'src/REVIEW.md', text: 'src rules', appliesTo: ['src/b.ts'] },
        ])
    })

    it('truncates a large rule file', () => {
        const rules = collectRules([], repo({ 'REVIEW.md': 'x'.repeat(MAX_RULE_CHARS + 10) }))
        assert.match(rules.root[0].text, /\[truncated at 40000 characters\]$/)
    })
})

describe('changedRuleFiles', () => {
    it('finds rule files at any depth and imported files', () => {
        const changed = ['a/b/REVIEW.md', 'CLAUDE.md', 'CONVENTIONS.md', 'src/x.ts', 'docs/AGENTS.md']
        assert.deepEqual(changedRuleFiles(changed, { imports: ['CONVENTIONS.md'] }), ['a/b/REVIEW.md', 'CLAUDE.md', 'CONVENTIONS.md', 'docs/AGENTS.md'])
    })

    describe('with symlinked rule files', () => {
        const repo = mkdtempSync(join(tmpdir(), 'rules-'))
        mkdirSync(join(repo, 'docs'))
        mkdirSync(join(repo, 'lib'))
        writeFileSync(join(repo, 'docs', 'policy.txt'), 'policy')
        symlinkSync('docs/hop.txt', join(repo, 'REVIEW.md'))
        symlinkSync('policy.txt', join(repo, 'docs', 'hop.txt'))
        writeFileSync(join(repo, 'lib', 'REVIEW.md'), 'lib rules')
        symlinkSync('lib', join(repo, 'src'))
        writeFileSync(join(repo, 'lib', 'a.ts'), '')
        const read = createRepoReader(repo)
        const rules = collectRules(['src/a.ts'], read)
        const changes = (files) => changedRuleFiles(files, rules, read.resolvePath)

        it('records the real path of each rule file', () => assert.deepEqual(rules.sources, ['docs/policy.txt', 'lib/REVIEW.md']))
        it('finds a change to the target of a rule symlink', () => assert.deepEqual(changes(['docs/policy.txt']), ['docs/policy.txt']))
        it('finds a change to a link on the way to a rule file', () => assert.deepEqual(changes(['docs/hop.txt']), ['docs/hop.txt']))
        it('finds a change to a symlinked folder that holds a rule file', () => assert.deepEqual(changes(['src']), ['src']))
        it('ignores other files', () => assert.deepEqual(changes(['lib/a.ts', 'docs/other.txt']), []))
    })

    // The head checkout no longer has the deleted files, so each rule link below is dangling.
    describe('when the PR deletes the target of a rule symlink', () => {
        const repo = mkdtempSync(join(tmpdir(), 'rules-'))
        mkdirSync(join(repo, 'docs'))
        mkdirSync(join(repo, 'a'))
        symlinkSync('docs/policy.txt', join(repo, 'REVIEW.md'))
        symlinkSync('gone/x.md', join(repo, 'CLAUDE.md'))
        symlinkSync('../docs/nested.md', join(repo, 'a', 'REVIEW.md'))
        writeFileSync(join(repo, 'a', 'b.ts'), '')
        const read = createRepoReader(repo)
        const rules = collectRules(['a/b.ts'], read)
        const changes = (files) => changedRuleFiles(files, rules, read.resolvePath)

        it('reads no rules from the dangling links', () => assert.deepEqual([rules.root, rules.nested], [[], []]))
        it('finds the deleted target', () => assert.deepEqual(changes(['docs/policy.txt']), ['docs/policy.txt']))
        it('finds the deleted target of a nested rule file', () => assert.deepEqual(changes(['docs/nested.md']), ['docs/nested.md']))
        it('finds a deleted folder that held the target', () => assert.deepEqual(changes(['gone']), ['gone']))
        it('ignores other deleted files', () => assert.deepEqual(changes(['docs/other.txt']), []))
    })
})

describe('renderRules', () => {
    it('says so when there are no rules', () => {
        assert.equal(renderRules({ root: [], nested: [] }), 'The repository has no review rule files.')
    })
    it('lists root and nested rules with their scope', () => {
        const text = renderRules({ root: [{ path: 'CLAUDE.md', text: 'a' }], nested: [{ path: 'x/REVIEW.md', text: 'b', appliesTo: ['x/1.ts'] }] })
        assert.equal(text, '### CLAUDE.md\n\na\n\n### x/REVIEW.md (applies to: x/1.ts)\n\nb')
    })
})
