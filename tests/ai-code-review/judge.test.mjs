import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { combineVotes, MAX_REACH, MAX_REACH_TEXT, MAX_REASONS, riskLine, runJudges, skippedJudgement } from '../../ai-code-review/judge.mjs'

const guide = { source: 'repo', text: 'GUIDE TEXT' }
const values = { PR: 7, REPO: 'o/r', TITLE: 'T', DESCRIPTION: 'D', DIFF_PATH: '/tmp/full.diff', RULES: 'R' }

function ctxWith(outputs) {
    const calls = []
    let i = 0
    return {
        calls,
        ctx: {
            templates: { judge: 'J {{GUIDE}} {{DIFF_PATH}}' },
            schemas: { judge: 'judge.json' },
            log: () => {},
            codex: async (call) => {
                calls.push(call)
                const out = outputs[i++ % outputs.length]
                if (out instanceof Error) throw out
                return out
            },
        },
    }
}

const vote = (impact) => ({ impact, reach: [`${impact} reach`], reasons: `${impact} reasons` })

describe('combineVotes', () => {
    it('is low only when all three judges say low', () => {
        assert.equal(combineVotes(['low', 'low', 'low']), 'low')
        assert.equal(combineVotes(['low', 'medium', 'low']), 'medium')
        assert.equal(combineVotes(['high', 'low', 'medium']), 'high')
    })
    it('is unknown when a vote is missing or not a level', () => {
        assert.equal(combineVotes(['low', 'low']), 'unknown')
        assert.equal(combineVotes(['low', 'low', 'tiny']), 'unknown')
    })
})

describe('runJudges', () => {
    it('runs three judges on sol with the guide and the full diff', async () => {
        const { ctx, calls } = ctxWith([vote('low')])
        const j = await runJudges(ctx, values, guide)
        assert.equal(calls.length, 3)
        assert.ok(calls.every((c) => c.model === 'openai.gpt-6.1-sol' && c.schemaPath === 'judge.json'))
        assert.match(calls[0].prompt, /GUIDE TEXT \/tmp\/full\.diff/)
        assert.deepEqual(j, { impact: 'low', guide: 'repo', votes: ['low', 'low', 'low'], reach: ['low reach'], reasons: 'low reasons' })
    })
    it('reports the reach and reasons of the judge with the highest impact', async () => {
        const { ctx } = ctxWith([vote('low'), vote('high'), vote('medium')])
        const j = await runJudges(ctx, values, guide)
        assert.equal(j.impact, 'high')
        assert.equal(j.reasons, 'high reasons')
    })
    it('retries a failed judge once, then makes the impact unknown', async () => {
        // Calls run in order judge 1, 2, 3, then the retry of judge 2: judge 2 fails both times.
        const { ctx, calls } = ctxWith([vote('low'), new Error('boom'), vote('low'), new Error('boom again')])
        const j = await runJudges(ctx, values, guide)
        assert.equal(j.impact, 'unknown')
        assert.equal(calls.length, 4)
    })
    it('rejects judge output that does not match the schema', async () => {
        const { ctx } = ctxWith([{ impact: 'tiny', reach: [], reasons: '' }])
        assert.equal((await runJudges(ctx, values, guide)).impact, 'unknown')
    })
    it('runs no judge when the guide could not be read', async () => {
        const { ctx, calls } = ctxWith([vote('low')])
        const j = await runJudges(ctx, values, { source: 'unreadable', text: null })
        assert.equal(calls.length, 0)
        assert.equal(j.impact, 'unknown')
        assert.equal(j.guide, 'unreadable')
    })
})

describe('riskLine', () => {
    it('states the impact, the votes and the guide', () => {
        const j = { impact: 'medium', guide: 'default', votes: ['low', 'medium', 'low'], reach: [], reasons: '' }
        assert.equal(riskLine(j), 'Risk: medium (judges: low, medium, low; default guide).')
        assert.equal(riskLine(skippedJudgement('Not judged: findings are open.')), 'Risk: not judged. Not judged: findings are open.')
    })

    it('gives the reach and the reasons, on one line each', () => {
        const j = { impact: 'low', guide: 'repo', votes: ['low', 'low', 'low'], reach: ['the settings\nscreen', 'nothing else'], reasons: 'Only a label.\nNo data.' }
        assert.equal(
            riskLine(j),
            'Risk: low (judges: low, low, low; repo guide).\nReach: the settings screen; nothing else.\nReasons: Only a label. No data.',
        )
    })

    it('limits the length of the reach and the reasons', () => {
        const j = { impact: 'low', guide: 'repo', votes: ['low', 'low', 'low'], reach: Array(8).fill('x'.repeat(500)), reasons: 'y'.repeat(5000) }
        const [, reach, reasons] = riskLine(j).split('\n')
        assert.equal(reach.split('; ').length, MAX_REACH + 1)
        assert.match(reach, /; 3 more\.$/)
        assert.ok(reach.split('; ')[0].length <= 'Reach: '.length + MAX_REACH_TEXT)
        assert.equal(reasons.length, 'Reasons: '.length + MAX_REASONS)
    })
})
