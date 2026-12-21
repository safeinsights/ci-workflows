import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fingerprint } from '../../ai-code-review/findings.mjs'
import { readMarker, writeMarker } from '../../ai-code-review/marker.mjs'
import { DEPTHS, runReview, VERIFIER_MODEL } from '../../ai-code-review/orchestrate.mjs'

const BASE = '1'.repeat(40)
const OLD = '2'.repeat(40)
const HEAD = '3'.repeat(40)

const diffFor = (path, lines) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ''].join('\n')

const bug = { file: 'src/a.ts', line: 1, severity: 'important', summary: 'Crash on null', evidence: 'x.y' }
const bot = (state) => ({ user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'COMMENTED', body: writeMarker(state) })
const approval = { user: { login: 'ann', type: 'User' }, state: 'APPROVED', commit_id: HEAD, author_association: 'CONTRIBUTOR', body: '' }
const verdictsFor = (prompt, verdict) => [...prompt.matchAll(/"id": "(\w+)"/g)].map((m) => ({ id: m[1], verdict, reason: 'r' }))

function setup({
    reviews = [],
    diffs = {},
    finder = () => ({ findings: [bug] }),
    verifier,
    createReview,
    files,
    status = 'ahead',
    judge,
    guideText = null,
    settingsText = null,
    prFiles = [{ filename: 'src/a.ts', additions: 1, deletions: 0 }],
    members = ['ann'],
    prCommits = [{ sha: HEAD, author: { login: 'ann' }, committer: { login: 'ann' } }],
} = {}) {
    const posted = []
    const prompts = []
    const dismissed = []
    const github = {
        dismissReview: async (pr, id, message) => dismissed.push([pr, id, message]),
        fileAt: async (path) => {
            const text = path === '.github/ai-review.json' ? settingsText : guideText
            if (text instanceof Error) throw text
            return text
        },
        pullFiles: async () => prFiles,
        pullCommits: async () => (typeof prCommits === 'function' ? prCommits() : prCommits),
        compareStatus: async () => status,
        permission: async (login) => (members.includes(login) ? 'write' : 'none'),
        listReviews: async () => (typeof reviews === 'function' ? reviews() : reviews),
        diff: async (base, head) => {
            const key = `${base}...${head}`
            if (!(key in diffs)) throw new Error(`no diff ${key}`)
            return diffs[key]
        },
        createReview: createReview ?? (async (_pr, review) => (posted.push(review), { ok: true })),
    }
    const confirmAll = ({ prompt }) => ({ verdicts: verdictsFor(prompt, 'confirm') })
    const lowJudge = () => ({ impact: 'low', reach: ['one screen'], reasons: 'small' })
    const codex = async (call) => {
        prompts.push(call)
        if (call.schemaPath === 'finder.json') return finder(call)
        if (call.schemaPath === 'judge.json') return (judge ?? lowJudge)(call)
        return (verifier ?? confirmAll)(call)
    }
    const repoFiles = files ?? { 'src/a.ts': 'code', 'src/b.ts': 'code', 'REVIEW.md': 'rules' }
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
        github,
        codex,
        readRepoFile: (p) => repoFiles[p] ?? null,
        writeTemp: (name) => `/tmp/${name}`,
        judge: judging,
        templates: { finder: 'F {{FOCUS}} {{RULES}} {{SCOPE}}', verifier: 'V {{FINDINGS}} {{SCOPE}}', judge: 'J {{GUIDE}} {{DIFF_PATH}}' },
        schemas: { finder: 'finder.json', verifier: 'verifier.json', judge: 'judge.json' },
        log: () => {},
    })
    return { ctx, posted, prompts, dismissed }
}

const countOf = (prompts, schemaPath) => prompts.filter((p) => p.schemaPath === schemaPath).length

describe('models', () => {
    it('uses Terra for the quick finder and Sol for all other finders and the verifiers', () => {
        assert.equal(DEPTHS.quick.finderModel, 'openai.gpt-6.1-terra')
        assert.equal(DEPTHS.standard.finderModel, 'openai.gpt-6.2-sol')
        assert.equal(DEPTHS.deep.finderModel, 'openai.gpt-6.2-sol')
        assert.equal(VERIFIER_MODEL, 'openai.gpt-6.2-sol')
    })
})

