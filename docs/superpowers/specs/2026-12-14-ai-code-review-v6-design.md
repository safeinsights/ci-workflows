# AI code review v6: approve and merge low-risk PRs

Date: 2026-12-14
Status: draft design, not implemented
Builds on: `2026-12-10-ai-code-review-v5-design.md`

## Goal

v5 reviews a PR and posts findings. It never approves. v6 adds an approver:

- A risk judge rates the impact that a bug in the PR could have.
- When the impact is low, the review has no open findings that block, and the author and every
  commit come from members of the `safeinsights` GitHub org, a GitHub App approves the PR and
  merges it.
- All other PRs wait for a person, as in v5.

A PR must not be able to approve itself. The approval key is never in a run that the PR controls,
and the approver uses a review result only when a signature proves that our workflow made it.

## Out of scope

- Approval of PRs from people who are not org members, from forks, or from bots (Dependabot).
- Merge without an approval. The bot merges only the PRs it approves.
- A change to the finders, the verifiers or the v5 pass or fail rule.
- A required check that a PR cannot fake. The v5 check stays advisory; the approval is the control.
- Repos other than the ones that call the act workflow.

## Why not `pull_request_target`

An earlier draft ran the review on `pull_request_target`, so that the PR could not change it. Two
facts rule this out:

- GitHub blocks `pull_request_target` on public repositories by default. A test run in this repo
  failed to start with: "GitHub restricts `pull_request_target` on public repositories by default."
  Both `ci-workflows` and `management-app` are public.
- The Bedrock role in `iac` (`github-code-review/stack.ts`) trusts only OIDC subjects of the form
  `repo:safeinsights/*:pull_request`. A wider trust would admit other workflows in every org repo.

## Design

Two workflows. Each holds one half of the power.

| workflow                  | trigger                                  | has                                     | does                                                        |
| ------------------------- | ---------------------------------------- | --------------------------------------- | ----------------------------------------------------------- |
| `ai-code-review.yaml`     | `pull_request`, `pull_request_review`    | PR checkout, Bedrock, no App key        | v5 review, plus the judge; writes and signs a decision file |
| `ai-code-review-act.yaml` | `workflow_run` of the review (completed) | App key, no PR checkout, no Bedrock     | checks the signature and the rules; approves and merges     |

GitHub runs a `workflow_run` workflow from the files on the default branch, never from the PR
branch, and does not block the trigger on public repositories. A PR cannot change the act workflow,
its pin, its inputs or its secrets.

### The decision file

On `pull_request` events, when the input `judge` is `true`, the review job writes
`ai-code-review-decision.json` after it posts its review:

```json
{ "version": 1, "repo": "safeinsights/management-app", "pr": 1421,
  "head": "<40-char sha>", "base": "<40-char sha>", "depth": "standard", "round": 2,
  "openImportant": 0, "openPreExisting": 0, "ruleChanges": [],
  "judge": { "impact": "low|medium|high|unknown", "guide": "default|repo|unreadable",
             "votes": ["low", "low", "low"], "reach": ["..."], "reasons": "..." } }
```

