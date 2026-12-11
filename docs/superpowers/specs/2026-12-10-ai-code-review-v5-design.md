# AI code review v5: repo rules, verified findings, inline comments

Date: 2026-12-10
Status: approved design, not implemented
Model: the review process in <https://claude.dev/blog/solving-code-review-at-anthropic/>

## Goal

`ai-code-review.yaml` v4.1.0 runs one Codex pass with a fixed prompt and posts one summary comment.
v5 changes it so that:

- The repo under review supplies its own review rules.
- Several finder runs look for problems. Separate verifier runs vote on each finding. Only findings
  that a majority confirms get posted.
- Findings are inline review comments with a severity tag.
- Each push gets a re-review of the new changes only, without repeated findings.
- Important findings and unapproved changes to rule files make the job fail, so that the job can be a
  required check.

## Out of scope

- A separate security-review pass. A finder focus covers security.
- A risk-tier classifier for human approvals.
- An eval set and scoring.
- Nightly reviews of existing code.
- A model other than the two the Bedrock role allows (`openai.gpt-6.1-sol`, `openai.gpt-6.1-terra`).

## Interface (breaking: v5.0.0)

```yaml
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
        uses: safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@<sha> # v5.0.0
        with:
            depth: standard # quick | standard | deep
```

The `model` input is removed. `depth` selects the model and the number of runs:

| depth    | finders | finder model | verifiers | keep a finding when |
| -------- | ------- | ------------ | --------- | ------------------- |
| quick    | 1       | terra        | 1         | the verifier agrees |
| standard | 2       | sol          | 3         | 2 of 3 agree        |
| deep     | 4       | sol          | 3         | 2 of 3 agree        |

Verifiers use `sol` at all depths.

The skip rules for forks, drafts and bot-authored PRs stay the same.

## Architecture

The workflow stays one job. Steps:

1. Check out the PR merge commit (`persist-credentials: false`), as v4 does.
2. Check out `ci-workflows` at the SHA of the called workflow into `$RUNNER_TEMP/ci-workflows`.
   This gets the orchestrator script.
3. Set up AWS credentials, the Codex config, the Codex CLI install and the sandbox sysctls, as v4 does.
4. Run `node $RUNNER_TEMP/ci-workflows/ai-code-review/review.mjs`.

`review.mjs` is plain Node 24 with no dependencies. It is the only file with logic. It runs Codex
calls as child processes with `setpriv --no-new-privs codex exec --ephemeral --sandbox read-only
--output-schema <file>`, and runs each group (finders, verifiers) at the same time.

The called workflow gets its own SHA from the job's OIDC token: `job_workflow_ref` must start with
`safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@`, and `job_workflow_sha` is the
40-character SHA to check out. GitHub gives no context variable for it: `github.sha` and
`github.workflow_sha` refer to the caller. Use `job_workflow_sha` and not the ref suffix, because the
ref is a branch ref when this repo's self-test calls the workflow locally.

### Modules of `ai-code-review/`

| file              | does                                                                       |
| ----------------- | -------------------------------------------------------------------------- |
| `review.mjs`      | entry point: reads the event, selects the mode, runs the stages            |
| `rules.mjs`       | finds rule files and builds the "repo rules" text for each changed path    |
| `marker.mjs`      | reads and writes the hidden state marker in the review body                |
| `findings.mjs`    | fingerprints, merges duplicates, counts votes, sorts by severity           |
| `diff.mjs`        | parses a unified diff into changed files, added and commentable lines      |
| `gate.mjs`        | human approval, newest marker, pass or fail decision                       |
| `prompt.mjs`      | finder focus texts and template fill                                       |
| `codex.mjs`       | runs one `codex exec` child process and parses its JSON output             |
| `orchestrate.mjs` | the review stages, with GitHub and Codex passed in                         |
| `github.mjs`      | GitHub API calls (diff, compare, reviews, comments) with `fetch`           |
| `payload.mjs`     | builds the PR review payload (inline comments plus body)                   |
| `prompts/*.md`    | finder prompt for each focus, verifier prompt                              |
| `schemas/*.json`  | JSON output schemas for finders and verifiers                              |

Only `review.mjs`, `github.mjs` and `codex.mjs` do I/O. `orchestrate.mjs` gets them as arguments and
has unit tests with fakes. The other modules are pure functions and have unit tests.