describe('runReview on pull_request', () => {
    const fullOnlyA = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }

    it('runs 2 finders and 3 verifiers at standard depth, posts inline, fails on Important', async () => {
        const s = setup({ diffs: fullOnlyA })
        const result = await runReview(s.ctx('pull_request', 'opened'))
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.equal(countOf(s.prompts, 'verifier.json'), 3)
        assert.ok(s.prompts[0].prompt.includes('### REVIEW.md'))
        assert.equal(s.posted[0].comments.length, 1)
        assert.equal(readMarker(s.posted[0].body).open.length, 1)
        assert.equal(result.pass, false)
    })

    it('keeps a Pre-existing finding open without failing the check', async () => {
        const pre = { ...bug, severity: 'pre_existing', summary: 'Caller crashes' }
        const s = setup({ diffs: fullOnlyA, finder: () => ({ findings: [pre] }) })
        const result = await runReview(s.ctx('pull_request', 'opened'))
        assert.deepEqual(readMarker(s.posted[0].body).open.map((o) => o.severity), ['pre_existing'])
        assert.equal(result.pass, true)
    })

    it('rechecks a stored Pre-existing finding with its own severity', async () => {
        const open = [{ fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Old', severity: 'pre_existing' }]
        const prior = bot({ head: OLD, round: 1, open, fingerprints: [] })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${OLD}...${HEAD}`]: '' } })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        assert.match(s.prompts[0].prompt, /"severity": "pre_existing"/)
        assert.deepEqual(readMarker(s.posted[0].body).open, open)
        assert.equal(result.pass, true)
    })

    it('drops findings that fewer than 2 verifiers confirm', async () => {
        let n = 0
        const verifier = () => ({ verdicts: [{ id: 'N1', verdict: n++ === 0 ? 'confirm' : 'reject', reason: 'r' }] })
        const s = setup({ diffs: fullOnlyA, verifier })
        const result = await runReview(s.ctx('pull_request', 'opened'))
        assert.equal(s.posted[0].comments.length, 0)
        assert.equal(result.pass, true)
    })

    it('drops findings in files that do not exist', async () => {
        const s = setup({ diffs: fullOnlyA, finder: () => ({ findings: [{ ...bug, file: 'ghost.ts' }] }) })
        await runReview(s.ctx('pull_request', 'opened'))
        assert.equal(countOf(s.prompts, 'verifier.json'), 0)
    })

    it('fails on a rule-file change and passes when a person approved the head', async () => {
        const diffs = { [`${BASE}...${HEAD}`]: diffFor('REVIEW.md', ['x']) }
        const clean = () => ({ findings: [] })
        assert.equal((await runReview(setup({ diffs, finder: clean }).ctx('pull_request', 'opened'))).pass, false)
        assert.equal((await runReview(setup({ diffs, finder: clean, reviews: [approval] }).ctx('pull_request', 'opened'))).pass, true)
    })

    it('reviews only the new diff on synchronize, drops repeats and keeps open findings', async () => {
        const prior = bot({
            head: OLD,
            round: 1,
            open: [{ fingerprint: fingerprint(bug), file: 'src/a.ts', line: 1, summary: bug.summary }],
            fingerprints: [fingerprint(bug)],
        })
        const diffs = {
            [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) + diffFor('src/b.ts', ['y']),
            [`${OLD}...${HEAD}`]: diffFor('src/b.ts', ['y']),
        }
        const s = setup({ reviews: [prior], diffs, finder: () => ({ findings: [{ ...bug, line: 40 }] }) })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        const marker = readMarker(s.posted[0].body)
        assert.equal(marker.round, 2)
        assert.deepEqual(marker.open.map((o) => o.line), [1])
        assert.equal(countOf(s.prompts, 'verifier.json'), 3)
        assert.equal(result.pass, false)
    })

    it('rechecks an open finding whose file changed and closes it when rejected', async () => {
        const prior = bot({ head: OLD, round: 1, open: [{ fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Old' }], fingerprints: [] })
        const diffs = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']), [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x']) }
        const verifier = ({ prompt }) => ({ verdicts: verdictsFor(prompt, 'reject') })
        const s = setup({ reviews: [prior], diffs, finder: () => ({ findings: [] }), verifier })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        assert.ok(s.prompts.some((p) => p.schemaPath === 'verifier.json' && p.prompt.includes('"id": "P1"')))
        assert.deepEqual(readMarker(s.posted[0].body).open, [])
        assert.equal(result.pass, true)
    })

    it('limits the round diff to files in the PR', async () => {
        const prior = bot({ head: OLD, round: 1, open: [], fingerprints: [] })
        const diffs = {
            [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']),
            [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x']) + diffFor('from-main.ts', ['m']),
        }
        const written = []
        const s = setup({ reviews: [prior], diffs, finder: () => ({ findings: [] }) })
        const ctx = { ...s.ctx('pull_request', 'synchronize'), writeTemp: (name, text) => (written.push(text), `/tmp/${name}`) }
        await runReview(ctx)
        assert.ok(!written[0].includes('from-main.ts'))
    })

    it('uses the full diff when the incremental diff fails', async () => {
        const prior = bot({ head: OLD, round: 3, open: [], fingerprints: [] })
        const s = setup({ reviews: [prior], diffs: fullOnlyA, finder: () => ({ findings: [] }) })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(readMarker(s.posted[0].body).round, 4)
        assert.match(s.posted[0].body, /review round 4/)
    })

    it('rechecks open findings with verifiers only when the round diff is empty', async () => {
        const open = [{ fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Old' }]
        const prior = bot({ head: OLD, round: 1, open, fingerprints: [] })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${OLD}...${HEAD}`]: '' } })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(countOf(s.prompts, 'finder.json'), 0)
        assert.equal(countOf(s.prompts, 'verifier.json'), 3)
        assert.deepEqual(readMarker(s.posted[0].body).open, open)
        assert.equal(readMarker(s.posted[0].body).head, HEAD)
        assert.equal(result.pass, false)
    })

    it('rechecks open findings in files the PR does not change, with their stored evidence', async () => {
        const outside = { fingerprint: 'e'.repeat(16), file: 'src/b.ts', line: 1, summary: 'Caller breaks', evidence: 'b calls a()' }
        const prior = bot({ head: OLD, round: 1, open: [outside], fingerprints: [] })
        const diffs = { ...fullOnlyA, [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x']) }
        const verifier = ({ prompt }) => ({ verdicts: verdictsFor(prompt, prompt.includes('"id": "P1"') ? 'confirm' : 'reject') })
        const s = setup({ reviews: [prior], diffs, finder: () => ({ findings: [] }), verifier })
        await runReview(s.ctx('pull_request', 'synchronize'))
        const recheck = s.prompts.find((p) => p.schemaPath === 'verifier.json' && p.prompt.includes('"id": "P1"'))
        assert.match(recheck.prompt, /b calls a\(\)/)
        assert.deepEqual(readMarker(s.posted[0].body).open, [outside])
    })

    it('rechecks, without finders, an open finding whose file a push reverted', async () => {
        const reverted = { fingerprint: 'e'.repeat(16), file: 'src/b.ts', line: 1, summary: 'Gone' }
        const prior = bot({ head: OLD, round: 1, open: [reverted], fingerprints: [] })
        const diffs = { ...fullOnlyA, [`${OLD}...${HEAD}`]: diffFor('src/b.ts', ['y']) }
        const verifier = ({ prompt }) => ({ verdicts: verdictsFor(prompt, 'reject') })
        const s = setup({ reviews: [prior], diffs, verifier })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(countOf(s.prompts, 'finder.json'), 0)
        assert.equal(countOf(s.prompts, 'verifier.json'), 3)
        assert.deepEqual(readMarker(s.posted[0].body).open, [])
    })

    it('drops every repeat in a full-diff round after a rebase', async () => {
        const prior = bot({ head: OLD, round: 1, open: [], fingerprints: [fingerprint(bug)] })
        const diffs = { ...fullOnlyA, [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x']) + diffFor('main.ts', ['m']) }
        const s = setup({ reviews: [prior], diffs, status: 'diverged' })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(s.posted[0].comments.length, 0)
        assert.equal(readMarker(s.posted[0].body).round, 2)
    })

    it('drops every repeat when the round falls back to the full diff', async () => {
        const prior = bot({ head: OLD, round: 1, open: [], fingerprints: [fingerprint(bug)] })
        const s = setup({ reviews: [prior], diffs: fullOnlyA })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(s.posted[0].comments.length, 0)
    })

    it('keeps the marker state on reopened', async () => {
        const prior = bot({ head: OLD, round: 2, open: [], fingerprints: [fingerprint(bug)] })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, status: 'diverged' })
        await runReview(s.ctx('pull_request', 'reopened'))
        assert.equal(readMarker(s.posted[0].body).round, 3)
        assert.equal(s.posted[0].comments.length, 0)
    })

    it('counts a new Important finding that matches an open finding only once, at its new line', async () => {
        const known = { fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Crash on a null value' }
        const prior = bot({ head: OLD, round: 1, open: [known], fingerprints: [] })
        const diffs = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x', 'y']), [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['x', 'y']) }
        const s = setup({ reviews: [prior], diffs, finder: () => ({ findings: [{ ...bug, line: 2 }] }) })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(s.posted[0].comments.length, 0)
        assert.deepEqual(readMarker(s.posted[0].body).open, [{ ...known, line: 2 }])
        assert.match(result.reasons.join(' '), /^1 Important/)
    })

    it('stores the current line that the verifiers give for a recheck, and says the line can move', async () => {
        const known = { fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Old' }
        const prior = bot({ head: OLD, round: 1, open: [known], fingerprints: [] })
        const verifier = ({ prompt }) => ({ verdicts: verdictsFor(prompt, 'confirm').map((v) => ({ ...v, line: 7 })) })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${OLD}...${HEAD}`]: '' }, verifier })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.deepEqual(readMarker(s.posted[0].body).open, [{ ...known, line: 7 }])
        assert.match(s.prompts[0].prompt, /line can be different now/)
    })

    it('moves inline comments into the body when GitHub refuses them', async () => {
        const calls = []
        const createReview = async (_pr, review) => (calls.push(review), calls.length === 1 ? { ok: false, message: '422' } : { ok: true })
        const s = setup({ diffs: fullOnlyA, createReview })
        await runReview(s.ctx('pull_request', 'opened'))
        assert.equal(calls[1].comments.length, 0)
        assert.match(calls[1].body, /GitHub refused these as inline comments/)
    })

    it('keeps going when one finder fails twice, and says so', async () => {
        // Finder 1 has the logic focus; it fails on both tries, finder 2 succeeds.
        const finder = ({ prompt }) => {
            if (prompt.includes('logic errors')) throw new Error('boom')
            return { findings: [] }
        }
        const s = setup({ diffs: fullOnlyA, finder })
        await runReview(s.ctx('pull_request', 'opened'))
        assert.match(s.posted[0].body, /1 of 2 finder runs failed/)
    })

    it('throws when every finder fails', async () => {
        const s = setup({ diffs: fullOnlyA, finder: () => ({ nope: 1 }) })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened')), /All 2 finder runs failed/)
        assert.equal(s.posted.length, 0)
    })

    it('throws and posts nothing when a verifier fails twice', async () => {
        const s = setup({ diffs: fullOnlyA, verifier: () => ({}) })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened')), /no verdicts list/)
        assert.equal(s.posted.length, 0)
    })

    it('reviews the full diff on synchronize when the newest marker is already for the head', async () => {
        const prior = bot({ head: HEAD, round: 1, open: [], fingerprints: [] })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${HEAD}...${HEAD}`]: '' } })
        await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.equal(s.posted[0].comments.length, 1)
    })

    it('uses an approval that arrives while the review runs', async () => {
        let calls = 0
        const s = setup({ diffs: fullOnlyA, reviews: () => (calls++ === 0 ? [] : [approval]) })
        assert.equal((await runReview(s.ctx('pull_request', 'opened'))).pass, true)
    })

    it('ignores findings on lines that a merge of the base branch added', async () => {
        const prior = bot({ head: OLD, round: 1, open: [], fingerprints: [] })
        const round = [
            'diff --git a/src/a.ts b/src/a.ts',
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            '@@ -1,0 +1,1 @@',
            '+x',
            '@@ -49,0 +50,1 @@',
            '+from main',
            '',
        ].join('\n')
        const finder = () => ({ findings: [{ ...bug, line: 50, summary: 'Bug in main' }] })
        const s = setup({ reviews: [prior], diffs: { ...fullOnlyA, [`${OLD}...${HEAD}`]: round }, finder })
        const result = await runReview(s.ctx('pull_request', 'synchronize'))
        assert.equal(countOf(s.prompts, 'verifier.json'), 0)
        assert.deepEqual(readMarker(s.posted[0].body).open, [])
        assert.equal(result.pass, true)
    })

    it('treats a verifier that leaves out a finding as a failed run', async () => {
        const s = setup({ diffs: fullOnlyA, verifier: () => ({ verdicts: [] }) })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened')), /missing verdicts for N1/)
        assert.equal(s.posted.length, 0)
    })

    it('says a person can approve when the PR diff cannot be read', async () => {
        const s = setup({ diffs: {} })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened')), /A person must approve the head commit/)
    })

    it('rejects an unknown depth', async () => {
        const s = setup({ diffs: fullOnlyA, settingsText: '{"depth":"huge"}' })
        await assert.rejects(runReview(s.ctx('pull_request', 'opened')), /depth must be quick, standard or deep/)
    })
})

