import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { codexArgs, codexEnv, createCodex } from '../../ai-code-review/codex.mjs'

describe('codexEnv', () => {
    it('removes tokens and keeps AWS credentials', () => {
        const env = codexEnv({
            GH_TOKEN: 'x',
            GITHUB_TOKEN: 'x',
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x',
            ACTIONS_ID_TOKEN_REQUEST_URL: 'x',
            AWS_ACCESS_KEY_ID: 'a',
            PATH: '/bin',
        })
        assert.deepEqual(env, { AWS_ACCESS_KEY_ID: 'a', PATH: '/bin' })
    })
})

describe('codexArgs', () => {
    it('runs codex read-only without new privileges and without project instruction files', () => {
        assert.deepEqual(codexArgs({ model: 'm', cwd: '/w', schemaPath: '/s.json', outputPath: '/o.json' }), [
            '--no-new-privs', '--', 'codex', 'exec', '--ephemeral', '--sandbox', 'read-only', '--model', 'm',
            '-c', 'project_doc_max_bytes=0',
            '--cd', '/w', '--output-schema', '/s.json', '--output-last-message', '/o.json', '-',
        ])
    })
})

function fakeSpawn({ code, output }) {
    const seen = {}
    const spawnImpl = (cmd, args, opts) => {
        seen.cmd = cmd
        seen.env = opts.env
        const child = new EventEmitter()
        child.stdin = new PassThrough()
        child.stdin.on('data', (d) => (seen.prompt = (seen.prompt ?? '') + d))
        child.stdin.on('finish', () => {
            if (output !== undefined) writeFileSync(args[args.indexOf('--output-last-message') + 1], output)
            setImmediate(() => child.emit('close', code))
        })
        return child
    }
    return { seen, spawnImpl }
}

describe('createCodex', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'codex-test-'))

    it('sends the prompt on stdin and parses the output', async () => {
        const { seen, spawnImpl } = fakeSpawn({ code: 0, output: '{"findings":[]}' })
        const run = createCodex({ cwd: '/w', tmpRoot, env: { GH_TOKEN: 'x', PATH: '/bin' }, spawnImpl })
        assert.deepEqual(await run({ prompt: 'hello', schemaPath: '/s.json', model: 'm' }), { findings: [] })
        assert.equal(seen.cmd, 'setpriv')
        assert.equal(seen.prompt, 'hello')
        assert.equal(seen.env.GH_TOKEN, undefined)
    })

    it('rejects on a non-zero exit', async () => {
        const { spawnImpl } = fakeSpawn({ code: 2 })
        const run = createCodex({ cwd: '/w', tmpRoot, env: {}, spawnImpl })
        await assert.rejects(run({ prompt: 'p', schemaPath: '/s', model: 'm' }), /codex exited with code 2/)
    })

    it('rejects on output that is not JSON', async () => {
        const { spawnImpl } = fakeSpawn({ code: 0, output: 'not json' })
        const run = createCodex({ cwd: '/w', tmpRoot, env: {}, spawnImpl })
        await assert.rejects(run({ prompt: 'p', schemaPath: '/s', model: 'm' }), SyntaxError)
    })
})
