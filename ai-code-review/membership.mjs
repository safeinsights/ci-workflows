export const MAX_COMMITS = 250
// GitHub commits with this account when a person uses the web interface, for example "Update branch".
const WEB_FLOW = 'web-flow'

// isMember: the login has write access to the repo. GITHUB_TOKEN can read that, but not private org
// membership.
export async function membershipProblem({ author, commits, isMember }) {
    const cache = new Map()
    const member = (login) => {
        if (!cache.has(login)) cache.set(login, isMember(login).catch(() => false))
        return cache.get(login)
    }
    if (!(await member(author))) return `The author ${author} does not have write access to the repo.`
    if (commits.length >= MAX_COMMITS) {
        return `The PR has ${MAX_COMMITS} commits or more, and GitHub lists only ${MAX_COMMITS} commits.`
    }
    for (const c of commits) {
        const authorLogin = c.author?.login
        const committerLogin = c.committer?.login
        if (!authorLogin || !committerLogin) return `Commit ${c.sha} has no linked GitHub account for its author or committer.`
        if (!(await member(authorLogin))) return `Commit ${c.sha} is by ${authorLogin}, who does not have write access to the repo.`
        if (committerLogin !== WEB_FLOW && !(await member(committerLogin))) {
            return `Commit ${c.sha} was committed by ${committerLogin}, who does not have write access to the repo.`
        }
    }
    return null
}
