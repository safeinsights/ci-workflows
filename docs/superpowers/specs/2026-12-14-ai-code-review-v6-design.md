# AI code review v6: a required check that passes low-risk PRs

Date: 2026-12-14, revised 2026-12-15
Status: draft design. Revision 2 replaces the GitHub App and the signed decision file with a required
workflow.
Builds on: `2026-12-10-ai-code-review-v5-design.md`

## Goal

v5 reviews a PR and posts findings. Each PR still needs a person's approval. v6 makes the review a
check that GitHub requires, and that check can stand in for the approval:

- A risk judge rates the impact that a bug in the PR could have.
- The check passes without a person when the impact is low, the review has no open findings that
  block, the author and every commit come from people with write access to the repo, and the PR
  changes no protected path.
- In all other cases the check fails until a person approves the head commit.
- The default branch requires the check and 0 approvals. The author merges, or turns on auto-merge.

A PR must not be able to pass the check by changing it. The check runs from `ci-workflows` at a
pinned commit, and it trusts nothing that another workflow can write.

## Out of scope

- A pass without a person for PRs from people without write access to the repo, from forks, or from
  bots (Dependabot).
- A bot that approves or merges. The author merges.
- A change to the finders, the verifiers or the v5 pass or fail rule in observe mode.

## Why a required workflow

Revision 1 used a GitHub App that approved and merged, a signed decision file, and a second workflow
on `workflow_run`. A required workflow does the same job with less:

- An org ruleset with the rule "Require workflows to pass before merging" runs a workflow file from
  another repo at a set commit. A PR cannot change that file.
- A test on 2026-12-14 confirmed that the rule works on our Team plan. The run got event
  `pull_request`, ref `refs/pull/<n>/merge`, and the target repo's normal OIDC subject
  (`repo:safeinsights@<org id>/<repo>@<repo id>:pull_request`). The Bedrock trust in `iac`
  (`github-code-review/stack.ts`) accepts both subject forms. `job_workflow_ref` named the file at the
  ruleset's ref, not a file from the PR.
- The run uses the target repo's `GITHUB_TOKEN`. No App, no secret, no signature.
- On the Team plan a ruleset has no working `evaluate` mode. An `active` rule blocks merges at once.

`pull_request_target` is not an option: GitHub blocks it on public repositories by default, and both
`ci-workflows` and `management-app` are public.

## Modes

The same workflow file, `ai-code-review.yaml`, runs in two modes:

| mode      | how it runs                                                 | check result                     |
| --------- | ----------------------------------------------------------- | -------------------------------- |
| `observe` | a caller in the repo uses it with `workflow_call`, as in v5 | the v5 rule; reports the verdict |
| `enforce` | every other run, such as an org ruleset that requires it    | the v6 rule below                |

The mode is `observe` only when the run has both signs of `workflow_call`: the `depth` input (a
`workflow_call` run always has it from its default; a ruleset run has no inputs) and a
`github.workflow_ref` that does not name the `ci-workflows` file. A PR cannot change
`workflow_ref`. Every other run is `enforce`, so a wrong guess fails safe. The run logs
`MODE=enforce` or `MODE=observe`.

In `observe` the caller is in the PR's repo, so a PR can change it. The check is advisory, as in v5.
The review body says what `enforce` would do: its heading is `AI review: would be approved`,
`AI review: would need changes` or `AI review: would need a person`, with the reason.

In `enforce` the workflow runs from its own `on: pull_request` trigger. A ruleset ignores `types`
and starts the workflow only for `opened`, `synchronize` and `reopened`, so no run starts when a
draft is marked ready. It has no `pull_request_review` trigger (see Approval by a person).

The concurrency group includes `github.workflow_ref`, so a ruleset run and a repo's own
`workflow_call` caller do not cancel each other.

## Settings

A repo puts its settings in `.github/ai-review.json`:

```json
{ "depth": "standard",
  "protectedPaths": ["src/database/migrations/**", "src/lib/permissions.ts"],
  "maxChangedLines": 1500 }
```

The script reads the file from the PR's base commit through the API, so a PR cannot change the
settings that judge it. If the file does not exist (404), the defaults apply: `depth` from the
`workflow_call` input or `standard`, no extra protected paths, 400 lines. If the read fails for
another reason, or the file is not valid, the check fails with the reason.

The risk guide `.github/ai-review-risk.md` is read the same way (see Risk guide).

## The check in enforce mode

The job never skips. GitHub counts a skipped required job as a pass, so every way out of the job
must be a pass or a failure that the rules below give.

1. **Approval by a person.** The first step reads the reviews with `GITHUB_TOKEN`. When a person
   with write access approved the head commit, the check passes and no other step runs. This step
   needs no OIDC token, so it works for forks and Dependabot. In `observe` this step runs only for
   a `pull_request_review` event, as in v5.
