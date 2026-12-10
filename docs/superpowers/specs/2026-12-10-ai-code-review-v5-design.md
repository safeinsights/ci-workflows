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

The called workflow gets its own SHA from the `job_workflow_ref` claim of the job's OIDC token
(`safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@<sha>`). GitHub gives no context
variable for it: `github.sha` and `github.workflow_sha` refer to the caller. The step fails if the
claim does not name `safeinsights/ci-workflows` with a 40-character SHA. The plan starts with a check
that the claim has this form for a caller that pins a SHA.

### Modules of `ai-code-review/`

| file              | does                                                                       |
| ----------------- | -------------------------------------------------------------------------- |
| `review.mjs`      | entry point: reads the event, selects the mode, runs the stages            |
| `rules.mjs`       | finds rule files and builds the "repo rules" text for each changed path    |
| `marker.mjs`      | reads and writes the hidden state marker in the review body                |
| `findings.mjs`    | fingerprints, merges duplicates, counts votes, sorts by severity           |
| `github.mjs`      | GitHub API calls (diff, compare, reviews, comments) with `fetch`           |
| `payload.mjs`     | builds the PR review payload (inline comments plus body)                   |
| `prompts/*.md`    | finder prompt for each focus, verifier prompt                              |
| `schemas/*.json`  | JSON output schemas for finders and verifiers                              |

Only `review.mjs` and `github.mjs` do I/O. The other modules are pure functions and have unit tests.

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

When the diff from base to head changes a rule file, the job fails unless the PR has an `APPROVED`
review from a user whose type is not `Bot`, with `commit_id` equal to the head SHA. The review body
lists the changed rule files and says that a person must approve.

## Finders

Each finder gets:

- the PR title and description, as the intent of the change
- the diff for this round (see Re-review)
- the repo rules
- one focus

Focus by finder index: 1 logic and error handling, 2 security and data/migrations, 3 tests and API or
schema compatibility, 4 concurrency and performance. Quick uses focus 1 with a prompt that covers all
four areas.

Output schema for each finding:

```json
{ "file": "src/a.ts", "line": 42, "severity": "important|nit|pre_existing",
  "summary": "one sentence", "evidence": "the code and reasoning that show the bug" }
```

The prompt requires a real file and line, and evidence from the code, not from a name. It drops style,
formatting and naming problems unless they hide a bug. It allows at most 3 nits. `pre_existing` is a
bug in code the PR did not change but touches or depends on.

## Merge and verify

1. Merge duplicates: same file, lines no more than 3 apart, same severity. Keep the one with the
   longest evidence.
2. Remove findings whose fingerprint (file + normalized summary) is in the marker of an earlier round,
   unless the finding's line changed in this round.
3. Send all remaining findings, in batches of at most 15, to each verifier. A verifier gets the code
   and the rules, and returns `confirm` or `reject` with one sentence for each finding. It must reject
   style-only findings and findings it cannot confirm from the code.
4. Keep findings that the required number of verifiers confirm.

If a Codex call fails or its output does not match the schema, the script retries it one time. If it
fails again, that run counts as no findings (finder) or as rejecting all findings (verifier), and the
review body says so. If all finders fail, the job fails.

## Post

One PR review with `event: COMMENT`:

- Inline comments for kept findings whose line is in the diff, sorted Important, Pre-existing, Nit.
  Each comment starts with the tag, for example `**Important**`.
- Kept findings whose line is not in the diff go in the body, in a list with `file:line`.
- The body starts with the count, for example `2 important, 1 pre-existing, 0 nits`, or
  `No issues found.` and one sentence on what was checked.
- The body shows the rule-file gate status when the gate applies.
- From round 4, the body asks the author to reconsider the approach and not only fix each finding.
- The body ends with the hidden marker:
  `<!-- ai-code-review v5 {"head":"<sha>","round":N,"important":K,"fingerprints":[...]} -->`.

## Re-review

On `opened`, `reopened` and `ready_for_review`: full diff from base to head, round 1.

On `synchronize`:

1. Find the newest review by `github-actions[bot]` that has a v5 marker.
2. Get the diff from the marker's `head` to the new head with the compare API. If that fails (for
   example after a force-push), use the full diff.
3. Round = marker round + 1. The fingerprints of all earlier rounds go to the dedup step.

The verifiers always read the full current tree, so a finding about new code that depends on old code
is still possible.

## Pass or fail

- `pull_request` events: after posting, the job fails if the review kept any Important finding or the
  rule-file gate is not met.
- `pull_request_review` events: no Codex call. Read the newest v5 marker. The job fails if the marker
  has `important > 0` or the gate is not met for the current head. If no marker exists for the current
  head (a review is still running), the job passes and leaves the result to that run.

The `concurrency` group stays, so a new push cancels the review that is in progress.

## Security

The v4 controls stay: read-only sandbox, `no-new-privs`, `inherit = "core"`, no token on disk, and no
web search. The GitHub token goes only to `github.mjs`, which runs in the Node process. Codex child
processes get an environment without `GH_TOKEN`.

A PR can change the rule files to change its own review. The rule-file gate makes sure a person sees
and approves that change.

## Tests

- `node --test` unit tests for `rules.mjs`, `marker.mjs`, `findings.mjs` and `payload.mjs`, with the
  fixtures in `tests/ai-code-review/`.
- `self-test.yaml` runs the unit tests and keeps its `ai-code-review` job (with `depth: quick`), so
  each PR to this repo is also an end-to-end test.
- `actionlint` covers the YAML.

## Rollout

1. Release `ci-workflows` v5.0.0 and update the README.
2. In management-app PR #1325: pin the v5.0.0 SHA, set `depth: standard`, add the new triggers and add
   a root `REVIEW.md`.
3. Make the job a required check after a trial period that shows the noise level is acceptable.
