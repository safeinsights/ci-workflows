export const GUIDE_PATH = '.github/ai-review-risk.md'

export const DEFAULT_GUIDE = [
    '- `low`: a bug stays inside one screen or one internal tool, does not write stored data or study state, does not read or change permissions, authentication, secrets or research data, and is easy to see and revert.',
    // A repo can set medium to pass without a person, so anything that a revert does not repair is high.
    '- `medium`: a bug can reach shared code paths or many users, but people see it fast and a revert repairs it fully. The change does not touch permissions, authentication, secrets, research data, the database schema or migrations, and has no effect outside the system.',
    '- `high`: a bug can expose data, grant access, change permissions, authentication or secrets, change the database schema or migrations, change stored data or study state in a way that a revert does not repair, have an effect outside the system (for example, send emails, call external services or write data to outside systems), change infrastructure, deployment or CI, stop the service, or have any other effect that a revert does not repair.',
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
