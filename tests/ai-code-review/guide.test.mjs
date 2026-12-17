import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_GUIDE, GUIDE_PATH, loadGuide } from '../../ai-code-review/guide.mjs'

describe('loadGuide', () => {
    it('uses the repo file from the base commit when it exists', async () => {
        const calls = []
        const github = { fileAt: async (path, ref) => (calls.push([path, ref]), 'repo guide') }
        assert.deepEqual(await loadGuide(github, 'b1'), { source: 'repo', text: 'repo guide' })
        assert.deepEqual(calls, [[GUIDE_PATH, 'b1']])
    })
    it('uses the default guide when the file does not exist', async () => {
        assert.deepEqual(await loadGuide({ fileAt: async () => null }, 'b1'), { source: 'default', text: DEFAULT_GUIDE })
    })
    it('reports an unreadable guide instead of falling back to the default', async () => {
        const github = {
            fileAt: async () => {
                throw new Error('HTTP 500')
            },
        }
        assert.deepEqual(await loadGuide(github, 'b1'), { source: 'unreadable', text: null })
    })
    it('defines all three levels in the default guide', () => {
        for (const level of ['`low`', '`medium`', '`high`']) assert.ok(DEFAULT_GUIDE.includes(level))
    })
    it('rates as high the changes that a revert does not repair', () => {
        const high = DEFAULT_GUIDE.split('\n').find((line) => line.startsWith('- `high`'))
        const named = ['database schema or migrations', 'effect outside the system', 'send emails', 'call external services', 'write data to outside systems']
        for (const text of named) assert.ok(high.includes(text), text)
    })
})
