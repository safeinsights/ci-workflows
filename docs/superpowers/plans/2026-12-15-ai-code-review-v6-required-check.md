# AI code review v6 revision 2: required check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the GitHub App, the signed decision file and the act workflow with one workflow that an org ruleset requires, and that passes low-risk PRs without a person.

**Architecture:** `ai-code-review.yaml` gets its own `on: pull_request` trigger. When an org ruleset requires it, `github.workflow_ref` names the `ci-workflows` file and the job runs in `enforce` mode: it checks for a person's approval first, fails forks, bots and drafts, reviews the full diff without trusting the marker, judges the risk, and applies the gate rules. Through `workflow_call` it runs in `observe` mode, as in v5, and reports what `enforce` would do.

**Tech Stack:** GitHub Actions, Node 24 ESM, `node:test`, `gh` and `jq` in one shell step.

**Spec:** `docs/superpowers/specs/2026-12-14-ai-code-review-v6-design.md` (revision 2, 2026-12-15). This plan continues on branch `ai-code-review-v6` after the 11 tasks of `2026-12-14-ai-code-review-v6.md`.

## Global Constraints

- Code style: 4-space indent, no semicolons, single quotes. Comments say why, in one or two lines.
- Actions are pinned by full SHA with the tag in a comment.
- The job in `ai-code-review.yaml` must never skip as a whole: no job-level `if:`. GitHub counts a skipped required job as a pass.
- In `enforce`, the result must not depend on the marker or on any review that a workflow posted.
- Settings and the risk guide are read from the PR's base commit, never from the PR checkout.
- Membership uses `GET /orgs/safeinsights/public_members/{login}`: 204 yes, 404 no, other statuses count as no.
- Tests: `sh -c 'node --test tests/ai-code-review/*.test.mjs'` from the repo root.
- No Docker. `actionlint` runs in CI.

## Review Focus

- A path in the workflow that skips the whole job in enforce mode: GitHub would count it as a pass.
- A marker posted by another workflow (false head, no open findings, every fingerprint) on an enforce run: the result must not change; only inline comments may be hidden.
- `.github/ai-review.json` that exists but fails to read or parse: the check fails, it does not fall back to defaults.
- A fork or Dependabot PR that a person with write access approved, then re-run: passes without an OIDC token. An approval from a person without write access does not count.
- An approval on an older commit, then a push: the enforce run reviews and gates the new head.

---

### Task 1: Remove the App path

**Files:**
- Delete: `.github/workflows/ai-code-review-act.yaml`, `ai-code-review/act.mjs`, `ai-code-review/act-orchestrate.mjs`, `ai-code-review/decision.mjs`, `tests/ai-code-review/act-orchestrate.test.mjs`, `tests/ai-code-review/decision.test.mjs`
- Modify: `ai-code-review/github.mjs`, `tests/ai-code-review/github.test.mjs`, `ai-code-review/orchestrate.mjs`, `tests/ai-code-review/orchestrate.test.mjs`, `ai-code-review/review.mjs`, `.github/workflows/ai-code-review.yaml`, `.github/workflows/ai-code-review-self-test.yaml`

**Interfaces:**
- Produces: `github.isPublicMember(org, login) -> Promise<boolean>`; `github.pullFiles(n)`, `github.pullCommits(n)` unchanged. `runReview` returns `{ pass, reasons, body }` (no `decision`).

- [ ] **Step 1: Change the GitHub tests**

In `tests/ai-code-review/github.test.mjs`, delete the tests `reads the PR, its files and its commits page by page`, `checks org membership: 204 yes, 404 and 302 no, other statuses throw`, `edits the marked comment of the given login, or creates one`, `turns on auto-merge with the expected head, and reports a GraphQL error`, `merges at once with the expected head` and `reads the repo and the rules of a branch`. Add in their place:

```js
    it('reads the files and the commits of a PR page by page', async () => {
        const files = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}` }))
        const { calls, fetchImpl } = fakeFetch([{ body: files }, { body: [{ filename: 'last' }] }, { body: [{ sha: 'c1' }] }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal((await gh.pullFiles(7)).length, 101)
        assert.deepEqual(await gh.pullCommits(7), [{ sha: 'c1' }])
        assert.equal(calls[0].url, 'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=1')
        assert.equal(calls[2].url, 'https://api.github.com/repos/o/r/pulls/7/commits?per_page=100&page=1')
    })

    it('checks public org membership: 204 yes, 404 no, other statuses throw', async () => {
        const { calls, fetchImpl } = fakeFetch([{ status: 204, body: null }, { status: 404, body: '' }, { status: 500, body: 'x' }])
        const gh = createGitHub({ token: 't', repo: 'o/r', fetchImpl })
        assert.equal(await gh.isPublicMember('safeinsights', 'ann'), true)
        assert.equal(await gh.isPublicMember('safeinsights', 'bob'), false)
        await assert.rejects(gh.isPublicMember('safeinsights', 'cy'), (err) => err.status === 500)
        assert.equal(calls[0].url, 'https://api.github.com/orgs/safeinsights/public_members/ann')
    })
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test tests/ai-code-review/github.test.mjs`
Expected: FAIL in `checks public org membership` (`gh.isPublicMember is not a function`).

- [ ] **Step 3: Change `github.mjs`**

In `ai-code-review/github.mjs`, delete `pull`, `repoInfo`, `branchRules`, `isOrgMember`, `upsertComment`, `enableAutoMerge` and `mergeNow`. Delete the `redirect` option from `request` (go back to `fetchImpl(\`${apiUrl}${path}\`, { method, headers, body: ... })`). Add after `pullCommits`:

