export async function withRetry(log, label, fn) {
    try {
        return await fn()
    } catch (err) {
        log(`${label} failed (${err.message}); retrying once`)
        return fn()
    }
}
