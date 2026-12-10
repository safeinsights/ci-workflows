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

export function fill(template, values) {
    return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (Object.hasOwn(values, key) ? String(values[key]) : match))
}