```js
        async isPublicMember(org, login) {
            const res = await request(`/orgs/${org}/public_members/${encodeURIComponent(login)}`)
            if (res.status === 204) return true
            if (res.status === 404) return false
            return fail(res, `Checking whether ${login} is a public member of ${org}`)
        },
```

- [ ] **Step 4: Remove the decision file from the review**

In `ai-code-review/orchestrate.mjs`: delete `import { buildDecision } from './decision.mjs'`, delete the `const decision = ...` statement at the end of `runReview`, and make the last line:

```js
    return { ...decide({ approved: approvedNow, open: importantCount(open), ruleChanges, reviewed: true }), body: review.body }
```

In `ai-code-review/review.mjs`: import only `appendFileSync, readFileSync, writeFileSync` from `node:fs` and only `join, resolve` from `node:path`, and delete the comment and the `if (result.pass && result.decision && env.DECISION_PATH) { ... }` block.

In `tests/ai-code-review/orchestrate.test.mjs`, in `describe('runReview with the judge')`:
- `runs no judge and returns no decision when judging is off`: rename to `runs no judge when judging is off`, and delete `assert.equal(result.decision, null)` (and the unused `const result =`).
- `judges the full diff with the default guide and returns a decision`: rename to `judges the full diff with the default guide`, delete the three `result.decision` asserts, and keep the body assert.
- `uses the repo guide when the base commit has one`: delete `assert.equal(result.decision.judge.guide, 'repo')` and the unused `const result =`.
- `skips the judge when a blocking finding is open`: replace the two `result.decision` asserts with `assert.match(s.posted[0].body, /Risk: not judged\./)`, and delete the unused `const result =`.
- Delete the test `returns no decision on a review event`.

- [ ] **Step 5: Remove the signing from the workflows**

Delete `.github/workflows/ai-code-review-act.yaml`, `ai-code-review/act.mjs`, `ai-code-review/act-orchestrate.mjs`, `ai-code-review/decision.mjs`, `tests/ai-code-review/act-orchestrate.test.mjs` and `tests/ai-code-review/decision.test.mjs` with `git rm`.

In `.github/workflows/ai-code-review.yaml`: delete `attestations: write` from the job permissions, the `DECISION_PATH` env line, and the steps `Sign the decision` and `Upload the decision`. Change the `judge` input description to `Run the three-judge risk vote and report what enforce mode would do.` and the header to:

```yaml
# with inline comments. The repo under review supplies the rules (CLAUDE.md, AGENTS.md, REVIEW.md). With
# judge on, three judges also rate the risk. See docs/superpowers/specs/2026-12-10-ai-code-review-v5-design.md
# and 2026-12-14-ai-code-review-v6-design.md.
#
# The calling job must grant `contents: read`, `pull-requests: write` (the review) and `id-token: write`
# (the OIDC token: AWS credentials, and this workflow's own commit). No secrets.
```

In `.github/workflows/ai-code-review-self-test.yaml`, delete `attestations: write`.

- [ ] **Step 6: Run all tests**

Run: `sh -c 'node --test tests/ai-code-review/*.test.mjs'`
Expected: PASS, 0 fail. `grep -rn "decision\|attest\|isOrgMember" ai-code-review .github/workflows` prints nothing.

- [ ] **Step 7: Commit**

```bash
git add -A ai-code-review tests/ai-code-review .github/workflows
git commit -m "ai-code-review: remove the App, the decision file and the act workflow"
```

### Task 2: Settings from the base commit

**Files:**
- Create: `ai-code-review/settings.mjs`, `tests/ai-code-review/settings.test.mjs`

**Interfaces:**
- Produces: `SETTINGS_PATH = '.github/ai-review.json'`; `parseSettings(text: string|null, fallbackDepth?: string) -> { depth, protectedPaths: string[], maxChangedLines: number }` (throws `Error` on a bad file); `loadSettings(github, ref, fallbackDepth) -> Promise<same>` (throws when the read fails with a status other than 404).

- [ ] **Step 1: Write the failing test**

