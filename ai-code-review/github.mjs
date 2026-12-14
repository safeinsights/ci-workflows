export class GitHubError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

export function createGitHub({ token, repo, apiUrl = 'https://api.github.com', fetchImpl = globalThis.fetch }) {
    async function request(path, { method = 'GET', accept = 'application/vnd.github+json', body, redirect } = {}) {
        const headers = { accept, authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' }
        if (body !== undefined) headers['content-type'] = 'application/json'
        return fetchImpl(`${apiUrl}${path}`, {
            method,
            headers,
            redirect,
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    }

    async function fail(res, what) {
        throw new GitHubError(res.status, `${what} failed with HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`)
    }

    async function json(path, what, options) {
        const res = await request(path, options)
        if (!res.ok) await fail(res, what)
        return res.json()
    }

    async function pages(path, what, maxPages) {
        const all = []
        for (let page = 1; page <= maxPages; page++) {
            const batch = await json(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, what)
            all.push(...batch)
            if (batch.length < 100) break
        }
        return all
    }

    return {
        async diff(base, head) {
            const res = await request(`/repos/${repo}/compare/${base}...${head}`, { accept: 'application/vnd.github.diff' })
            if (!res.ok) await fail(res, `Diff ${base}...${head}`)
            return res.text()
        },

        // 'ahead' when head is a descendant of base; 'diverged' after a rebase or force-push.
        async compareStatus(base, head) {
            const res = await request(`/repos/${repo}/compare/${base}...${head}?per_page=1`)
            if (!res.ok) await fail(res, `Compare ${base}...${head}`)
            return (await res.json()).status
        },

        async listReviews(pr) {
            const all = []
            for (let page = 1; ; page++) {
                const res = await request(`/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`)
                if (!res.ok) await fail(res, 'Listing reviews')
                const batch = await res.json()
                all.push(...batch)
                if (batch.length < 100) return all
            }
        },

        // 404 means the user is not a collaborator.
        async permission(login) {
            const res = await request(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`)
            if (res.status === 404) return 'none'
            if (!res.ok) await fail(res, `Reading the permission of ${login}`)
            return (await res.json()).permission
        },

        async createReview(pr, review) {
            const res = await request(`/repos/${repo}/pulls/${pr}/reviews`, { method: 'POST', body: review })
            if (res.status === 422) return { ok: false, message: await res.text() }
            if (!res.ok) await fail(res, 'Posting the review')
            return { ok: true }
        },

        // null when the file does not exist at that ref.
        async fileAt(path, ref) {
            const encoded = path.split('/').map(encodeURIComponent).join('/')
            const res = await request(`/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`, {
                accept: 'application/vnd.github.raw+json',
            })
            if (res.status === 404) return null
            if (!res.ok) await fail(res, `Reading ${path} at ${ref}`)
            return res.text()
        },

        pull: (n) => json(`/repos/${repo}/pulls/${n}`, `Reading PR ${n}`),
        pullFiles: (n) => pages(`/repos/${repo}/pulls/${n}/files`, `Listing the files of PR ${n}`, 30),
        // GitHub lists at most 250 commits of a PR.
        pullCommits: (n) => pages(`/repos/${repo}/pulls/${n}/commits`, `Listing the commits of PR ${n}`, 3),
        repoInfo: () => json(`/repos/${repo}`, 'Reading the repository'),
        branchRules: (branch) =>
            json(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, `Reading the rules of ${branch}`),

        // A token that cannot see the member list gets a 302 to the public list: count that as "no".
        async isOrgMember(org, login) {
            const res = await request(`/orgs/${org}/members/${encodeURIComponent(login)}`, { redirect: 'manual' })
            if (res.status === 204) return true
            if (res.status === 404 || res.status === 302) return false
            return fail(res, `Checking whether ${login} is a member of ${org}`)
        },

        async upsertComment(n, marker, body, login) {
            const comments = await pages(`/repos/${repo}/issues/${n}/comments`, `Listing the comments of PR ${n}`, 10)
            const mine = comments.find((c) => c.user?.login === login && c.body?.startsWith(marker))
            if (mine) {
                await json(`/repos/${repo}/issues/comments/${mine.id}`, 'Editing the report', { method: 'PATCH', body: { body } })
            } else {
                await json(`/repos/${repo}/issues/${n}/comments`, 'Posting the report', { method: 'POST', body: { body } })
            }
        },

        async enableAutoMerge(nodeId, headSha) {
            const query =
                'mutation($id: ID!, $head: GitObjectID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head }) { clientMutationId } }'
            const out = await json('/graphql', 'Turning on auto-merge', {
                method: 'POST',
                body: { query, variables: { id: nodeId, head: headSha } },
            })
            if (out.errors?.length) return { ok: false, message: out.errors.map((e) => e.message).join('; ') }
            return { ok: true }
        },

        async mergeNow(n, sha) {
            await json(`/repos/${repo}/pulls/${n}/merge`, `Merging PR ${n}`, { method: 'PUT', body: { sha, merge_method: 'squash' } })
        },
    }
}