2. **PRs that always need a person.** A fork PR or a bot author fails the check with the reason.
   A draft gets the full review, because no run starts when it is marked ready. GitHub does not
   merge a draft, so its result is safe. The cost: each push to a draft starts a full review. In
   `observe` a draft is skipped, as in v5.
3. **The review.** As in v5, with the changes in "Trust in enforce mode". Before the review checks
   out its own scripts into `.ai-code-review-tooling`, it fails if the PR checkout already has that
   path: the checkout would follow a symlink there and delete PR files.
4. **The gate.** The check passes only when every rule below is true. The script checks them in
   this order and reports the first one that fails. If the judge or the gate cannot read what it
   needs (an API error), the review is still posted and the check fails with the reason. In
   `observe` the review says that the verdict is not available and keeps the v5 result.
   1. The PR targets the default branch.
   2. The author has write access to the repo (see Membership).
   3. Every commit passes the commit check (see Membership).
   4. The file and commit lists are for the reviewed head: the last listed commit is the head that
      was reviewed, and the API lists as many files as the PR's `changed_files` (the list stops at
      3000).
   5. The PR changes no rule file, no built-in protected path, and no path in `protectedPaths`.
      Renamed files count with their old path too.
   6. The PR changes at most `maxChangedLines` lines (additions plus deletions). The default is
      1500 since v6.2.0 (before: 400), and medium risk has no smaller limit of its own.
   7. Every finder run completed, and 0 open Important and 0 open Pre-existing findings. A failed
      finder reviewed nothing, so its empty list is no proof. A finding on a file that the PR
      deletes counts.
   8. The judged impact is `low`.

Built-in protected paths, for every repo: `.github/**`, `**/CODEOWNERS`, `**/CLAUDE.md`,
`**/AGENTS.md`, `**/AGENTS.override.md`, `**/REVIEW.md`, `**/package.json`, `**/pnpm-lock.yaml`, `**/package-lock.json`,
`**/yarn.lock`, `**/bun.lock`, `**/bun.lockb`, `**/.yarnrc*`, `**/.pnpmfile.*`, `pnpm-workspace.yaml`,
`**/.npmrc`, `.gitmodules`, `**/.nvmrc`, `**/.tool-versions`, `.codex/**`, `**/requirements*.txt`,
`**/requirements*.in`, `**/pyproject.toml`, `**/uv.lock`, `**/poetry.lock`, `**/Pipfile`,
`**/Pipfile.lock`, `**/Dockerfile*`, `**/docker-compose*.y*ml`, `**/compose*.y*ml`, `**/*.tf`.
A `*` or `**` also matches a newline in a path.

A rule file that a root rule file imports with `@` is a rule file too. If a rule file is a symlink or
is in a symlinked folder, the file that the symlinks lead to and each symlink on the way are rule
files too. This is also true when the PR deletes that file, so the rule file's link is dangling.