```js
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { loadSettings, parseSettings, SETTINGS_PATH } from '../../ai-code-review/settings.mjs'

describe('parseSettings', () => {
    it('gives the defaults when the file does not exist', () => {
        assert.deepEqual(parseSettings(null), { depth: 'standard', protectedPaths: [], maxChangedLines: 400 })
        assert.equal(parseSettings(null, 'quick').depth, 'quick')
    })
    it('reads every setting', () => {
        const text = JSON.stringify({ depth: 'deep', protectedPaths: ['src/x/**'], maxChangedLines: 50 })
        assert.deepEqual(parseSettings(text, 'quick'), { depth: 'deep', protectedPaths: ['src/x/**'], maxChangedLines: 50 })
    })
    it('refuses a file that is not a valid settings object', () => {
        for (const text of ['not json', '[]', '{"depth":"huge"}', '{"protectedPaths":"src"}', '{"maxChangedLines":-1}', '{"mode":"x"}']) {
            assert.throws(() => parseSettings(text), /ai-review\.json/, text)
        }
    })
})

describe('loadSettings', () => {
    it('reads the file at the given ref', async () => {
        const seen = []
        const github = { fileAt: async (path, ref) => (seen.push([path, ref]), '{"maxChangedLines":10}') }
        assert.equal((await loadSettings(github, 'b1', 'standard')).maxChangedLines, 10)
        assert.deepEqual(seen, [[SETTINGS_PATH, 'b1']])
    })
    it('fails when the read fails, and does not fall back to the defaults', async () => {
        const github = { fileAt: async () => Promise.reject(new Error('HTTP 500')) }
        await assert.rejects(loadSettings(github, 'b1', 'standard'), /Could not read \.github\/ai-review\.json.*HTTP 500/)
    })
})
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test tests/ai-code-review/settings.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Write `ai-code-review/settings.mjs`**

```js
// Read from the base commit, so a PR cannot change the settings that judge it.
export const SETTINGS_PATH = '.github/ai-review.json'
const KEYS = ['depth', 'protectedPaths', 'maxChangedLines']
const DEPTH_NAMES = ['quick', 'standard', 'deep']

export function parseSettings(text, fallbackDepth) {
    const defaults = { depth: fallbackDepth || 'standard', protectedPaths: [], maxChangedLines: 400 }
    if (text === null) return defaults
    let raw
    try {
        raw = JSON.parse(text)
    } catch {
        throw new Error(`${SETTINGS_PATH} is not valid JSON.`)
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${SETTINGS_PATH} must hold a JSON object.`)
    const unknown = Object.keys(raw).filter((k) => !KEYS.includes(k))
    if (unknown.length) throw new Error(`${SETTINGS_PATH} has unknown keys: ${unknown.join(', ')}.`)
    const depth = raw.depth ?? defaults.depth
    if (!DEPTH_NAMES.includes(depth)) throw new Error(`${SETTINGS_PATH}: depth must be quick, standard or deep.`)
    const protectedPaths = raw.protectedPaths ?? []
    if (!Array.isArray(protectedPaths) || !protectedPaths.every((p) => typeof p === 'string' && p.trim())) {
        throw new Error(`${SETTINGS_PATH}: protectedPaths must be a list of globs.`)
    }
    const maxChangedLines = raw.maxChangedLines ?? defaults.maxChangedLines
    if (!Number.isInteger(maxChangedLines) || maxChangedLines < 0) {
        throw new Error(`${SETTINGS_PATH}: maxChangedLines must be a whole number, 0 or more.`)
    }
    return { depth, protectedPaths, maxChangedLines }
}

// A failed read must not fall back to the defaults: the repo's own settings can be stricter.
export async function loadSettings(github, ref, fallbackDepth) {
    let text
    try {
        text = await github.fileAt(SETTINGS_PATH, ref)
    } catch (err) {
        throw new Error(`Could not read ${SETTINGS_PATH} at the base commit (${err.message}).`)
    }
    return parseSettings(text, fallbackDepth)
}
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test tests/ai-code-review/settings.test.mjs`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add ai-code-review/settings.mjs tests/ai-code-review/settings.test.mjs
git commit -m "ai-code-review: read the repo settings from the base commit"
```

### Task 3: The gate rules

**Files:**
- Delete: `ai-code-review/approve.mjs`, `tests/ai-code-review/approve.test.mjs`
- Create: `ai-code-review/autopass.mjs`, `tests/ai-code-review/autopass.test.mjs`
- Modify: `ai-code-review/membership.mjs`, `tests/ai-code-review/membership.test.mjs`

**Interfaces:**
- Consumes: `protectedHits(paths, extra)` from `globs.mjs`.
- Produces: `autoPass({ pull, membership, files, protectedPaths, maxChangedLines, openImportant, openPreExisting, ruleChanges, impact }) -> { ok: true } | { ok: false, rule: 1..8, reason }`; `verdictLine(result, mode) -> string`; `changedPaths(files)`. `membershipProblem` messages say "public member"; the author message still starts with `The author`.

- [ ] **Step 1: Write the failing tests**

`tests/ai-code-review/autopass.test.mjs`:

```js
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { autoPass, changedPaths, verdictLine } from '../../ai-code-review/autopass.mjs'

const pull = { changed_files: 1, base: { ref: 'main', repo: { default_branch: 'main' } } }
const facts = {
    pull,
    membership: null,
    files: [{ filename: 'src/a.ts', additions: 3, deletions: 1 }],
    protectedPaths: ['src/lib/permissions.ts'],
    maxChangedLines: 400,
    openImportant: 0,
    openPreExisting: 0,
    ruleChanges: [],
    impact: 'low',
}
const ruleOf = (overrides) => autoPass({ ...facts, ...overrides }).rule

describe('autoPass', () => {
    it('passes when every rule passes', () => assert.deepEqual(autoPass(facts), { ok: true }))
    it('rule 1: refuses a PR that does not target the default branch', () => {
        assert.equal(ruleOf({ pull: { ...pull, base: { ref: 'dev', repo: { default_branch: 'main' } } } }), 1)
    })
    it('rules 2 and 3: pass the membership problem on', () => {
        assert.equal(ruleOf({ membership: 'The author eve is not a public member of safeinsights.' }), 2)
        assert.equal(ruleOf({ membership: 'Commit c9 is by eve, who is not a public member of safeinsights.' }), 3)
    })
    it('rule 4: refuses a file list that the API cut off', () => {
        assert.equal(ruleOf({ pull: { ...pull, changed_files: 3001 } }), 4)
    })
    it('rule 5: refuses protected paths, renames away from them, and rule-file changes', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/lib/permissions.ts', additions: 1, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ files: [{ filename: 'src/x.ts', previous_filename: '.github/CODEOWNERS', additions: 0, deletions: 0 }] }), 5)
        assert.equal(ruleOf({ ruleChanges: ['CONVENTIONS.md'] }), 5)
    })
    it('rule 6: refuses a PR over the size limit', () => {
        assert.equal(ruleOf({ files: [{ filename: 'src/a.ts', additions: 300, deletions: 101 }] }), 6)
    })
    it('rule 7: refuses open Important or Pre-existing findings', () => {
        assert.equal(ruleOf({ openImportant: 1 }), 7)
        assert.equal(ruleOf({ openPreExisting: 1 }), 7)
    })
    it('rule 8: refuses any impact but low', () => {
        for (const impact of ['medium', 'high', 'unknown']) assert.equal(ruleOf({ impact }), 8)
    })
})

describe('verdictLine', () => {
    it('says what the check does in each mode', () => {
        assert.equal(verdictLine({ ok: true }, 'enforce'), 'Passes without a person.')
        assert.equal(verdictLine({ ok: true }, 'observe'), 'Would pass without a person.')
        assert.equal(verdictLine({ ok: false, rule: 8, reason: 'The judged impact is high.' }, 'observe'), 'Needs a person: rule 8. The judged impact is high.')
    })
})

describe('changedPaths', () => {
    it('includes the old path of a renamed file', () => {
        assert.deepEqual(changedPaths([{ filename: 'b', previous_filename: 'a' }, { filename: 'c' }]), ['b', 'a', 'c'])
    })
})
```

In `tests/ai-code-review/membership.test.mjs`, change the regexes `/eve is not a member/` to `/eve is not a public member/` and `/flaky is not a member/` to `/flaky is not a public member/`.

- [ ] **Step 2: Run them to see them fail**

Run: `node --test tests/ai-code-review/autopass.test.mjs tests/ai-code-review/membership.test.mjs`
Expected: FAIL: `ERR_MODULE_NOT_FOUND` for `autopass.mjs`, and 2 membership tests fail on the message.

- [ ] **Step 3: Write `ai-code-review/autopass.mjs` and change the membership messages**

```js
// The rules for a pass without a person, in the spec's order. Pure: the caller gathers the facts.
import { protectedHits } from './globs.mjs'

export function changedPaths(files) {
    return files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]))
}

