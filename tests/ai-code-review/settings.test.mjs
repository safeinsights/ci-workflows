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