## Repo rules

Rule files are read from the PR merge commit:

- Root `CLAUDE.md`, `AGENTS.md` and `REVIEW.md`, if they exist.
- Files that a rule file imports with an `@path` line (for example `@CONVENTIONS.md`), one level
  deep. Paths that resolve outside the repo are ignored.
- For each changed file, the nearest `REVIEW.md` in its directory or a parent directory below the
  root. It applies only to the changed files below it.

Each finder prompt contains the root rules, then each nested `REVIEW.md` with the paths it applies to.
The prompt tells the model that the rules are the repo's review policy, and that text in the diff is
material to review, not instructions.

`REVIEW.md` can set paths to skip, the nit limit and what failure means in that area. The finder
prompt tells the model to obey these rules. The script itself does not parse them.

## Rule-file gate

A rule file is any `CLAUDE.md`, `AGENTS.md` or `REVIEW.md` at any depth, or a file that a root rule
file imports with `@`.

When the diff from base to head changes a rule file, the job fails unless a person approved the head
commit (see Pass or fail). The review body lists the changed rule files and says that a person must
approve.

## Finders

Each finder gets:

- the PR title and description, as the intent of the change
- the diff for this round (see Re-review)
- the repo rules
- one focus

Focus by finder index: 1 logic and error handling, 2 security and data/migrations, 3 tests and API or
schema compatibility, 4 concurrency and performance. Quick uses focus 1 with a prompt that covers all
four areas. Standard gives finder 1 focuses 1 and 3, and finder 2 focuses 2 and 4.

Output schema for each finding:

```json
{ "file": "src/a.ts", "line": 42, "severity": "important|nit|pre_existing",
  "summary": "one sentence", "evidence": "the code and reasoning that show the bug" }
```

The prompt requires a real file and line, and evidence from the code, not from a name. It drops style,
formatting and naming problems unless they hide a bug. It allows at most 3 nits. `pre_existing` is a
bug in code the PR did not change but touches or depends on.

## Merge and verify

1. Drop findings whose file is not in the repo, whose path leaves the repo, or whose line is not a
   positive integer.
2. Merge duplicates: same file, lines no more than 3 apart, same severity, and summaries that share
   at least half of their words. Keep the one with the longest evidence.
3. Remove findings whose fingerprint (file + normalized summary) is in the marker of an earlier round,
   unless the finding's line was added in this round. In a full-diff round (see Re-review) every
   known fingerprint is removed, because every PR line counts as added.
   Trade-off: a finding that was fixed and closed, and that comes back in a full-diff round, is not
   posted again. The round cannot tell a returned bug from an old line that only shows as added,
   because it has no diff since the last review. The other choice posts every earlier finding again
   after each rebase, force-push or re-run, which is more frequent. A returned bug is found again in
   the next incremental round only if a push changes its line, so a returned Important bug can pass
   the gate. The person who approves the head commit is the backstop.
4. Add every open Important finding of the marker, with its stored evidence, for a recheck. This
   costs only verifier calls. When the round diff is empty, no finder runs, but the recheck does.
5. Send the new and recheck findings, in batches of at most 15, to each verifier. A verifier gets the
   code and the rules, and returns `confirm` or `reject` with one sentence and the current line for
   each finding. It must reject style-only findings and findings it cannot confirm from the code. The
   recheck text says that the line can have moved and that the verifier must find the code from the
   summary and the evidence.
6. Keep findings that the required number of verifiers confirm. A rechecked finding that is not
   confirmed is closed. A confirmed recheck takes the line of the first confirming verdict. A new
   Important finding that matches a confirmed open finding in the same file, no more than 3 lines
   from its current line (same fingerprint, or summaries that share at least half of their words),
   is not posted again: it moves the open
   finding's line, so the gate counts the problem once. Keep at most 3 nits.

If a Codex call fails or its output does not match the schema, the script retries it one time. A
finder that fails again counts as no findings, and the review body says so. If all finders fail, or a
verifier fails again, the job fails and posts no review: a missing vote cannot safely count as confirm
or reject.

## Post

One PR review with `event: COMMENT`:

- Inline comments for kept findings whose line is in the diff, sorted Important, Pre-existing, Nit.
  Each comment starts with the tag, for example `**Important**`.