const fail = (rule, reason) => ({ ok: false, rule, reason })

export function autoPass(facts) {
    const { pull, membership, files, protectedPaths, maxChangedLines, openImportant, openPreExisting, ruleChanges, impact } = facts
    if (pull.base.ref !== pull.base.repo.default_branch) return fail(1, 'The PR does not target the default branch.')
    if (membership?.startsWith('The author')) return fail(2, membership)
    if (membership) return fail(3, membership)
    // The files API stops at 3000 entries; a protected path past the cut must not go unseen.
    if (files.length !== pull.changed_files) {
        return fail(4, `GitHub listed ${files.length} of the ${pull.changed_files} changed files, so protected paths cannot be checked.`)
    }
    const hits = protectedHits(changedPaths(files), protectedPaths)
    if (hits.length) return fail(5, `The PR changes protected paths: ${hits.join(', ')}.`)
    if (ruleChanges.length) return fail(5, `The PR changes review rule files: ${ruleChanges.join(', ')}.`)
    const lines = files.reduce((n, f) => n + (f.additions ?? 0) + (f.deletions ?? 0), 0)
    if (lines > maxChangedLines) return fail(6, `The PR changes ${lines} lines; the limit is ${maxChangedLines}.`)
    if (openImportant || openPreExisting) {
        return fail(7, `${openImportant} Important and ${openPreExisting} Pre-existing finding(s) are open.`)
    }
    if (impact !== 'low') return fail(8, `The judged impact is ${impact}.`)
    return { ok: true }
}

export function verdictLine(result, mode) {
    if (result.ok) return mode === 'enforce' ? 'Passes without a person.' : 'Would pass without a person.'
    return `Needs a person: rule ${result.rule}. ${result.reason}`
}
```

In `ai-code-review/membership.mjs`, change the three messages:

```js
    if (!(await member(author))) return `The author ${author} is not a public member of ${ORG}.`
```
```js
        if (!(await member(authorLogin))) return `Commit ${c.sha} is by ${authorLogin}, who is not a public member of ${ORG}.`
```
```js
            return `Commit ${c.sha} was committed by ${committerLogin}, who is not a public member of ${ORG}.`
```

Then `git rm ai-code-review/approve.mjs tests/ai-code-review/approve.test.mjs`.

- [ ] **Step 4: Run all tests**

Run: `sh -c 'node --test tests/ai-code-review/*.test.mjs'`
Expected: PASS, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add -A ai-code-review tests/ai-code-review
git commit -m "ai-code-review: add the rules for a pass without a person"
```

