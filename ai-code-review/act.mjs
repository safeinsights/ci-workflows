#!/usr/bin/env node
// Entry point that ai-code-review-act.yaml runs. All logic is in act-orchestrate.mjs.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { runAct } from './act-orchestrate.mjs'
import { createGitHub } from './github.mjs'
import { parseGlobs } from './globs.mjs'

const env = process.env
const mode = env.MODE
if (mode !== 'observe' && mode !== 'enforce') throw new Error(`Unknown mode "${mode}". Use observe or enforce.`)
const maxChangedLines = Number(env.MAX_CHANGED_LINES)
if (!Number.isInteger(maxChangedLines) || maxChangedLines < 0) throw new Error(`Bad max-changed-lines "${env.MAX_CHANGED_LINES}".`)

const result = await runAct({
    mode,
    depth: env.DEPTH,
    repo: env.GITHUB_REPOSITORY,
    prNumber: Number(env.PR_NUMBER),
    decisionText: existsSync(env.DECISION_FILE) ? readFileSync(env.DECISION_FILE, 'utf8') : null,
    extraProtected: parseGlobs(env.PROTECTED_PATHS),
    maxChangedLines,
    appLogin: `${env.APP_SLUG}[bot]`,
    github: createGitHub({ token: env.GH_TOKEN, repo: env.GITHUB_REPOSITORY, apiUrl: env.GITHUB_API_URL }),
    log: (message) => console.log(message),
})

console.log(`Outcome: ${result.outcome}`)
if (result.report) appendFileSync(env.GITHUB_STEP_SUMMARY, `${result.report}\n`)