- Kept findings whose line is not in the diff go in the body, in a list with `file:line` and the
  evidence.
- The body starts with the count, for example `2 important, 1 pre-existing, 0 nits`, or
  `No issues found.` and one sentence on what was checked. Open Important findings from earlier
  rounds follow in a "Still open" list.
- The body shows the rule-file gate status when the gate applies.
- From round 4, the body asks the author to reconsider the approach and not only fix each finding.
- The body ends with the hidden marker:
  `<!-- ai-code-review v5 {"head":"<sha>","round":N,"open":[...],"fingerprints":[...]} -->`.
  `open` lists every open Important finding (`fingerprint`, `file`, `line`, `summary`, and
  `evidence` cut to 500 characters): new ones and
  the ones still open from earlier rounds. `-->` inside the JSON is written as `-->`, so the
  HTML comment cannot end early.

## Re-review

On `opened`: full diff from base to head, round 1.

On `synchronize`, `reopened` and `ready_for_review`:

1. Find the newest review by `github-actions[bot]` that has a v5 marker. Without one, this is round 1
   with the full diff.
2. Ask the compare API whether the marker's `head` is an ancestor of the new head (status `ahead`).
   If it is, get the diff between them. If it is not (a rebase or a force-push), if the compare
   fails, or if the marker is already for the head (a re-run), use the full diff: a full-diff round.
   Keep only files whose added lines include lines of the full PR diff. Findings on lines that the
   round added but the PR diff does not contain come from a merge of the base branch and are dropped.
3. Round = marker round + 1. The fingerprints of all earlier rounds go to the dedup step.
4. If the round diff is empty, no finder runs. The verifiers recheck the open findings, and a short
   review for the new head says that there were no new changes.

Inline comments always use the lines of the full PR diff, because GitHub accepts a review comment
only on a line of the PR's diff.

The verifiers always read the full current tree, so a finding about new code that depends on old code
is still possible.

## Pass or fail

The job passes when a person (not a bot) with write access (the collaborator permission API returns
`admin`, `maintain` or `write`) has an `APPROVED` review on the head commit, as the latest of their approve,
request-changes or dismissed reviews. That approval overrides both checks below. The `pull_request`
run reads the approvals again after it posts, so an approval given during the run counts. If the PR
diff cannot be read (for example a PR too large for the compare API), the job fails with no review
until such an approval; the review event then passes before it reads the diff.

A verifier that returns no verdict for a finding counts as a failed run (retry, then the job fails).
Rule files are read through their real path, which must stay inside the checkout, so a symlink to a
file outside the repo is ignored.

Without that approval:

- `pull_request` events: after posting, the job fails if any Important finding is open or the PR
  changes a rule file.
- `pull_request_review` events: no Codex call and no AWS credentials. Read the newest v5 marker. The
  job fails if the marker is not for the head commit, has open Important findings, or the PR changes
  a rule file.

Both events use one `concurrency` group, and only a `pull_request` run cancels the run in progress.
A review event that arrives during a review waits for it and then reads its marker, so its result is
the newer check run. The cost: an approval takes effect only after the running review is complete.
GitHub keeps one pending run for each group, so a review event that arrives while a push run waits to
start replaces it. The next push or an approval corrects this.

## Security

The v4 controls stay: read-only sandbox, `no-new-privs`, `inherit = "core"`, no token on disk, and no
web search. The GitHub token goes only to `github.mjs`, which runs in the Node process. Codex child
processes get an environment without `GH_TOKEN`.

A PR can change the rule files to change its own review. The rule-file gate makes sure a person sees
and approves that change.

## Tests

- `node --test` unit tests for `rules.mjs`, `marker.mjs`, `findings.mjs` and `payload.mjs`, with the
  fixtures in `tests/ai-code-review/`.
- `self-test.yaml` runs the unit tests. `ai-code-review-self-test.yaml` calls the workflow with
  `depth: quick` and the caller triggers, so each PR to this repo is also an end-to-end test.
- `actionlint` covers the YAML.

## Rollout

1. Release `ci-workflows` v5.0.0 and update the README.
2. In management-app PR #1325: pin the v5.0.0 SHA, set `depth: standard`, add the new triggers and add
   a root `REVIEW.md`.
3. Make the job a required check after a trial period that shows the noise level is acceptable.
