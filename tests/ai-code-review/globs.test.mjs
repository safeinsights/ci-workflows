import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { globToRegExp, parseGlobs, protectedHits } from '../../ai-code-review/globs.mjs'

describe('globToRegExp', () => {
    const m = (glob, path) => globToRegExp(glob).test(path)
    it('lets ** span directories and * stay inside one segment', () => {
        assert.ok(m('.github/**', '.github/workflows/a.yml'))
        assert.ok(m('src/database/migrations/**', 'src/database/migrations/1_x.ts'))
        assert.ok(!m('src/*.ts', 'src/a/b.ts'))
        assert.ok(m('src/*.ts', 'src/b.ts'))
    })
    it('matches **/ at the root and at any depth', () => {
        assert.ok(m('**/CODEOWNERS', 'CODEOWNERS'))
        assert.ok(m('**/CODEOWNERS', 'docs/CODEOWNERS'))
        assert.ok(m('**/*.tf', 'infra/main.tf'))
        assert.ok(!m('**/*.tf', 'infra/main.tfvars'))
    })
    it('treats regex characters literally', () => {
        assert.ok(m('a+b.(c)', 'a+b.(c)'))
        assert.ok(!m('a.b', 'aXb'))
    })
})

describe('protectedHits', () => {
    it('returns the paths that a built-in or an extra glob matches', () => {
        const paths = ['src/a.ts', '.github/workflows/x.yml', 'src/lib/permissions.ts', 'apps/web/package.json', 'REVIEW.md']
        assert.deepEqual(protectedHits(paths, ['src/lib/permissions.ts']), [
            '.github/workflows/x.yml',
            'src/lib/permissions.ts',
            'apps/web/package.json',
            'REVIEW.md',
        ])
    })
    it('returns each path once', () => {
        assert.deepEqual(protectedHits(['.github/a', '.github/a'], []), ['.github/a'])
    })
    it('protects lockfiles at any depth, submodules, tool versions and Codex config', () => {
        const paths = [
            'apps/web/pnpm-lock.yaml',
            'package-lock.json',
            'x/yarn.lock',
            '.gitmodules',
            '.nvmrc',
            'a/.tool-versions',
            '.codex/config.toml',
            'AGENTS.override.md',
            'src/AGENTS.override.md',
        ]
        assert.deepEqual(protectedHits(paths, []), paths)
    })
    it('protects Python, Bun and Yarn manifests, pnpmfiles and Compose files', () => {
        const paths = [
            'pyproject.toml',
            'svc/uv.lock',
            'poetry.lock',
            'Pipfile',
            'Pipfile.lock',
            'bun.lock',
            'web/bun.lockb',
            '.yarnrc.yml',
            '.pnpmfile.cjs',
            'docker-compose.yml',
            'deploy/docker-compose.prod.yaml',
            'compose.yaml',
        ]
        assert.deepEqual(protectedHits(paths, []), paths)
    })
    it('matches a path that holds a newline', () => {
        assert.deepEqual(protectedHits(['.github/workflows/a\nb.yaml'], []), ['.github/workflows/a\nb.yaml'])
    })
})

describe('parseGlobs', () => {
    it('splits on any white space and drops empty parts', () => {
        assert.deepEqual(parseGlobs(' a/**\n b.ts  '), ['a/**', 'b.ts'])
        assert.deepEqual(parseGlobs(''), [])
        assert.deepEqual(parseGlobs(undefined), [])
    })
})