describe('runReview on pull_request_review', () => {
    const diffs = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }

    it('runs no Codex and fails when the head has no review', async () => {
        const s = setup({ diffs, reviews: [bot({ head: OLD, round: 1, open: [], fingerprints: [] })] })
        const result = await runReview(s.ctx('pull_request_review', 'submitted'))
        assert.equal(s.prompts.length, 0)
        assert.equal(s.posted.length, 0)
        assert.equal(result.pass, false)
    })

    it('passes when the head review has no open findings', async () => {
        const s = setup({ diffs, reviews: [bot({ head: HEAD, round: 1, open: [], fingerprints: [] })] })
        assert.equal((await runReview(s.ctx('pull_request_review', 'submitted'))).pass, true)
    })

    it('passes an approved head without reading the diff', async () => {
        const s = setup({ diffs: {}, reviews: [approval] })
        assert.equal((await runReview(s.ctx('pull_request_review', 'submitted'))).pass, true)
    })

    it('passes open findings once a person approves the head', async () => {
        const open = [{ fingerprint: 'f'.repeat(16), file: 'src/a.ts', line: 1, summary: 'Old' }]
        const s = setup({ diffs, reviews: [bot({ head: HEAD, round: 1, open, fingerprints: [] }), approval] })
        assert.equal((await runReview(s.ctx('pull_request_review', 'submitted'))).pass, true)
    })
})