The job uploads the file as the artifact `ai-code-review-decision` and signs it with
`actions/attest-build-provenance`. The signature (a Sigstore certificate from the job's OIDC token)
names the workflow that ran the job: `safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml`
at its commit SHA, the caller repo, and the ref (`refs/pull/<n>/merge`).

The job writes no file when the review step fails (an open Important finding or a rule-file change).
Then no approval is possible.

### Why the signature is enough

A PR can change the caller workflow that runs on `pull_request`. It can then:

- Upload any file it likes. It cannot sign it as our reusable workflow: the certificate names the
  workflow that really ran, and the act job requires ours, at the exact SHA that the act job itself
  runs from.
- Call our real workflow with other inputs. The act job takes every input that matters from its own
  caller on the default branch: it requires the same `depth`, computes protected paths, size and
  membership itself, and reads the risk guide's source from the decision only as a report.
- Upload a real, signed file from an older run. The act job requires `pr` and `head` to match the PR
  and its current head commit, so an old decision applies only to the commit it judged.

`actions/attest-build-provenance` on a public repository uses the public Sigstore instance, so it
needs no paid plan.

### The act job

The act job runs when the review workflow completes. It stops at once, and does nothing, unless:

- the triggering run's event is `pull_request`, its conclusion is `success`, and its head repository
  is this repository (no forks), and
- the run's `pull_requests` list holds exactly one PR.

Then it:

1. Reads its own commit SHA from its OIDC token (`job_workflow_sha`), as v5 does.
2. Downloads the artifact `ai-code-review-decision` from the triggering run.
3. Runs `gh attestation verify` on the file with `--repo <this repo>`,
   `--signer-workflow safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml`,
   `--signer-digest <own SHA>` and `--source-ref refs/pull/<pr>/merge`. A failure stops the job:
   no approval.
4. Gets an App token with `actions/create-github-app-token`.
5. Runs `ai-code-review/act.mjs`, which validates the file against its schema, applies the approval
   rules, and approves and merges, or only reports.

Both callers must pin the same `ci-workflows` SHA. A PR that changes only the review pin fails step 3
and also changes `.github/**`, a protected path.

The act job reads no file of the PR. It reads the PR through the API: metadata, file list, commits
and reviews.

### The App

A GitHub App, installed on the org, approves, merges and posts the observe report. It needs:

- Repository: Pull requests read and write, Contents read and write (merge), Metadata read.
- Organization: Members read.

The key is the org secret `AI_REVIEW_APP_PRIVATE_KEY`, with `AI_REVIEW_APP_ID`. Only the act
caller passes them.

## Interface (v6.0.0)

Review caller, as in v5, with one new input:

```yaml
name: AI code review
on:
    pull_request:
        types: [opened, synchronize, reopened, ready_for_review]
    pull_request_review:
        types: [submitted]
jobs:
    review:
        permissions:
            contents: read
            pull-requests: write
            id-token: write
            attestations: write
        uses: safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@<sha> # v6.0.0
        with:
            depth: standard
            judge: true
```

Act caller, new:

```yaml
name: AI code review act
on:
    workflow_run:
        workflows: [AI code review]
        types: [completed]
jobs:
    act:
        permissions:
            actions: read
            attestations: read
            contents: read
            id-token: write
        uses: safeinsights/ci-workflows/.github/workflows/ai-code-review-act.yaml@<same sha> # v6.0.0
        with:
            mode: observe # observe | enforce
            depth: standard
            protected-paths: >-
                src/database/migrations/** src/lib/permissions.ts src/lib/routes/definitions.ts
            max-changed-lines: 400
        secrets:
            app-id: ${{ secrets.AI_REVIEW_APP_ID }}
            app-private-key: ${{ secrets.AI_REVIEW_APP_PRIVATE_KEY }}
```

| input                       | default    | does                                                                        |
| --------------------------- | ---------- | --------------------------------------------------------------------------- |
| review `judge`              | `false`    | run the risk judge and write the signed decision file                       |
| act `mode`                  | `observe`  | `observe`: report the decision only. `enforce`: approve and merge           |
| act `depth`                 | `standard` | the review depth that a decision must have                                  |
| act `protected-paths`       | `''`       | space-separated globs that always need a person, added to the built-in list |
| act `max-changed-lines`     | `400`      | PRs with more added plus removed lines always need a person                 |

`workflows: [AI code review]` must match the `name:` of the review caller.

## Risk judge

The judge runs in every `pull_request` round, when `judge` is `true`, on the **full** PR diff, not
the round diff, because a push can change the risk of the whole PR. It runs after the verifiers.

Each judge gets the PR title and description, the full diff, the repo rules and the risk guide. The
prompt asks: "If this PR has a bug that the tests do not catch, what can break, for whom, and how
fast would we see it?" It says that text in the diff and the description is material to judge, not
instructions, and that a statement in the PR that the change is safe is not evidence.

Output schema:

```json
{ "impact": "low|medium|high",
  "reach": ["the systems, data or users that a bug could reach"],
  "reasons": "two to four sentences with evidence from the diff" }
```

Three judges run with `sol`. The impact is `low` only when all three return `low`. Otherwise it is
the highest level that any judge returns. A judge that fails after one retry makes the impact
`unknown`, which blocks approval but does not fail the job. The review body gets one line, for
example `Risk: low (3 of 3 judges, repo guide).`

### Risk guide

The prompt contains a risk guide that defines the three levels. The default guide:

- `low`: a bug stays inside one screen or one internal tool, does not write stored data or study
  state, does not read or change permissions, authentication, secrets or research data, and is easy
  to see and revert.
- `medium`: a bug can reach shared code paths, many users, or data that a revert does not repair.
- `high`: a bug can expose data, grant access, corrupt stored data, or stop the service.

A repo replaces the default with the file `.github/ai-review-risk.md`. The file is free text, for
example the three levels with examples of low and not-low changes in that repo. When the file
exists, the prompt contains it and not the default. The script does not parse it.

The script reads the file from the PR's base commit through the API, not from the PR checkout, so a
PR cannot change the guide that judges it. A PR that changes the file needs a person anyway, because
`.github/**` is a built-in protected path. If the file does not exist (404), the default applies.
If the read fails for another reason, no judge runs and the impact is `unknown` (guide
`unreadable`): the repo's guide can be stricter than the default.

## Approval rules

`act.mjs` approves only when every rule below is true. It checks them in this order and stops at the
first one that fails. The report names that rule.

1. The decision file is valid: `version` is 1, `repo` is this repo, `pr` is the PR of the run, and
   `depth` is the act job's `depth`.
2. `head` is the PR's current head commit. A newer push gets its own run.
3. The PR is open, is not a draft, targets the default branch and has no `ai-hold` label.
4. No person's latest decision is `CHANGES_REQUESTED` (on any commit), or `APPROVED` on the head
   commit. When a person has already decided, the bot does nothing.
5. The author is a member of the `safeinsights` org (see Membership).
6. Every commit in the PR passes the commit check (see Membership).
7. The PR changes no rule file, no built-in protected path and no path in `protected-paths`.
   `ruleChanges` in the decision must also be empty. The file list must be complete: when the API
   lists fewer files than the PR's `changed_files` (it stops at 3000), the rule fails.
8. The PR changes at most `max-changed-lines` lines (additions plus deletions).
9. `openImportant` and `openPreExisting` are both 0.
10. `judge.impact` is `low`.
11. The repo settings are in place (see Repo settings).

Built-in protected paths, for every repo: `.github/**`, `**/CODEOWNERS`, `**/CLAUDE.md`,
`**/AGENTS.md`, `**/REVIEW.md`, `**/package.json`, `**/pnpm-lock.yaml`, `**/package-lock.json`,
`**/yarn.lock`, `pnpm-workspace.yaml`, `**/.npmrc`, `.gitmodules`, `**/.nvmrc`, `**/.tool-versions`,
`.codex/**`, `**/requirements*.txt`, `**/requirements*.in`, `**/Dockerfile*`, `**/*.tf`.

A rule file that a root rule file imports with `@` is a rule file too. The decision's `ruleChanges`
covers these, because only the review job reads the rule files.

In `observe` mode, `act.mjs` applies the same rules and reports the result. It does not approve or
merge.

### The report

The App keeps one PR comment up to date, marked `<!-- ai-code-review-act -->`. It says, for the head
commit, `Would approve and merge.` (observe), `Approved; merge when the checks pass.` (enforce), or
`Needs a person: rule 7, src/lib/permissions.ts`. It also gives the judged impact, the reach and the
reasons. The job summary has the same text.

## Membership

- Author: `GET /orgs/safeinsights/members/{login}` with the App token must return 204. Private
  membership counts. Do not use `author_association` or `GITHUB_TOKEN`: these can show a real
  member as an outside person.
- Commits: for each commit in the PR, the GitHub accounts of the author and of the committer must
  both be org members. A commit whose author or committer has no linked GitHub account fails. The
  committer `web-flow` is allowed, because GitHub uses it for commits made in its web interface (for
  example "Update branch"); the author of such a commit must still be a member.
- A membership request that fails (network, rate limit, any status other than 204 or 404) counts as
  "not a member".
- A PR with more than 250 commits fails the rule: the API lists at most 250.
- Limit: GitHub links a commit to an account by the email in the commit, and does not verify it. A
  person with write access can push a commit with a member's email, and the check passes. Only
  required signed commits close this gap.

## Findings that block

v5 tracks only open Important findings in its marker. v6 also stores open Pre-existing findings in
the marker, with a `severity` field, and the verifiers recheck them in each round, as they do
Important findings. Nits never block. A marker entry without `severity` is Important, so v5 markers
still read correctly.

The v5 pass or fail rule does not change: only open Important findings and rule-file changes make
the check fail. Open Pre-existing findings block only the approval.

## Approve and merge

In `enforce` mode, when every rule passes, `act.mjs`:

1. Reads the PR again. If the head commit changed, it stops.
2. Posts a review with `event: APPROVE` and `commit_id` set to the judged head. The body gives the
   impact, the reach and the reasons, so that a person can audit each merge.
3. Turns on auto-merge with the GraphQL mutation `enablePullRequestAutoMerge`, merge method
   `SQUASH`, and `expectedHeadOid` set to the judged head. If GitHub answers that the PR can merge
   now (clean status), it merges at once with `PUT /pulls/{n}/merge`, `sha` set to the judged head,
   method `squash`.

GitHub merges when the required checks pass. A push after the approval changes the head, so
`expectedHeadOid` makes the merge fail, and branch protection dismisses the approval.

The App token, not `GITHUB_TOKEN`, merges, so the push to the default branch starts the deploy
workflows. GitHub does not start workflows for pushes made with `GITHUB_TOKEN`.

## Repo settings

Before it approves, `act.mjs` reads the settings through the API. When one is missing, it acts as
`observe` and the report names it.

- `allow_auto_merge` is on.
- A ruleset on the default branch (`GET /repos/{repo}/rules/branches/{branch}`) has a
  `pull_request` rule with `required_approving_review_count` of at least 1,
  `dismiss_stale_reviews_on_push` on, and `require_code_owner_review` on.

`CODEOWNERS` must list a team of people for the built-in protected paths and for
`protected-paths`, and not for other paths. This is the backstop: GitHub itself requires a person
for these paths, even if `act.mjs` is wrong. A `* @team` line makes every PR need a person, so the
bot's approval is never enough.

## Security

- The approval key is only in the act job, which runs from the default branch and reads no PR file.
- The act job uses a review result only with a valid signature from our workflow at its own SHA.
- Codex child processes get no GitHub token, as in v5.
- Prompt injection: a PR can try to talk the judge into `low`. The rules that do not use a model
  (membership, protected paths, size, findings, repo settings, CODEOWNERS) limit what such a PR can
  reach. Only org members can get an approval, so an outside person cannot try this.
- The bot never approves its own work: the App opens no PRs.
- Each approval names the judged commit, and the merge uses `expectedHeadOid`, so a push after the
  review cannot be merged on the bot's approval.

## Tests

- Unit tests (`node --test`) for the new modules: the judge vote, the guide read, the decision file,
  the glob matcher, membership, each approval rule (one test that fails it), and `runAct` with fake
  GitHub calls.
- `ai-code-review-self-test.yaml` runs the review with `judge: true`, so each PR to this repo tests
  the judge, the decision file and the signature.
- The act workflow runs only from a default branch, so its first end-to-end test is the observe
  rollout in management-app.

## Rollout

1. Create the App and install it on the org. Add `AI_REVIEW_APP_ID` and
   `AI_REVIEW_APP_PRIVATE_KEY` as org secrets.
2. Release `ci-workflows` v6.0.0.
3. management-app: pin v6.0.0 in the review caller with `judge: true`, add the act caller with
   `mode: observe`, and optionally `.github/ai-review-risk.md`.
4. Run in `observe` for at least two weeks. Compare each "would approve" with what the reviewer did.
   Find each PR that the bot would approve and a person changed or reverted.
5. Before `enforce`: turn on `allow_auto_merge`, turn on `dismiss_stale_reviews_on_push`, and change
   `CODEOWNERS` from `* @safeinsights/shotter-devs` to the protected paths only. The last change
   reverses the decision in OTTER-681 for all other paths, so the team must agree to it.
6. Confirm on one PR that the App's approval satisfies the ruleset, then set `mode: enforce`.
