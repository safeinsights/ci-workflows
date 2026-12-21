export const FOCUS = [
    'logic errors, wrong conditions, off-by-one errors, null and undefined handling, and error handling that hides failures',
    'security (injection, broken authentication or authorization, leaked secrets, unsafe deserialization, path traversal) and database changes (migrations, data loss, missing backfills)',
    'missing or weakened tests, and breaking changes to APIs, schemas, configuration or exported interfaces',
    'concurrency and race conditions, resource leaks, and performance problems that grow with the size of the data',
]

export function finderFocus(index, count) {
    if (count === 1) return `all of these: ${FOCUS.join('; ')}`
    // With fewer finders than focuses, each finder takes several, so every focus has a finder.
    const mine = FOCUS.filter((_, j) => j % count === index)
    return mine.length ? mine.join('; ') : FOCUS[index % FOCUS.length]
}

// Where the changes are, for each model. After an earlier approval the file holds the PR's change to
// each file at two commits, not a diff between the commits: see changedSinceApproval.
export function changesScope(diffPath, since, task) {
    if (!since) return `The changes to ${task.toLowerCase()} are the unified diff in ${diffPath}.`
    return (
        `A person with write access approved an earlier commit (${since.sha}) of this pull request. ${diffPath} lists each ` +
        `file whose change by the pull request is different now. For each file it gives the pull request's change at that ` +
        `commit, which the person approved, and its change at the head, both as unified diffs against the base branch. ` +
        `${task} only how the change at the head differs from the approved change. Code that is in neither change comes ` +
        `from the base branch, which had its own review, and is not part of the question.`
    )
}

export function fill(template, values) {
    return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (Object.hasOwn(values, key) ? String(values[key]) : match))
}
