import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_RULE_CHARS, changedRuleFiles, collectRules, parseImports, renderRules } from '../../ai-code-review/rules.mjs'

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
        assert.deepEqual(changedRuleFiles(changed, ['CONVENTIONS.md']), ['a/b/REVIEW.md', 'CLAUDE.md', 'CONVENTIONS.md', 'docs/AGENTS.md'])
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
