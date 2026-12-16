import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_TEST_PATHS, loadSettings, parseSettings, SETTINGS_PATH } from '../../ai-code-review/settings.mjs'

const DEFAULTS = {
    depth: 'standard',
    protectedPaths: [],
    maxChangedLines: 400,
    maxAutoPassImpact: 'medium',
    maxChangedLinesMedium: 200,
    testPaths: DEFAULT_TEST_PATHS,
}

describe('parseSettings', () => {
    it('gives the defaults when the file does not exist', () => {
        assert.deepEqual(parseSettings(null), DEFAULTS)
        assert.equal(parseSettings(null, 'quick').depth, 'quick')
    })
    it('gives the defaults for the keys that the file leaves out', () => {
        assert.deepEqual(parseSettings('{}'), DEFAULTS)
    })
    it('reads every setting', () => {
        const all = {
            depth: 'deep',
            protectedPaths: ['src/x/**'],
            maxChangedLines: 50,
            maxAutoPassImpact: 'low',
            maxChangedLinesMedium: 20,
            testPaths: ['spec/**'],
        }
        assert.deepEqual(parseSettings(JSON.stringify(all), 'quick'), all)
    })
    it('refuses a file that is not a valid settings object', () => {
        const bad = [
            'not json',
            '[]',
            '{"depth":"huge"}',
            '{"protectedPaths":"src"}',
            '{"maxChangedLines":-1}',
            '{"mode":"x"}',
            '{"maxAutoPassImpact":"high"}',
            '{"maxChangedLinesMedium":1.5}',
            '{"testPaths":[]}',
            '{"testPaths":[""]}',
        ]
        for (const text of bad) {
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
