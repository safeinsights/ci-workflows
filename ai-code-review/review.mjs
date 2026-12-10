#!/usr/bin/env node
// Entry point that ai-code-review.yaml runs. All logic is in orchestrate.mjs.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createCodex } from './codex.mjs'
import { createGitHub } from './github.mjs'
import { runReview } from './orchestrate.mjs'
import { safeRepoPath } from './paths.mjs'

const env = process.env
const here = fileURLToPath(new URL('.', import.meta.url))
const workspace = resolve(env.GITHUB_WORKSPACE)

function readRepoFile(path) {
    const safe = safeRepoPath(path)
    if (!safe) return null
    const full = resolve(workspace, safe)
    if (!full.startsWith(workspace + sep)) return null
    try {
        return readFileSync(full, 'utf8')
    } catch {
        return null
    }
}

const result = await runReview({
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    eventName: env.GITHUB_EVENT_NAME,
    repo: env.GITHUB_REPOSITORY,
    depth: env.DEPTH,
    github: createGitHub({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL }),
    codex: createCodex({ cwd: workspace, tmpRoot: env.RUNNER_TEMP }),
    readRepoFile,
    writeTemp: (name, text) => {
        const path = join(env.RUNNER_TEMP, name)
        writeFileSync(path, text)
        return path
    },
    templates: {
        finder: readFileSync(join(here, 'prompts/finder.md'), 'utf8'),
        verifier: readFileSync(join(here, 'prompts/verifier.md'), 'utf8'),
    },
    schemas: { finder: join(here, 'schemas/finder.json'), verifier: join(here, 'schemas/verifier.json') },
    log: (message) => console.log(message),
})

if (result.body) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.body}\n`)
for (const reason of result.reasons) console.log(result.pass ? reason : `::error::${reason}`)
if (!result.pass) process.exitCode = 1
