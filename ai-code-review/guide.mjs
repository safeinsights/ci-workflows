export const GUIDE_PATH = '.github/ai-review-risk.md'

export const DEFAULT_GUIDE = [
    '- `low`: a bug stays inside one screen or one internal tool, does not write stored data or study state, does not read or change permissions, authentication, secrets or research data, and is easy to see and revert.',
    '- `medium`: a bug can reach shared code paths, many users, or data that a revert does not repair.',
    '- `high`: a bug can expose data, grant access, corrupt stored data, or stop the service.',
].join('\n')

// Read from the base commit, so a PR cannot change the guide that judges it. A failed read must not
// fall back to the default: the repo's own guide can be stricter.
export async function loadGuide(github, ref) {
    try {
        const text = await github.fileAt(GUIDE_PATH, ref)
        return text === null ? { source: 'default', text: DEFAULT_GUIDE } : { source: 'repo', text }
    } catch {
        return { source: 'unreadable', text: null }
    }
}
