// Runs one `codex exec` in its read-only sandbox. setpriv --no-new-privs makes setuid binaries such
// as sudo inert for Codex and every command it runs.
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

export const SECRET_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']

export function codexEnv(env) {
    const copy = { ...env }
    for (const key of SECRET_ENV) delete copy[key]
    return copy
}

// project_doc_max_bytes=0: Codex would read AGENTS.md and AGENTS.override.md from the PR checkout as
// instructions. The prompt carries the rules from rules.mjs instead.
export function codexArgs({ model, cwd, schemaPath, outputPath }) {
    return [
        '--no-new-privs', '--', 'codex', 'exec', '--ephemeral', '--sandbox', 'read-only', '--model', model,
        '-c', 'project_doc_max_bytes=0',
        '--cd', cwd, '--output-schema', schemaPath, '--output-last-message', outputPath, '-',
    ]
}

export function createCodex({ cwd, tmpRoot, env = process.env, spawnImpl = spawn }) {
    return async function run({ prompt, schemaPath, model }) {
        const dir = await mkdtemp(join(tmpRoot, 'codex-'))
        const outputPath = join(dir, 'last-message.json')
        try {
            await new Promise((resolve, reject) => {
                const child = spawnImpl('setpriv', codexArgs({ model, cwd, schemaPath, outputPath }), {
                    cwd,
                    env: codexEnv(env),
                    stdio: ['pipe', 'inherit', 'inherit'],
                })
                child.on('error', reject)
                child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`codex exited with code ${code}`))))
                child.stdin.end(prompt)
            })
            return JSON.parse(await readFile(outputPath, 'utf8'))
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    }
}