### Task 4: Enforce mode in the review

**Files:**
- Modify: `ai-code-review/orchestrate.mjs`, `ai-code-review/payload.mjs`, `ai-code-review/review.mjs`, `tests/ai-code-review/orchestrate.test.mjs`

**Interfaces:**
- Consumes: `loadSettings` (Task 2), `autoPass`, `verdictLine` (Task 3), `membershipProblem`, `ORG` (`membership.mjs`), `github.pullFiles`, `github.pullCommits`, `github.isPublicMember` (Task 1).
- Produces: `ctx.mode: 'observe' | 'enforce'`; `runReview` returns `{ pass, reasons, body }`; `openEntry(finding)` exported from `payload.mjs`.

- [ ] **Step 1: Change the test setup and write the failing tests**

In `tests/ai-code-review/orchestrate.test.mjs`:

Add `settingsText = null`, `prFiles` and `members = ['ann']` to the `setup` options:

```js
    guideText = null,
    settingsText = null,
    prFiles = [{ filename: 'src/a.ts', additions: 1, deletions: 0 }],
    members = ['ann'],
} = {}) {
```

Replace the `fileAt` fake and add three fakes to `github`:

```js
        fileAt: async (path) => {
            const text = path === '.github/ai-review.json' ? settingsText : guideText
            if (text instanceof Error) throw text
            return text
        },
        pullFiles: async () => prFiles,
        pullCommits: async () => [{ sha: 'c1', author: { login: 'ann' }, committer: { login: 'ann' } }],
        isPublicMember: async (_org, login) => members.includes(login),
```

Change `ctx` to take a mode and give the event the fields the gate reads:

```js
    const ctx = (eventName, action, { judging = false, mode = 'observe' } = {}) => ({
        event: {
            action,
            pull_request: {
                number: 7,
                title: 'T',
                body: 'D',
                user: { login: 'ann' },
                changed_files: 1,
                base: { sha: BASE, ref: 'main', repo: { default_branch: 'main' } },
                head: { sha: HEAD },
            },
        },
        eventName,
        repo: 'o/r',
        depth: 'standard',
        mode,
```

Add at the end of the file:

```js
describe('runReview in enforce mode', () => {
    const fullOnlyA = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }
    const clean = { diffs: fullOnlyA, finder: () => ({ findings: [] }) }
    const enforce = { mode: 'enforce' }

    it('passes a clean low-risk PR without a person', async () => {
        const s = setup(clean)
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(countOf(s.prompts, 'judge.json'), 3)
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /Passes without a person\./)
    })

    it('fails a low-risk PR that changes a protected path, and says a person must approve', async () => {
        const s = setup({ ...clean, settingsText: '{"protectedPaths":["src/a.ts"]}' })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /Needs a person: rule 5\. The PR changes protected paths: src\/a\.ts\..*re-run this check/)
    })

    it('fails when the author is not a public member', async () => {
        const s = setup({ ...clean, members: [] })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.match(result.reasons[0], /rule 2\. The author ann is not a public member/)
    })

    it('does not trust a marker: reviews the full diff and gates on this round only', async () => {
        const prior = bot({ head: HEAD, round: 1, open: [], fingerprints: [fingerprint(bug)] })
        const s = setup({ reviews: [prior], diffs: fullOnlyA })
        const result = await runReview(s.ctx('pull_request', 'synchronize', enforce))
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.equal(result.pass, false)
        // The repeat is not posted inline again, but it is still open.
        assert.equal(s.posted[0].comments.length, 0)
        assert.match(s.posted[0].body, /Still open from earlier rounds:/)
        assert.equal(readMarker(s.posted[0].body).open.length, 1)
    })

    it('passes an approved head without Codex', async () => {
        const s = setup({ ...clean, reviews: [approval] })
        const result = await runReview(s.ctx('pull_request', 'synchronize', enforce))
        assert.equal(result.pass, true)
        assert.equal(s.prompts.length, 0)
    })

    it('fails when the settings file cannot be parsed', async () => {
        const s = setup({ ...clean, settingsText: 'not json' })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened', enforce)), /ai-review\.json is not valid JSON/)
    })
})

describe('runReview in observe mode with the judge', () => {
    it('reports what enforce mode would do and keeps the v5 result', async () => {
        const s = setup({ diffs: { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, finder: () => ({ findings: [] }), members: [] })
        const result = await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /Needs a person: rule 2\./)
    })
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test tests/ai-code-review/orchestrate.test.mjs`
Expected: FAIL in the new enforce and observe tests (no verdict line; the marker test passes with `result.pass` true). The earlier tests still pass.

- [ ] **Step 3: Export `openEntry` from `payload.mjs`**

In `ai-code-review/payload.mjs`, add before `buildReview`:

```js
// Kept for the recheck in later rounds; the evidence is cut so the review body stays small.
export function openEntry(f) {
    return { fingerprint: fingerprint(f), file: f.file, line: f.line, summary: f.summary, evidence: f.evidence.slice(0, 500), severity: f.severity }
}
```

and make the start of `open` in `buildReview`:

```js
    const open = [...findings.filter((f) => BLOCKING.has(f.severity)).map(openEntry), ...stillOpen]
```