The review body starts with the result (since v6.2.0): the heading `AI review: approved`,
`AI review: changes needed` (open findings, or a medium-risk PR with no tests: the author fixes
them and pushes, and a person's approval is the way around a wrong finding) or
`AI review: a person must approve this PR`, then the reason and the next step. The findings come
next, then the judged impact, the reach (at most 5 items, as a list) and the reasons (at most 800
characters, in a collapsed section), so that a person can audit each merge. A small footer gives
the round, the depth and the number of the rule that failed.

### Approval by a person

The required workflow has no `pull_request_review` trigger. A failed check does not change when a
person approves. The person (or the author) re-runs the failed check, and step 1 passes it. A re-run
uses the same pinned file. A rerun of a check that already passed needs nothing.

This keeps the check simple: a review event cannot turn a passing check into a failing one, and the
check does not depend on state that another workflow can write.

Limit: for the same reason, a dismissed approval or a later request for changes does not change a
check that passed on the approval. With 0 required approvals the PR stays mergeable. The person who
dismisses the approval must re-run the check; step 1 then finds no approval and the gate decides.

### Trust in enforce mode

v5 keeps state between rounds in a marker in its own review: the last reviewed head, the open
findings and the fingerprints of posted findings. Any workflow in the repo can post a review as
`github-actions[bot]`, so another PR's workflow could post a false marker. In `enforce` the gate
must not depend on the marker:

- Each round reviews the full PR diff, not the diff since the last round.
- All findings go to the verifiers. The gate counts the verified Important and Pre-existing findings
  of this round only. The marker's open list is not used.
- The marker's fingerprints only stop a finding from being posted again as an inline comment. A false
  marker can hide a comment, but it cannot change the result.
- The judges read only the PR and the base commit.

`observe` keeps the v5 behaviour: incremental rounds, and open findings carried in the marker.

## Risk judge

The judge runs in every `pull_request` round on the **full** PR diff, when the review has no open
blocking finding and no rule-file change. It runs after the verifiers. In `observe` it runs only
when the caller sets `judge: true`.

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
`unknown`, which fails the gate. The review body gets a `Risk` section, for example
`All 3 judges rated this PR as low risk. They used this repo's risk guide.`

### Risk guide

The prompt contains a risk guide that defines the three levels. The default guide:

- `low`: a bug stays inside one screen or one internal tool, does not write stored data or study
  state, does not read or change permissions, authentication, secrets or research data, and is easy
  to see and revert.
- `medium`: a bug can reach shared code paths or many users, but people see it fast and a revert
  repairs it fully. A database migration is medium when it loses or rewrites no stored data and the
  code before the PR still works with the new schema (for example, it adds a table or a nullable
  column).
- `high`: a bug can expose data, grant access, change permissions, authentication or secrets, have
  an effect outside the system, stop the service, or have any other effect that a revert does not
  repair. A migration is high when it loses or rewrites stored data in a way that cannot be
  restored, or when the code before the PR cannot run on the new schema. Down migrations do not run
  in production, so they do not count as a repair.

The exact text is `DEFAULT_GUIDE` in `ai-code-review/guide.mjs`.

A repo replaces the default with `.github/ai-review-risk.md`, read from the base commit. The file is
free text. If it does not exist (404), the default applies. If the read fails for another reason,
no judge runs and the impact is `unknown` (guide `unreadable`).

## Membership

`GITHUB_TOKEN` cannot see private org membership, and there is no App. Since v6.2.0 the check uses
write access to the repo, which the token can read, so no member has to make their membership
public. An outside collaborator with write access passes too:

- Author: `GET /repos/{repo}/collaborators/{login}/permission` returns `write`, `maintain` or `admin`.
- Commits: for each commit, the GitHub accounts of the author and the committer must both have write
  access. A commit with no linked account fails. The committer `web-flow` is allowed (GitHub's web
  interface); the author of such a commit must still have write access.
- A request that fails (network, rate limit, a status other than 200 or 404) counts as "no write
  access".
- A PR with 250 or more commits fails: the API lists at most 250.
- Limit: GitHub links a commit to an account by the email in the commit, and does not verify it. A
  person with write access can push a commit with a member's email. Only required signed commits
  close this gap.

Fork PRs already fail in step 2, so only people with write access reach the membership rule.

## Findings that block

v6 stores open Pre-existing findings in the marker too, with a `severity` field. Nits never block. A
marker entry without `severity` is Important, so v5 markers read correctly. In `observe` the v5 pass
or fail rule does not change: only open Important findings and rule-file changes fail the check.

## Repo settings

For `enforce`, the default branch needs:

- An org ruleset that requires `safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml`,
  pinned to a commit SHA of a release.
- Required approvals set to 0, so the check is the gate.
- `CODEOWNERS` that lists people only for paths that must always have a person. Before rollout,
  confirm that `require_code_owner_review` still works with 0 required approvals; if it does not,
  the gate's protected paths are the only control for those paths.
- The repo's own v5 caller removed, so the review runs once.
- Optional: `allow_auto_merge` on, so the author can turn on auto-merge before the check ends.

## Security

- The required file runs from `ci-workflows` at a pinned SHA. A PR cannot change it, its settings,
  its risk guide or its trigger.
- The gate reads nothing that another workflow can write: the marker only hides repeat comments.
- Codex child processes get no GitHub token, as in v5.
- Codex runs with `project_doc_max_bytes=0`, so it does not read `AGENTS.md` or `AGENTS.override.md`
  from the PR checkout as instructions. The prompt carries the rules from the rule files.
- Prompt injection: a PR can try to talk the judge into `low`. The rules that do not use a model
  (membership, protected paths, size, findings) limit what such a PR can reach.
- A member can re-run the check until the judges vote `low`. Each run costs model calls, and the
  review body of each run stays on the PR for audit.
- Each push starts a new check for the new head, so a push after the check cannot merge on the old
  result.

## Tests

- Unit tests (`node --test`): settings read, mode, the gate rules (one test that fails each),
  membership with write access, the enforce-mode review (full diff, no marker trust), and the
  judge.
- `ai-code-review.yaml` runs on this repo's own PRs in `enforce` mode, with `.github/ai-review.json`
  set to `quick`. This replaces `ai-code-review-self-test.yaml`.

## Rollout

1. Release `ci-workflows` v6.0.0.
2. management-app: pin v6.0.0 in the review caller with `judge: true` (observe). Add
   `.github/ai-review.json` and optionally `.github/ai-review-risk.md`.
3. Run in `observe` for at least two weeks. Compare each "Would pass without a person" with what
   the reviewer did.
4. Confirm the open questions on a test repo: `require_code_owner_review` with 0 approvals, a
   re-run after an approval, and that the ruleset run logs `MODE=enforce`.
5. Before `enforce`: change `CODEOWNERS` from `* @safeinsights/shotter-devs` to the protected paths
   only. This reverses OTTER-681, so the team must agree.
6. Add the org ruleset (required workflow, management-app only), set required approvals to 0, and
   remove the repo's v5 caller, in one change window.
