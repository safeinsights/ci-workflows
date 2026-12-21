export const GUIDE_PATH = '.github/ai-review-risk.md'

export const DEFAULT_GUIDE = [
    '- `low`: a bug stays inside one screen or one internal tool, does not write stored data or study state, does not read or change permissions, authentication, secrets or research data, and is easy to see and revert.',
    // A repo can set medium to pass without a person, so anything that a revert does not repair is high.
    // Down migrations do not run in production, so a migration is repaired only if the old code still runs on it.
    '- `medium`: a bug can reach shared code paths or many users, but people see it fast and a revert repairs it fully. The change does not touch permissions, authentication, secrets or research data, and has no effect outside the system. A database migration is medium when it loses or rewrites no stored data and the code before the pull request still works with the new schema (for example, it adds a table or a nullable column).',
    '- `high`: a bug can expose data, grant access, change permissions, authentication or secrets, change stored data or study state in a way that a revert does not repair, have an effect outside the system (for example, send emails, call external services or write data to outside systems), change infrastructure, deployment or CI, stop the service, or have any other effect that a revert does not repair. A database migration is high when it loses or rewrites stored data in a way that cannot be restored (for example, it drops or narrows a column that holds data, or changes existing rows), or when the code before the pull request cannot run on the new schema (for example, it renames or drops a column that the code uses).',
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