- [ ] **Step 4: Change `orchestrate.mjs`**

Change the imports:

```js
import { autoPass, verdictLine } from './autopass.mjs'
import { filterDiffText, parseDiff } from './diff.mjs'
import { absorbOpen, capNits, dropRepeats, mergeDuplicates, sortBySeverity, tallyVotes, validFinding } from './findings.mjs'
import { decide, hasHumanApproval, importantCount, latestMarker } from './gate.mjs'
import { loadGuide } from './guide.mjs'
import { riskLine, runJudges, skippedJudgement } from './judge.mjs'
import { membershipProblem, ORG } from './membership.mjs'
import { buildReview, openEntry, withoutInline } from './payload.mjs'
import { fill, finderFocus } from './prompt.mjs'
import { withRetry } from './retry.mjs'
import { changedRuleFiles, collectRules, renderRules } from './rules.mjs'
import { loadSettings } from './settings.mjs'
```

Add after `judgeRound`:

```js
async function gateRound(ctx, pr, settings, { open, ruleChanges, judgement }) {
    const [files, commits] = await Promise.all([ctx.github.pullFiles(pr.number), ctx.github.pullCommits(pr.number)])
    const membership = await membershipProblem({
        author: pr.user.login,
        commits,
        isMember: (login) => ctx.github.isPublicMember(ORG, login),
    })
    const openImportant = importantCount(open)
    return autoPass({
        pull: pr,
        membership,
        files,
        protectedPaths: settings.protectedPaths,
        maxChangedLines: settings.maxChangedLines,
        openImportant,
        openPreExisting: open.length - openImportant,
        ruleChanges,
        impact: judgement.impact,
    })
}

function enforceResult(approved, gate, body) {
    if (approved) return { pass: true, reasons: ['A person approved the head commit.'], body }
    if (gate.ok) return { pass: true, reasons: ['Passes without a person: low risk, no blocking findings.'], body }
    const reason = `Needs a person: rule ${gate.rule}. ${gate.reason} A person must approve the head commit, then re-run this check.`
    return { pass: false, reasons: [reason], body }
}
```

Replace `runReview` with:

```js
export async function runReview(ctx) {
    const pr = ctx.event.pull_request
    const head = pr.head.sha
    const enforce = ctx.mode === 'enforce'
    const reviews = await ctx.github.listReviews(pr.number)
    const permissionOf = (login) => ctx.github.permission(login)
    const approved = await hasHumanApproval(reviews, head, permissionOf)
    if (approved && (enforce || ctx.eventName === 'pull_request_review')) {
        return decide({ approved, open: 0, ruleChanges: [], reviewed: true })
    }
    let fullText
    try {
        fullText = await ctx.github.diff(pr.base.sha, head)
    } catch (err) {
        throw new Error(`Could not get the PR diff (${err.message}). A person must approve the head commit to pass this check.`)
    }
    const full = parseDiff(fullText)
    const changedFiles = [...full.keys()]
    const rules = collectRules(changedFiles, ctx.readRepoFile)
    const ruleChanges = changedRuleFiles(changedFiles, rules.imports)
    const prior = latestMarker(reviews)

    if (ctx.eventName === 'pull_request_review') {
        const current = prior?.head === head ? prior : null
        return decide({ approved, open: importantCount(current?.open ?? []), ruleChanges, reviewed: Boolean(current) })
    }

    const settings = await loadSettings(ctx.github, pr.base.sha, ctx.depth)
    const config = DEPTHS[settings.depth]
    // reopened and ready_for_review continue the rounds of the earlier marker.
    const continued = ctx.event.action === 'opened' ? null : prior
    // Any workflow can post a marker, so enforce mode reviews from scratch and uses the marker only to
    // avoid posting the same comment twice.
    const previous = enforce ? null : continued
    const round = continued ? continued.round + 1 : 1
    const { text: rawText, incremental } = await roundDiffText(ctx, previous, head, fullText)
    const { prAdded, baseAdded, keep } = splitRoundLines(parseDiff(rawText), full)
    const roundText = filterDiffText(rawText, keep)
    const roundDiff = parseDiff(roundText)
    const notes = []
    let findings = []
    // Every open finding is rechecked in every round: it costs only verifier calls, and an open
    // finding in a file that no push changes again has no other way to close.
    let stillOpen = previous?.open ?? []
    let finderRuns = 0

    if (roundDiff.size > 0 || stillOpen.length) {
        const diffPath = await ctx.writeTemp('round.diff', roundText)
        const shared = { PR: pr.number, REPO: ctx.repo, DIFF_PATH: diffPath, RULES: renderRules(rules) }
        let fresh = []
        if (roundDiff.size > 0) {
            const found = await runFinders(ctx, config, { ...shared, TITLE: pr.title ?? '', DESCRIPTION: pr.body ?? '' }, notes)
            finderRuns = found.runs
            const ownCode = found.findings.filter((f) => !baseAdded.get(f.file)?.has(f.line))
            // In a full-diff round every PR line counts as added, so a known fingerprint is always a repeat.
            fresh = dropRepeats(mergeDuplicates(ownCode), previous?.fingerprints ?? [], incremental ? prAdded : new Map())
        }
        const verified = await runVerifiers(ctx, config, shared, fresh, stillOpen)
        const absorbed = absorbOpen(verified.fresh, verified.recheck)
        findings = capNits(sortBySeverity(absorbed.findings), MAX_NITS)
        stillOpen = absorbed.open
    }

    if (enforce) {
        const shown = dropRepeats(findings, continued?.fingerprints ?? [], new Map())
        const hidden = findings.filter((f) => !shown.includes(f) && f.severity !== 'nit').map(openEntry)
        findings = shown
        stillOpen = hidden
    }

    const commentable = new Map([...full].map(([path, f]) => [path, f.commentable]))
    const reviewInput = {
        headSha: head,
        round,
        depth: settings.depth,
        emptyRound: roundDiff.size === 0,
        finderRuns,
        findings,
        stillOpen,
        priorFingerprints: (enforce ? continued : previous)?.fingerprints ?? [],
        commentable,
        ruleChanges,
        notes,
    }
    // buildReview gives the open list that the judge and the gate need; the risk lines are added after.
    const { open } = buildReview(reviewInput)
    const judgement = enforce || ctx.judge ? await judgeRound(ctx, pr, { fullText, rules, open, ruleChanges }) : null
    const gate = judgement ? await gateRound(ctx, pr, settings, { open, ruleChanges, judgement }) : null
    const risk = judgement ? `${riskLine(judgement)}\n\n${verdictLine(gate, ctx.mode)}` : null
    const { review } = buildReview({ ...reviewInput, risk })
    await postReview(ctx, pr.number, review)
    // Read approvals again: one that arrived during the Codex stages must not be overwritten by this result.
    const approvedNow = await hasHumanApproval(await ctx.github.listReviews(pr.number), head, permissionOf)
    if (enforce) return enforceResult(approvedNow, gate, review.body)
    return { ...decide({ approved: approvedNow, open: importantCount(open), ruleChanges, reviewed: true }), body: review.body }
}
```