describe('runReview with the judge', () => {
    const fullOnlyA = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }
    const clean = { diffs: fullOnlyA, finder: () => ({ findings: [] }) }

    it('runs no judge when judging is off', async () => {
        const s = setup(clean)
        await runReview(s.ctx('pull_request', 'opened'))
        assert.equal(countOf(s.prompts, 'judge.json'), 0)
    })

    it('judges the full diff with the default guide', async () => {
        const s = setup(clean)
        await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.equal(countOf(s.prompts, 'judge.json'), 3)
        const judgePrompt = s.prompts.find((p) => p.schemaPath === 'judge.json').prompt
        assert.match(judgePrompt, /`low`: a bug stays inside one screen/)
        assert.match(judgePrompt, /\/tmp\/full\.diff/)
        assert.match(s.posted[0].body, /### Risk: low\nAll 3 judges rated this PR as low risk\. They used the default risk guide\./)
    })

    it('uses the repo guide when the base commit has one', async () => {
        const s = setup({ ...clean, guideText: 'REPO GUIDE' })
        await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.match(s.prompts.find((p) => p.schemaPath === 'judge.json').prompt, /REPO GUIDE/)
    })

    it('skips the judge when a blocking finding is open', async () => {
        const pre = { ...bug, severity: 'pre_existing' }
        const s = setup({ diffs: fullOnlyA, finder: () => ({ findings: [pre] }) })
        await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.equal(countOf(s.prompts, 'judge.json'), 0)
        assert.match(s.posted[0].body, /### Risk: not judged\n/)
    })
})

describe('runReview in enforce mode', () => {
    const fullOnlyA = { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }
    const clean = { diffs: fullOnlyA, finder: () => ({ findings: [] }) }
    const enforce = { mode: 'enforce' }

    it('passes a clean low-risk PR without a person', async () => {
        const s = setup(clean)
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(countOf(s.prompts, 'judge.json'), 3)
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /^## AI review: approved\n\nNo blocking problems found, and the risk is low\./)
        assert.equal(s.posted[0].event, 'APPROVE')
        assert.deepEqual(s.dismissed, [])
    })

    const botApproval = { id: 99, user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'APPROVED', commit_id: OLD, body: '' }

    it('comments, does not approve, and dismisses earlier bot approvals when the gate fails', async () => {
        const s = setup({ ...clean, members: [], reviews: [botApproval] })
        const result = await runReview(s.ctx('pull_request', 'synchronize', enforce))
        assert.equal(result.pass, false)
        assert.equal(s.posted[0].event, 'COMMENT')
        assert.equal(s.dismissed.length, 1)
        assert.equal(s.dismissed[0][1], 99)
        assert.match(s.dismissed[0][2], /^The AI review no longer passes this PR\. Needs a person: rule 2\./)
    })

    it('fails the check when a bot approval cannot be dismissed', async () => {
        const s = setup({ ...clean, members: [], reviews: [botApproval] })
        const ctx = s.ctx('pull_request', 'synchronize', enforce)
        ctx.github = { ...ctx.github, dismissReview: async () => Promise.reject(new Error('HTTP 403')) }
        await assert.rejects(runReview(ctx), /Could not dismiss the bot approval 99 \(HTTP 403\)\. A person must dismiss it\./)
    })

    it('dismisses bot approvals when a person approved the head and the gate does not run', async () => {
        const s = setup({ ...clean, reviews: [botApproval, approval] })
        const result = await runReview(s.ctx('pull_request', 'synchronize', enforce))
        assert.equal(result.pass, true)
        assert.equal(s.posted.length, 0)
        assert.deepEqual(
            s.dismissed.map(([, id]) => id),
            [99],
        )
        assert.match(s.dismissed[0][2], /^A person approved the head commit, so the AI review did not run\./)
    })

    describe('with medium impact', () => {
        const mediumJudge = () => ({ impact: 'medium', reach: ['shared code'], reasons: 'shared' })
        const withTest = [
            { filename: 'src/a.ts', additions: 1, deletions: 0 },
            { filename: 'src/a.test.ts', additions: 5, deletions: 0 },
        ]
        const optIn = '{"maxAutoPassImpact":"medium"}'
        const mediumPr = (ctx) => ({ ...ctx, event: { ...ctx.event, pull_request: { ...ctx.event.pull_request, changed_files: 2 } } })

        it('passes by default, with no settings file', async () => {
            const s = setup({ ...clean, judge: mediumJudge, prFiles: withTest })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, true)
            assert.equal(s.posted[0].event, 'APPROVE')
        })

        it('needs a person with a repo risk guide and no setting', async () => {
            const s = setup({ ...clean, judge: mediumJudge, prFiles: withTest, guideText: 'REPO GUIDE' })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, false)
            assert.match(result.reasons[0], /rule 8\. The judged impact is medium\./)
        })

        it('passes with a repo risk guide when the repo sets medium', async () => {
            const s = setup({ ...clean, judge: mediumJudge, prFiles: withTest, guideText: 'REPO GUIDE', settingsText: optIn })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, true)
            assert.equal(s.posted[0].event, 'APPROVE')
        })

        it('needs a person when the repo sets low', async () => {
            const s = setup({ ...clean, judge: mediumJudge, prFiles: withTest, settingsText: '{"maxAutoPassImpact":"low"}' })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, false)
            assert.match(result.reasons[0], /rule 8\. The judged impact is medium\./)
        })

        it('passes when the repo sets medium and the PR adds tests', async () => {
            const s = setup({ ...clean, judge: mediumJudge, prFiles: withTest, settingsText: optIn })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, true)
            assert.match(result.reasons[0], /medium impact/)
            assert.match(s.posted[0].body, /^## AI review: approved\n\nNo blocking problems found, and the risk is medium and the PR adds tests\./)
        })

        it('needs a person when the PR adds no tests', async () => {
            const s = setup({ ...clean, judge: mediumJudge, settingsText: optIn })
            const result = await runReview(s.ctx('pull_request', 'opened', enforce))
            assert.equal(result.pass, false)
            assert.match(result.reasons[0], /rule 9\. The judged impact is medium and the PR adds no test lines\./)
        })

        it('needs a person when one judge votes high', async () => {
            let n = 0
            const judge = () => (++n === 2 ? { impact: 'high', reach: ['data'], reasons: 'data' } : mediumJudge())
            const s = setup({ ...clean, judge, prFiles: withTest, settingsText: optIn })
            const result = await runReview(mediumPr(s.ctx('pull_request', 'opened', enforce)))
            assert.equal(result.pass, false)
            assert.match(result.reasons[0], /rule 8\. The judged impact is high\./)
        })
    })

    it('fails a low-risk PR that changes a protected path, and says a person must approve', async () => {
        const s = setup({ ...clean, settingsText: '{"protectedPaths":["src/a.ts"]}' })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /Needs a person: rule 5\. The PR changes protected paths: src\/a\.ts\..*re-run this check/)
    })

    it('fails when the PR head moved during the review', async () => {
        const moved = [{ sha: OLD, author: { login: 'ann' }, committer: { login: 'ann' } }]
        const s = setup({ ...clean, prCommits: moved })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /rule 4\. The PR head is now 2+, not the reviewed 3+\./)
    })

    it('does not approve when a person approves the head while the gate runs', async () => {
        let calls = 0
        const s = setup({ ...clean, reviews: () => (calls++ === 0 ? [botApproval] : [botApproval, approval]) })
        const result = await runReview(s.ctx('pull_request', 'synchronize', enforce))
        assert.equal(s.posted[0].event, 'COMMENT')
        assert.match(s.posted[0].body, /A person approved the head commit during the review/)
        assert.deepEqual(
            s.dismissed.map(([, id]) => id),
            [99],
        )
        assert.equal(result.pass, true)
        assert.deepEqual(result.reasons, ['A person approved the head commit.'])
    })

    it('does not approve when the head moves after the gate passed', async () => {
        let calls = 0
        const commit = (sha) => [{ sha, author: { login: 'ann' }, committer: { login: 'ann' } }]
        const s = setup({ ...clean, prCommits: () => commit(calls++ === 0 ? HEAD : OLD) })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(calls, 2)
        assert.equal(s.posted[0].event, 'COMMENT')
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /rule 4\. The PR head is now 2+, not the reviewed 3+\./)
    })

    it('fails when the author has no write access', async () => {
        const s = setup({ ...clean, members: [] })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.match(result.reasons[0], /rule 2\. The author ann does not have write access/)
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

    it('fails when a finder run failed, though the other found nothing', async () => {
        const finder = ({ prompt }) => {
            if (prompt.includes('logic errors')) throw new Error('Bedrock error')
            return { findings: [] }
        }
        const s = setup({ ...clean, finder })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /rule 7\. 1 finder run\(s\) failed/)
    })

    it('keeps a finding on a file that the PR deletes', async () => {
        const deleted = ['diff --git a/src/old.ts b/src/old.ts', 'deleted file mode 100644', '--- a/src/old.ts', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x', ''].join('\n')
        const s = setup({
            diffs: { [`${BASE}...${HEAD}`]: deleted },
            finder: () => ({ findings: [{ ...bug, file: 'src/old.ts' }] }),
            prFiles: [{ filename: 'src/old.ts', additions: 0, deletions: 1 }],
        })
        const result = await runReview(s.ctx('pull_request', 'opened', enforce))
        assert.equal(result.pass, false)
        assert.match(s.posted[0].body, /Outside the diff:\n- \*\*Important\*\* `src\/old\.ts:1`/)
    })

    it('posts the review and fails when the gate cannot read the PR', async () => {
        const s = setup(clean)
        const ctx = s.ctx('pull_request', 'opened', enforce)
        ctx.github = { ...ctx.github, pullFiles: async () => Promise.reject(new Error('HTTP 502')) }
        const result = await runReview(ctx)
        assert.equal(result.pass, false)
        assert.equal(s.posted.length, 1)
        assert.match(s.posted[0].body, /^## AI review: a person must approve this PR\n\n\*\*Why:\*\* The verdict is not available: HTTP 502/)
        assert.match(s.posted[0].body, /\*\*Next step:\*\* A reviewer with write access approves the latest commit \(3333333\) and re-runs this check\./)
        assert.match(result.reasons[0], /The verdict is not available: HTTP 502/)
    })
})

describe('runReview in enforce mode after a person approved an earlier commit', () => {
    const enforce = { mode: 'enforce' }
    const earlier = { user: { login: 'ann', type: 'User' }, state: 'APPROVED', commit_id: OLD, body: '' }
    const changes = { user: { login: 'ann', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: OLD, body: '' }
    const high = () => ({ impact: 'high', reach: ['data'], reasons: 'data' })
    // The PR adds line 1 of a.ts and of b.ts; after the approval only b.ts changed.
    const base = {
        reviews: [earlier],
        finder: () => ({ findings: [] }),
        prFiles: [
            { filename: 'src/a.ts', additions: 1, deletions: 0 },
            { filename: 'src/b.ts', additions: 1, deletions: 0 },
        ],
        diffs: {
            [`${BASE}...${OLD}`]: diffFor('src/a.ts', ['x']),
            [`${BASE}...${HEAD}`]: [diffFor('src/a.ts', ['x']), diffFor('src/b.ts', ['y'])].join(''),
            [`${OLD}...${HEAD}`]: diffFor('src/b.ts', ['y']),
        },
    }
    const hunk = (path, at, lines, header = []) => [`diff --git a/${path} b/${path}`, ...header, `--- a/${path}`, `+++ b/${path}`, at, ...lines, ''].join('\n')
    const gone = (path, lines) => hunk(path, `@@ -1,${lines.length} +0,0 @@`, lines.map((l) => `-${l}`), ['deleted file mode 100644']).replace(`+++ b/${path}`, '+++ /dev/null')
    // Each case has no added line of the PR since the approval, so only the PR's change per file shows it.
    const unseen = (diffs) => ({ ...base, settingsText: '{"protectedPaths":["src/auth.ts","src/sanitize.ts"]}', diffs })
    const run = (s, action = 'synchronize', opts = enforce) => {
        const ctx = s.ctx('pull_request', action, opts)
        ctx.event.pull_request.changed_files = 2
        return runReview(ctx)
    }

    it('reviews and judges only the changes since the approval, and approves', async () => {
        const s = setup(base)
        const result = await run(s)
        assert.equal(result.pass, true)
        assert.equal(s.posted[0].event, 'APPROVE')
        assert.match(result.reasons[0], /^Passes without a new approval: the changes since ann's approval of commit 2222222 are low impact\./)
        assert.match(
            s.posted[0].body,
            /^## AI review: approved\n\nann approved commit 2222222\. The changes since then have no blocking problems, and the risk is low\. This PR does not need another review from a person\./,
        )
        assert.match(s.posted[0].body, /All 3 judges rated the changes since the approval as low risk\./)
        assert.ok(s.prompts.filter((p) => p.schemaPath === 'judge.json').every((p) => p.prompt.includes('since-approval.diff')))
    })

    it('passes with no AI when the only changes since the approval come from a merge of the base branch', async () => {
        // The diff since the approval adds a file that the PR diff does not have: it came from the base branch.
        // The PR's own change is the same at both commits.
        const s = setup({
            ...base,
            diffs: { ...base.diffs, [`${BASE}...${OLD}`]: base.diffs[`${BASE}...${HEAD}`], [`${OLD}...${HEAD}`]: diffFor('src/c.ts', ['from main']) },
        })
        const result = await run(s)
        assert.equal(result.pass, true)
        assert.equal(s.prompts.length, 0)
        assert.match(s.posted[0].body, /The only changes since then come from merges of the base branch\./)
    })

    it('passes with no AI when a merge of the base branch only moves the lines of an approved change', async () => {
        const s = setup({
            ...base,
            diffs: {
                [`${BASE}...${OLD}`]: diffFor('src/a.ts', ['x']),
                [`${BASE}...${HEAD}`]: hunk('src/a.ts', '@@ -2,0 +3,1 @@', ['+x']),
                [`${OLD}...${HEAD}`]: diffFor('src/a.ts', ['m1', 'm2']),
            },
        })
        const result = await run(s)
        assert.equal(result.pass, true)
        assert.equal(s.prompts.length, 0)
    })

    it('reviews a file that the PR added and then deleted after the approval', async () => {
        const s = setup(
            unseen({
                [`${BASE}...${OLD}`]: diffFor('src/a.ts', ['x']) + diffFor('src/sanitize.ts', ['clean()']),
                [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']),
                [`${OLD}...${HEAD}`]: gone('src/sanitize.ts', ['clean()']),
            }),
        )
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.match(result.reasons[0], /The PR changes protected paths: src\/sanitize\.ts\./)
    })

    it('reviews a deletion in a file that a merge of the base branch also changed', async () => {
        const s = setup(
            unseen({
                [`${BASE}...${OLD}`]: diffFor('src/a.ts', ['x']),
                [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) + hunk('src/auth.ts', '@@ -3,1 +2,0 @@', ['-if (!admin) throw']),
                [`${OLD}...${HEAD}`]: hunk('src/auth.ts', '@@ -1,3 +1,3 @@', ['+merged()', ' a', ' b', '-if (!admin) throw']),
            }),
        )
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /The PR changes protected paths: src\/auth\.ts\./)
    })

    it('reviews a commit that puts an approved line back to its base text', async () => {
        const s = setup(
            unseen({
                [`${BASE}...${OLD}`]: hunk('src/auth.ts', '@@ -1,1 +1,1 @@', ['-if (!admin)', '+if (!admin || !verified)']),
                [`${BASE}...${HEAD}`]: '',
                [`${OLD}...${HEAD}`]: hunk('src/auth.ts', '@@ -1,1 +1,1 @@', ['-if (!admin || !verified)', '+if (!admin)']),
            }),
        )
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.doesNotMatch(s.posted[0].body, /come from merges of the base branch/)
        assert.match(result.reasons[0], /The PR changes protected paths: src\/auth\.ts\./)
    })

    it('reviews a commit that moves an approved line, with no merge', async () => {
        const fn = (name, body) => [` function ${name}() {`, ...body, ' }']
        const s = setup(
            unseen({
                [`${BASE}...${OLD}`]: hunk('src/auth.ts', '@@ -1,4 +1,5 @@', [...fn('deleteStudy', ['+  requireAdmin(user)']), ...fn('listStudies', [])]),
                [`${BASE}...${HEAD}`]: hunk('src/auth.ts', '@@ -1,4 +1,5 @@', [...fn('deleteStudy', []), ...fn('listStudies', ['+  requireAdmin(user)'])]),
                [`${OLD}...${HEAD}`]: hunk('src/auth.ts', '@@ -1,5 +1,5 @@', [...fn('deleteStudy', ['-  requireAdmin(user)']), ...fn('listStudies', ['+  requireAdmin(user)'])]),
            }),
        )
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.match(result.reasons[0], /The PR changes protected paths: src\/auth\.ts\./)
    })

    it('keeps a finding on a line that a commit put back to its base text', async () => {
        const reverted = { file: 'src/check.ts', line: 1, severity: 'important', summary: 'The verified check is gone', evidence: 'if (!admin)' }
        const s = setup({
            ...base,
            finder: () => ({ findings: [reverted] }),
            files: { 'src/a.ts': 'code', 'src/check.ts': 'if (!admin)' },
            // The PR also adds line 5 of the file, so the file stays in the full PR diff.
            diffs: {
                [`${BASE}...${OLD}`]: hunk('src/check.ts', '@@ -1,1 +1,1 @@', ['-if (!admin)', '+if (!admin || !verified)']).replace(/\n$/, '\n@@ -4,0 +5,1 @@\n+log()\n'),
                [`${BASE}...${HEAD}`]: hunk('src/check.ts', '@@ -4,0 +5,1 @@', ['+log()']),
                [`${OLD}...${HEAD}`]: hunk('src/check.ts', '@@ -1,1 +1,1 @@', ['-if (!admin || !verified)', '+if (!admin)']),
            },
        })
        const result = await run(s)
        assert.ok(countOf(s.prompts, 'verifier.json') > 0)
        assert.equal(result.pass, false)
        assert.notEqual(s.posted[0].event, 'APPROVE')
        assert.match(result.reasons[0], /rule 7\./)
    })

    it('reviews a merge conflict that the author resolved to the PR version, which undoes a base change', async () => {
        // The file is the same at the approved commit and at the head, so it is not in the diff since the approval.
        const s = setup(
            unseen({
                [`${BASE}...${OLD}`]: hunk('src/auth.ts', '@@ -1,1 +1,1 @@', ['-if (!admin) throw no', '+if (!admin) throw notAllowed']),
                [`${BASE}...${HEAD}`]: hunk('src/auth.ts', '@@ -1,1 +1,1 @@', ['-if (!admin || suspended) throw no', '+if (!admin) throw notAllowed']),
                [`${OLD}...${HEAD}`]: diffFor('src/main.ts', ['from main']),
            }),
        )
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.match(result.reasons[0], /The PR changes protected paths: src\/auth\.ts\./)
    })

    it('shows the models the PR change at both commits, not the lines that a merge added to a kept file', async () => {
        // The merge adds "from main" to a.ts and the author resolves a conflict with "resolved".
        const s = setup({
            ...base,
            diffs: {
                [`${BASE}...${OLD}`]: hunk('src/a.ts', '@@ -1,1 +1,2 @@', [' a', '+mine']),
                [`${BASE}...${HEAD}`]: hunk('src/a.ts', '@@ -3,1 +3,3 @@', [' a', '+mine', '+resolved']),
                [`${OLD}...${HEAD}`]: hunk('src/a.ts', '@@ -1,2 +1,4 @@', ['+from main', '+from main too', ' a', ' mine', '+resolved']),
            },
        })
        const ctx = s.ctx('pull_request', 'synchronize', enforce)
        const written = {}
        ctx.writeTemp = (name, text) => ((written[name] = text), `/tmp/${name}`)
        const result = await run({ ctx: () => ctx })
        const view = written['since-approval.diff']
        assert.match(view, /^=== src\/a\.ts\n--- The pull request's change to this file at the approved commit 2222222 \(approved\):\n/)
        assert.match(view, /at the head 3333333:\n[^]*\+resolved/)
        assert.doesNotMatch(view, /from main/)
        assert.ok(s.prompts.filter((p) => p.schemaPath === 'judge.json').every((p) => p.prompt.includes('/tmp/since-approval.diff')))
        assert.match(s.prompts.find((p) => p.schemaPath === 'finder.json').prompt, /Review only how the change at the head differs/)
        assert.equal(result.pass, true)
    })

    it('counts for the size limit only the lines whose PR change differs', async () => {
        const many = Array.from({ length: 30 }, (_, i) => `+from main ${i}`)
        const s = setup({
            ...base,
            settingsText: '{"maxChangedLines":5}',
            diffs: {
                [`${BASE}...${OLD}`]: hunk('src/a.ts', '@@ -1,1 +1,2 @@', [' a', '+mine']),
                [`${BASE}...${HEAD}`]: hunk('src/a.ts', '@@ -31,1 +31,3 @@', [' a', '+mine', '+resolved']),
                [`${OLD}...${HEAD}`]: hunk('src/a.ts', '@@ -1,2 +1,33 @@', [...many, ' a', ' mine', '+resolved']),
            },
        })
        assert.equal((await run(s)).pass, true)
    })

    it('does not count deleted test lines as added tests at medium risk', async () => {
        const s = setup({
            ...base,
            judge: () => ({ impact: 'medium', reach: ['one screen'], reasons: 'r' }),
            diffs: {
                [`${BASE}...${OLD}`]: diffFor('src/a.ts', ['x']),
                [`${BASE}...${HEAD}`]: hunk('src/a.ts', '@@ -0,0 +1,2 @@', ['+x', '+y']) + hunk('src/a.test.ts', '@@ -1,2 +0,0 @@', ['-it(a)', '-it(b)']),
                [`${OLD}...${HEAD}`]: hunk('src/a.ts', '@@ -1,0 +2,1 @@', ['+y']) + hunk('src/a.test.ts', '@@ -1,2 +0,0 @@', ['-it(a)', '-it(b)']),
            },
        })
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /rule 9\..*adds no test lines/)
    })

    const renameTo = (from, to, lines) =>
        [`diff --git a/${from} b/${to}`, 'similarity index 60%', `rename from ${from}`, `rename to ${to}`, `--- a/${from}`, `+++ b/${to}`, ...lines, ''].join('\n')
    const twenty = Array.from({ length: 20 }, (_, i) => `l${i}`)

    it('counts a file that a merge renamed under its old path too, so it is not 0 lines', async () => {
        // The approved PR adds 20 lines to a.ts; main renames it to b.ts, and the merge drops the 20 lines.
        const s = setup({
            ...base,
            settingsText: '{"maxChangedLines":5}',
            diffs: {
                [`${BASE}...${OLD}`]: hunk('src/a.ts', '@@ -1,1 +1,21 @@', [' keep', ...twenty.map((l) => `+${l}`)]) + diffFor('src/c.ts', ['z']),
                [`${BASE}...${HEAD}`]: diffFor('src/c.ts', ['z']),
                [`${OLD}...${HEAD}`]: renameTo('src/a.ts', 'src/b.ts', ['@@ -1,21 +1,1 @@', ' keep', ...twenty.map((l) => `-${l}`)]) + diffFor('src/c.ts', ['z']),
            },
        })
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.match(result.reasons[0], /rule 6\..*20 lines/)
    })

    it('compares a file renamed after the approval with its approved change, so a pure rename counts 0', async () => {
        const added = (path) => hunk(path, '@@ -0,0 +1,20 @@', twenty.map((l) => `+${l}`)).replace(`--- a/${path}`, '--- /dev/null')
        const s = setup({
            ...base,
            settingsText: '{"maxChangedLines":5}',
            diffs: {
                [`${BASE}...${OLD}`]: added('src/a.ts'),
                [`${BASE}...${HEAD}`]: added('src/b.ts'),
                [`${OLD}...${HEAD}`]: renameTo('src/a.ts', 'src/b.ts', []).replace('similarity index 60%', 'similarity index 100%').replace(/--- .*\n\+\+\+ .*\n/, ''),
            },
        })
        const ctx = s.ctx('pull_request', 'synchronize', enforce)
        const written = {}
        ctx.writeTemp = (name, text) => ((written[name] = text), `/tmp/${name}`)
        const result = await run({ ctx: () => ctx })
        assert.equal(result.pass, true)
        assert.match(written['since-approval.diff'], /^=== src\/b\.ts \(renamed from src\/a\.ts since the approved commit\)\n[^]*\+l19/)
        assert.doesNotMatch(written['since-approval.diff'], /did not change this file/)
    })

    it('ignores a rename that a merge brings in for a file the PR does not change', async () => {
        const s = setup({
            ...base,
            settingsText: '{"protectedPaths":["src/y.ts"]}',
            diffs: { ...base.diffs, [`${OLD}...${HEAD}`]: diffFor('src/b.ts', ['y']) + renameTo('src/x.ts', 'src/y.ts', []) },
        })
        assert.equal((await run(s)).pass, true)
    })

    it('uses an older approval when the commit of the newest one is no longer in the history', async () => {
        const MID = '4'.repeat(40)
        const bob = { user: { login: 'bob', type: 'User' }, state: 'APPROVED', commit_id: MID, body: '' }
        const s = setup({ ...base, members: ['ann', 'bob'], reviews: [earlier, bob] })
        const ctx = s.ctx('pull_request', 'synchronize', enforce)
        ctx.event.pull_request.changed_files = 2
        ctx.github = { ...ctx.github, compareStatus: async (from) => (from === MID ? 'diverged' : 'ahead') }
        const result = await runReview(ctx)
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /^## AI review: approved\n\nann approved commit 2222222\./)
    })

    it('dismisses the bot approval when the approval is withdrawn after the last check', async () => {
        let calls = 0
        const botApproval = { id: 99, user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'APPROVED', commit_id: HEAD, body: '' }
        const s = setup({ ...base, reviews: () => (++calls <= 2 ? [earlier] : [earlier, changes, botApproval]) })
        const result = await run(s)
        assert.equal(s.posted[0].event, 'APPROVE')
        assert.equal(result.pass, false)
        assert.deepEqual(
            s.dismissed.map(([, id]) => id),
            [99],
        )
        assert.match(s.dismissed[0][2], /ann's approval of commit 2222222 changed during the review\./)
    })

    it('needs a person when the changes since the approval are high risk, and says so', async () => {
        const s = setup({ ...base, judge: high })
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(s.posted[0].event, 'COMMENT')
        assert.match(
            s.posted[0].body,
            /\*\*Why:\*\* ann approved commit 2222222, but the changes since then need a person\. The judged impact is high\.\n\n\*\*Next step:\*\* A reviewer with write access approves the latest commit \(3333333\)/,
        )
        assert.match(result.reasons[0], /rule 8\. The changes since ann's approval of commit 2222222 need a person\./)
    })

    it('applies the protected paths to the changes since the approval only', async () => {
        assert.equal((await run(setup({ ...base, settingsText: '{"protectedPaths":["src/a.ts"]}' }))).pass, true)
        const result = await run(setup({ ...base, settingsText: '{"protectedPaths":["src/b.ts"]}' }))
        assert.match(result.reasons[0], /rule 5\. The changes since ann's approval of commit 2222222 need a person\. The PR changes protected paths: src\/b\.ts\./)
    })

    it('does not count an approval whose commit is no longer in the history, and says why', async () => {
        const s = setup({ ...base, status: 'diverged', judge: high })
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(countOf(s.prompts, 'finder.json'), 2)
        assert.match(s.posted[0].body, /ann's approval of commit 2222222 does not count: that commit is no longer in the history of the PR/)
        assert.doesNotMatch(s.posted[0].body, /ann approved commit/)
    })

    it('does not use an approval that a later change request of the same person replaced', async () => {
        const s = setup({ ...base, reviews: [earlier, changes] })
        await run(s)
        assert.doesNotMatch(s.posted[0].body, /ann approved commit/)
    })

    it('does not approve when the approval changed during the review', async () => {
        let calls = 0
        const s = setup({ ...base, reviews: () => (++calls === 1 ? [earlier] : [earlier, changes]) })
        const result = await run(s)
        assert.equal(result.pass, false)
        assert.equal(s.posted[0].event, 'COMMENT')
        assert.match(s.posted[0].body, /ann's approval of commit 2222222 changed during the review\./)
    })

    it('ignores earlier approvals in observe mode', async () => {
        const s = setup(base)
        await run(s, 'opened', { judging: true })
        assert.doesNotMatch(s.posted[0].body, /ann approved commit/)
        assert.equal(s.posted[0].event, 'COMMENT')
    })
})

describe('runReview in observe mode with the judge', () => {
    it('never approves and never dismisses, even when the gate would pass', async () => {
        const botApproval = { id: 99, user: { login: 'github-actions[bot]', type: 'Bot' }, state: 'APPROVED', commit_id: OLD, body: '' }
        const s = setup({ diffs: { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, finder: () => ({ findings: [] }) })
        await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.match(s.posted[0].body, /^## AI review: would be approved\n/)
        assert.match(s.posted[0].body, /observe mode/)
        assert.equal(s.posted[0].event, 'COMMENT')
        const failing = setup({ diffs: { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, finder: () => ({ findings: [] }), members: [], reviews: [botApproval] })
        await runReview(failing.ctx('pull_request', 'synchronize', { judging: true }))
        assert.deepEqual(failing.dismissed, [])
    })

    it('reports what enforce mode would do and keeps the v5 result', async () => {
        const s = setup({ diffs: { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, finder: () => ({ findings: [] }), members: [] })
        const result = await runReview(s.ctx('pull_request', 'opened', { judging: true }))
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /^## AI review: would need a person\n\n\*\*Why:\*\* The author ann does not have write access/)
        assert.doesNotMatch(s.posted[0].body, /Next step/)
        assert.match(s.posted[0].body, /<sub>Round 1 · standard depth · rule 2<\/sub>/)
    })

    it('posts the review and keeps the v5 result when the gate cannot read the PR', async () => {
        const s = setup({ diffs: { [`${BASE}...${HEAD}`]: diffFor('src/a.ts', ['x']) }, finder: () => ({ findings: [] }) })
        const ctx = s.ctx('pull_request', 'opened', { judging: true })
        ctx.github = { ...ctx.github, pullCommits: async () => Promise.reject(new Error('HTTP 502')) }
        const result = await runReview(ctx)
        assert.equal(result.pass, true)
        assert.match(s.posted[0].body, /The verdict is not available: HTTP 502/)
    })
})
