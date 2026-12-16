#!/usr/bin/env node
// Entry point that ai-code-review.yaml runs. All logic is in orchestrate.mjs.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createCodex } from './codex.mjs'
import { createGitHub } from './github.mjs'
import { runReview } from './orchestrate.mjs'
import { createRepoReader } from './paths.mjs'

const env = process.env
const here = fileURLToPath(new URL('.', import.meta.url))
const workspace = resolve(env.GITHUB_WORKSPACE)
const readRepoFile = createRepoReader(workspace)

const mode = env.MODE
if (mode !== 'observe' && mode !== 'enforce') throw new Error(`Unknown mode "${mode}".`)
console.log(`MODE=${mode}`)

const result = await runReview({
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    eventName: env.GITHUB_EVENT_NAME,
    repo: env.GITHUB_REPOSITORY,
    depth: env.DEPTH,
    mode,
    judge: env.JUDGE === 'true',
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
        judge: readFileSync(join(here, 'prompts/judge.md'), 'utf8'),
    },
    schemas: {
        finder: join(here, 'schemas/finder.json'),
        verifier: join(here, 'schemas/verifier.json'),
        judge: join(here, 'schemas/judge.json'),
    },
    log: (message) => console.log(message),
})

if (result.body) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.body}\n`)
for (const reason of result.reasons) console.log(result.pass ? reason : `::error::${reason}`)
if (!result.pass) process.exitCode = 1