Delete the old `const config = DEPTHS[ctx.depth]` and the unknown-depth `throw`: `parseSettings` now checks the depth. In `tests/ai-code-review/orchestrate.test.mjs`, change the test `rejects an unknown depth` to set `settingsText: '{"depth":"huge"}'` and expect `/depth must be quick, standard or deep/`.

- [ ] **Step 5: Pass the mode from `review.mjs`**

In `ai-code-review/review.mjs`, before `const result = await runReview({`, add:

```js
const mode = env.MODE
if (mode !== 'observe' && mode !== 'enforce') throw new Error(`Unknown mode "${mode}".`)
```

and add `mode,` after `depth: env.DEPTH,` in the `runReview` argument.

- [ ] **Step 6: Run all tests**

Run: `sh -c 'node --test tests/ai-code-review/*.test.mjs'`
Expected: PASS, 0 fail.

- [ ] **Step 7: Commit**

```bash
git add ai-code-review tests/ai-code-review
git commit -m "ai-code-review: add enforce mode: full review, no marker trust, gate rules"
```

### Task 5: The workflow, the self-test and the docs

**Files:**
- Modify: `.github/workflows/ai-code-review.yaml`, `README.md`
- Delete: `.github/workflows/ai-code-review-self-test.yaml`
- Create: `.github/ai-review.json`

**Interfaces:**
- Consumes: `MODE` env read by `review.mjs` (Task 4).

- [ ] **Step 1: Change the triggers, the job and the first steps**

In `.github/workflows/ai-code-review.yaml`, add under `on:` after the `workflow_call` block:

```yaml
  # An org ruleset requires this file. Then it runs from ci-workflows at the ruleset's commit, in
  # enforce mode. No pull_request_review trigger: after an approval, a person re-runs the check.
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
```

Replace the job's comment and `if:` block with nothing (delete both), and add job-level env after `timeout-minutes: 30`:

```yaml
    # A PR cannot change workflow_ref: a ruleset run names this file, a workflow_call run names the
    # caller. No job-level if: GitHub counts a skipped required job as a pass.
    env:
      MODE: ${{ startsWith(github.workflow_ref, 'safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@') && 'enforce' || 'observe' }}
```

Make these the first two steps, before the PR checkout:

```yaml
      # Needs no OIDC token, so an approved fork or Dependabot PR can pass on a re-run.
      - name: Check for a person's approval of the head commit
        id: approval
        env:
          GH_TOKEN: ${{ github.token }}
          PR: ${{ github.event.pull_request.number }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          logins=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/reviews?per_page=100" | jq -s -r --arg head "$HEAD_SHA" '
            add
            | map(select(.user != null and .user.type != "Bot" and (.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")))
            | group_by(.user.login) | map(last)
            | map(select(.state == "APPROVED" and .commit_id == $head)) | .[].user.login')
          for login in $logins; do
            permission=$(gh api "repos/$GITHUB_REPOSITORY/collaborators/$login/permission" --jq .permission || echo none)
            case "$permission" in
              admin|maintain|write)
                echo "$login approved the head commit."
                echo "approved=true" >> "$GITHUB_OUTPUT"
                exit 0
                ;;
            esac
          done

      - name: Stop PRs that always need a person
        id: eligible
        if: steps.approval.outputs.approved != 'true'
        env:
          FORK: ${{ github.event.pull_request.head.repo.full_name != github.repository }}
          BOT: ${{ github.event.pull_request.user.type == 'Bot' }}
          DRAFT: ${{ github.event.pull_request.draft }}
        run: |
          reason=""
          if [ "$FORK" = true ]; then reason="The PR comes from a fork."; fi
          if [ "$BOT" = true ]; then reason="The PR author is a bot."; fi
          if [ "$DRAFT" = true ]; then reason="The PR is a draft. Mark it ready for review."; fi
          if [ -z "$reason" ]; then exit 0; fi
          if [ "$MODE" = enforce ]; then
            echo "::error::$reason A person must approve the head commit, then re-run this check."
            exit 1
          fi
          echo "$reason The review does not run."
          echo "skip=true" >> "$GITHUB_OUTPUT"
```

Add `if: steps.approval.outputs.approved != 'true' && steps.eligible.outputs.skip != 'true'` to the PR checkout, `Find this workflow's commit`, the tooling checkout, `setup-node` and `Review the PR` steps. For the steps that already have `if: github.event_name == 'pull_request'`, make it `if: steps.approval.outputs.approved != 'true' && steps.eligible.outputs.skip != 'true' && github.event_name == 'pull_request'`.

Run `grep -n "^    if:" .github/workflows/ai-code-review.yaml`.
Expected: no output (no job-level `if:`).

- [ ] **Step 2: Replace the self-test caller**

`git rm .github/workflows/ai-code-review-self-test.yaml`. Create `.github/ai-review.json`:

```json
{ "depth": "quick" }
```

This repo's PRs now run the workflow directly, in enforce mode. Most of them change `.github/**`, so the check fails until a person approves and re-runs it. That is the enforce path working; the check is not required in this repo.

- [ ] **Step 3: Update the README**

In `README.md`:
- In the workflow table, delete the `ai-code-review-act.yaml` row, and append to the `ai-code-review.yaml` row: `; can run as an org-required check that passes low-risk PRs without a person`.
- Replace the whole `### Migrating from v5 to v6` section with:

```markdown
### Migrating from v5 to v6

v6.0.0 changes `ai-code-review.yaml`:

- The review keeps Pre-existing findings open and rechecks them in each round. In observe mode they
  do not fail the check.
- New input `judge` (default `false`): three judges rate the risk, and the review says what enforce
  mode would do.
- A repo can add `.github/ai-review.json` and `.github/ai-review-risk.md`. Both are read from the
  PR's base commit.
- The workflow can be an org-required workflow (enforce mode). See "Enforce mode" below.
```

- Replace the whole `## ai-code-review-act.yaml` section with:

````markdown
### Enforce mode

When an org ruleset requires `ai-code-review.yaml`, GitHub runs it from this repo at the ruleset's
commit, so a PR cannot change it. The check then passes without a person only when all of these
are true: the PR targets the default branch; the author and every commit are public members of
`safeinsights`; the PR changes no protected path; it changes at most `maxChangedLines` lines; no
Important or Pre-existing finding is open; and three judges rate the risk `low`. In all other
cases the check fails until a person with write access approves the head commit and re-runs it.
Forks, bots and drafts always need a person. Design:
[`docs/superpowers/specs/2026-12-14-ai-code-review-v6-design.md`](docs/superpowers/specs/2026-12-14-ai-code-review-v6-design.md).

`.github/ai-review.json` (optional, read from the base commit; a file that does not parse fails the
check):

```json
{ "depth": "standard", "protectedPaths": ["src/database/migrations/**"], "maxChangedLines": 400 }
```

Built-in protected paths: `.github/**`, `**/CODEOWNERS`, `**/CLAUDE.md`, `**/AGENTS.md`,
`**/REVIEW.md`, `**/package.json`, `**/pnpm-lock.yaml`, `**/package-lock.json`, `**/yarn.lock`,
`pnpm-workspace.yaml`, `**/.npmrc`, `.gitmodules`, `**/.nvmrc`, `**/.tool-versions`, `.codex/**`,
`**/requirements*.txt`, `**/requirements*.in`, `**/Dockerfile*`, `**/*.tf`.

To turn it on for a repo, in one change window:

1. Add an org ruleset with the rule "Require workflows to pass before merging", targeting that repo's
   default branch, with workflow `.github/workflows/ai-code-review.yaml` from this repo, pinned to a
   release commit SHA.
2. Set required approvals on the default branch to 0.
3. Remove the repo's own `ai-code-review.yaml` caller, so the review runs once.
4. List in `CODEOWNERS` only the paths that must always have a person.

Members whose PRs should pass without a person make their `safeinsights` membership public. GitHub
links a commit to an account by its email and does not verify it, so the commit check trusts
people with write access.
````

- [ ] **Step 4: Run the tests and the checks**

Run: `sh -c 'node --test tests/ai-code-review/*.test.mjs'`
Expected: PASS, 0 fail.
Run: `grep -rn "ai-code-review-act\|attestation\|AI_REVIEW_APP" README.md .github ai-code-review`
Expected: no output.

- [ ] **Step 5: Commit and push**

```bash
git add -A .github README.md
git commit -m "ai-code-review: run as a required workflow in enforce mode"
git push origin ai-code-review-v6
```

Then confirm `actionlint` and `ai-code-review-unit` pass on PR #20, and that the direct `AI code review` run on PR #20 reaches the gate (it fails on rule 5, `.github/**`, which is the expected result).
