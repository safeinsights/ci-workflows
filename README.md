# ci-workflows

Shared GitHub Actions workflows for SafeInsights repos. They replace the Jenkins shared library
(SHRMP-343).

| Workflow | What it does |
|---|---|
| [`harbor-image.yaml`](.github/workflows/harbor-image.yaml) | Builds and Trivy-scans a Docker image on every run; on `main`, pushes it to Harbor and signs it |
| [`trivy-fs.yaml`](.github/workflows/trivy-fs.yaml) | Scans the repo for committed secrets (fails) and misconfigurations (reported) |
| [`semgrep.yaml`](.github/workflows/semgrep.yaml) | Static analysis (SAST) with Semgrep CE: SafeInsights rules plus registry packs, annotates findings, keeps one PR comment current, fails on ERROR |
| [`sonarqube.yaml`](.github/workflows/sonarqube.yaml) | Runs a SonarQube scan, optionally with a coverage artifact from another job |
| [`ai-code-review.yaml`](.github/workflows/ai-code-review.yaml) | Reviews a pull request with OpenAI Codex (GPT-6.2 Sol and GPT-6.1 Terra on Amazon Bedrock) against the repo's own CLAUDE.md, AGENTS.md and REVIEW.md: parallel finders, a verifier vote, inline comments; fails on open Important findings and on rule-file changes until a person approves; can run as an org-required check that passes low-risk PRs without a person |
| [`jira-ready-pr.yaml`](.github/workflows/jira-ready-pr.yaml) | Sends the Jira card keys of a ready (non-draft) PR to a Jira Automation webhook, which moves the cards to Code Review |

One composite action is meant for callers too:

| Action | What it does |
|---|---|
| [`invisible-unicode`](.github/actions/invisible-unicode) | Fails on invisible and bidirectional Unicode characters in the contents and names of every tracked file |

## Access

This repo is **public** so that the org's public repos (e.g. management-app) can call
`ai-code-review.yaml`: a public repo cannot call a reusable workflow that lives in a private one.
Nothing secret is stored here, because callers pass their own secrets in.

## Versioning

Pin callers to a full commit SHA, with the release tag as a comment, and let Dependabot
propose updates:

```yaml
uses: safeinsights/ci-workflows/.github/workflows/harbor-image.yaml@<commit sha> # v4.0.0
```

Release by tagging `main` with a semver tag (`v1.0.0`, ...). A change to the inputs that would
break existing callers needs a new major version.

### Migrating from v1 to v2

v2.0.0 adds security gates to `harbor-image.yaml` that can fail builds which passed on v1:

- **Image scan:** every build is scanned with Trivy, and fixable `CRITICAL` vulnerabilities fail it
  before anything is pushed. Fix them (e.g. `apt-get upgrade` in the Dockerfile), accept specific ones
  with a `trivyignores` file, or change the threshold with `fail-on-severity`.
- **Signing:** pushes are signed with cosign. Add the `COSIGN_PRIVATE_KEY` and `COSIGN_PASSWORD`
  repo secrets and pass them in `secrets:`. A push without the key now fails up front.
- **Single platform:** `platforms` must name one platform (the scanned image is the pushed image).
- **New workflows:** `trivy-fs.yaml` (repo scan) and `semgrep.yaml` (static analysis; called
  `opengrep.yaml` in v2) are opt-in.

### Migrating from v2 to v3

v3.0.0 replaces Opengrep with Semgrep Community Edition and renames the workflow:

- `uses: .../opengrep.yaml@…` becomes `uses: .../semgrep.yaml@…`. The inputs (`registry-configs`,
  `exclude`, `fail-on`) and the `pull-requests: write` requirement are unchanged.
- The default registry packs grow from `p/python p/dockerfile` to
  `p/ci p/secrets p/python p/dockerfile p/github-actions p/javascript p/typescript`, so a repo that
  passed on v2 can gain findings. Pass `registry-configs` explicitly to keep the old set.
- A `.semgrepignore` in the caller's repo is now honoured. It replaces Semgrep's built-in ignore
  list (`.git`, `node_modules`, …), so restate those entries in it.
- Existing `# nosemgrep: <rule-id>` suppressions work unchanged.

### Migrating from v3 to v4

v4.0.0 moves the Harbor and cosign secrets out of pull requests' reach:

- `harbor-image.yaml` has a new required input, `environment`, and runs as two jobs: `build` (PRs,
  no secrets) and `push` (`main` only, inside that environment). A caller that gated on the job
  name `build` now sees `build` on PRs and `push` on `main`.
- Create the environment with a `main`-only deployment branch policy and move the four secrets
  into it; see "Setting up a caller". Until the secrets are moved, the `push` job fails its secret
  check and nothing is pushed.
- **Two scans are added** (both were in mars-university's own pipeline): the image scan also
  looks for secrets in layers, and `trivy-fs.yaml` also scans dependency manifests and lockfiles,
  failing on fixable CRITICAL vulnerabilities (`fail-on-severity`). A repo that passed on v3 can
  gain findings; `trivyignores` accepts specific ones.

### Migrating from v5 to v6

v6.0.0 changes `ai-code-review.yaml`:

- The review keeps Pre-existing findings open and rechecks them in each round. In observe mode they
  do not fail the check.
- New input `judge` (default `false`): three judges rate the risk, and the review says what enforce
  mode would do.
- A repo can add `.github/ai-review.json` and `.github/ai-review-risk.md`. Both are read from the
  PR's base commit.
- The workflow can be an org-required workflow (enforce mode). See "Enforce mode" below.

### Migrating from v4 to v5

v5.0.0 changes `ai-code-review.yaml` only:

- The `model` input is removed. Use `depth: quick | standard | deep` (default `standard`).
- The review is a PR review with inline comments, not one issue comment. The v4 comment is left as it is.
- The job now **fails** while an Important finding is open, or while the PR changes a rule file
  (`CLAUDE.md`, `AGENTS.md`, `REVIEW.md`, or a file a root rule file imports with `@`). An approval
  from a person on the head commit makes it pass.
- Add `synchronize` to the `pull_request` types and add the `pull_request_review: [submitted]` trigger,
  so pushes get a re-review and an approval updates the check. See "Setting up a caller".

## `harbor-image.yaml`

Every run builds the image and scans it with Trivy for vulnerabilities and for secrets baked into
a layer. Fixable HIGH and CRITICAL findings are listed in the job summary. Fixable findings at
`fail-on-severity` fail the job before anything is pushed. Two jobs share those steps:

- `build` runs on pull requests and on branches other than `main`. It holds no secret.
- `push` runs only when `push` is true (the default), the event is not a pull request, and the ref
  is `main`. It runs inside the caller's `environment`, builds and scans again, pushes, then signs
  the pushed digest with cosign and verifies the signature. The image that was scanned in this job
  is the image that is pushed and signed.

The split is what keeps the secrets off pull requests: a PR can edit the caller's workflow, but a
job it adds cannot enter an environment whose deployment branch policy allows `main` only. That
holds only while the secrets exist nowhere else. A repository secret of the same name still reaches
PR runs, and the `push` job cannot tell which copy it got, so step 2 below deletes them.

| Input | Default | Notes |
|---|---|---|
| `image` | required | e.g. `harbor.safeinsights.org/openstax/r-base` |
| `tag` | required | Template: `{date}` (UTC `YYYY-MM-DD`), `{sha}`, `{sha8}`, e.g. `4.5.1-{date}-{sha8}` |
| `environment` | required | GitHub environment in the caller's repo that holds the four secrets below; see "Setting up a caller" |
| `context` | `.` | Build context in the caller's repo |
| `file` | `<context>/Dockerfile` | |
| `platforms` | `linux/amd64` | One platform only; the image is loaded locally so the scanned image is the pushed one. BuildKit provenance is not attached for the same reason |
| `push` | `true` | `false` never pushes |
| `fail-on-severity` | `CRITICAL` | e.g. `HIGH,CRITICAL` to be stricter |
| `trivyignores` | none | Path to a `.trivyignore.yaml` in the caller's repo, for accepted findings |
| `timeout-minutes` | `90` | |

Secrets (all needed only when pushing): `HARBOR_USERNAME`, `HARBOR_TOKEN`, `COSIGN_PRIVATE_KEY`,
`COSIGN_PASSWORD`. The caller passes them by name as usual; GitHub resolves them from the
environment named in `environment`. A missing `HARBOR_USERNAME`, `HARBOR_TOKEN` or
`COSIGN_PRIVATE_KEY` fails the `push` job before it builds, so an unsigned image never reaches
Harbor. Outputs: `image-ref`, `digest`.

### Setting up a caller

1. In the calling repo, create an environment (the examples use `harbor`) with **Deployment
   branches and tags → Selected branches and tags → `main`**, or fix an existing one: check that
   its policy is exactly that before moving any secret into it. "No restriction" admits pull
   requests, and "Protected branches only" admits every protected branch. Create it before the
   first run on `main`: a job that names a missing environment creates it with no branch policy.
2. Add the four secrets to that environment, not as repository secrets, and remove any repository
   secrets of the same name. A secret that exists only in the environment is empty on a pull
   request, which is the point. (SafeInsights uses no org secrets.)
3. Pass `environment: harbor` in `with:`.

### Signing key

Images are signed with an org key pair, and the signatures are **not** sent to Sigstore's public
transparency log. That keeps these private repos' names and digests out of a public record. The
trade-off is that the key has to be managed:

1. Generate the pair once: `cosign generate-key-pair` (it asks for a password).
2. Store `cosign.key` as `COSIGN_PRIVATE_KEY` and the password as `COSIGN_PASSWORD` in each
   calling repo's environment (see "Setting up a caller"). Then delete the local `cosign.key`.
3. Publish `cosign.pub` where verifiers can read it.

Verify an image:

```bash
cosign verify --key cosign.pub --insecure-ignore-tlog=true harbor.safeinsights.org/openstax/r-base@sha256:<digest>
```

`--insecure-ignore-tlog` is expected here: there is no transparency log entry to check.

```yaml
jobs:
  build:
    strategy:
      fail-fast: false
      matrix:
        include:
          - { dir: python-3.12, image: openstax/python-base, tag: '3.12-{date}-{sha8}' }
          - { dir: r-4.5.1, image: openstax/r-base, tag: '4.5.1-{date}-{sha8}' }
    uses: safeinsights/ci-workflows/.github/workflows/harbor-image.yaml@<commit sha> # v4.0.0
    with:
      image: harbor.safeinsights.org/${{ matrix.image }}
      tag: ${{ matrix.tag }}
      context: ${{ matrix.dir }}
      environment: harbor
    secrets:
      HARBOR_USERNAME: ${{ secrets.HARBOR_USERNAME }}
      HARBOR_TOKEN: ${{ secrets.HARBOR_TOKEN }}
      COSIGN_PRIVATE_KEY: ${{ secrets.COSIGN_PRIVATE_KEY }}
      COSIGN_PASSWORD: ${{ secrets.COSIGN_PASSWORD }}
```

## `trivy-fs.yaml`

Scans the caller's repo. Any committed secret fails the job, and so does a fixable vulnerability
at `fail-on-severity` in a dependency manifest or lockfile (dev dependencies included where Trivy
distinguishes them: npm, yarn, gradle). HIGH and CRITICAL misconfigurations, such as Dockerfiles that run as root, and the
other fixable HIGH/CRITICAL dependency vulnerabilities are listed in the job summary without
failing. Trivy does not index CRAN, so R packages are not covered.

| Input | Default | Notes |
|---|---|---|
| `trivyignores` | none | Path to a `.trivyignore.yaml` in the caller's repo, for accepted findings |
| `fail-on-severity` | `CRITICAL` | e.g. `HIGH,CRITICAL` to be stricter |

```yaml
jobs:
  trivy:
    uses: safeinsights/ci-workflows/.github/workflows/trivy-fs.yaml@<commit sha> # v4.0.0
```

## `semgrep.yaml`

Scans the caller's repo with Semgrep Community Edition (public rulesets, no account, no token).
Semgrep is installed by [`.github/actions/setup-semgrep`](.github/actions/setup-semgrep) from a
hash-locked `uv.lock`, the uv equivalent of a SHA-pinned action, with a pinned uv. Dependabot
proposes Semgrep bumps (`uv` ecosystem); the manual procedure and the uv pin are described in the
action's `pyproject.toml`. Two sets of rules run:

- **SafeInsights rules** bundled in [`.github/actions/semgrep/rules`](.github/actions/semgrep/rules):
  `python-security`, `r-security` and `secrets`. They are copied from iac's researcher-code scanner
  (`management-app/codebuild/scripts/semgrep-rules`, iac commit `c49c9bd`). When those rules change
  in iac, copy them here along with their fixtures in `tests/semgrep`.
- **Registry packs** (`registry-configs`), fetched from the Semgrep registry at scan time. They are
  not pinned, so results can change between runs. They are covered by the Semgrep Rules License,
  which allows this kind of internal use.

Language coverage, with the default packs:

| Language | Covered by |
|---|---|
| Python | bundled `python-security` + `p/python`, `p/ci`, `p/secrets` |
| R | bundled `r-security` only: the Semgrep registry has **no R pack** |
| Dockerfiles | `p/dockerfile` |
| GitHub Actions workflows | `p/github-actions` |
| JavaScript / TypeScript | `p/javascript`, `p/typescript`, `p/ci` |
| Shell, YAML, everything else | `p/ci` and `p/secrets` where they have rules; there are no `p/bash` or `p/yaml` packs |

Every non-INFO finding becomes an annotation on its line; GitHub shows the first 10 errors and 10
warnings per step. On a PR, the full report goes into a single comment that is edited on each push.
Findings at `fail-on` (default `ERROR`) fail the job. Registry rules also use Semgrep's
CRITICAL/HIGH/MEDIUM/LOW scale; those count as ERROR, ERROR, WARNING and INFO for `fail-on`, and
the report shows both, e.g. `ERROR (CRITICAL)`.

The calling job **must grant `pull-requests: write`**, or GitHub rejects the run. If the comment
can't be posted (e.g. Dependabot's read-only token), the scan still runs and the gate still applies.

| Input | Default | Notes |
|---|---|---|
| `registry-configs` | `p/ci p/secrets p/python p/dockerfile p/github-actions p/javascript p/typescript` | Space-separated; empty for bundled rules only |
| `exclude` | none | Space-separated paths or globs, e.g. `.old` |
| `fail-on` | `ERROR` | Comma-separated severities |

Without a `.semgrepignore` at the caller's repo root, Semgrep's built-in ignore list applies, at any
depth: VCS and package-manager directories (`.git`, `.svn`, `.hg`, `_darcs`, `CVS`, `node_modules/`,
`.npm/`, `.yarn/`, `.venv/`, `.env/`, `.tox/`, `_opam/`, `_build/`, `_cargo/`), build output
(`build/`, `dist/`, `vendor/`, `*.min.js`) and **test trees** (`test/`, `tests/`, `testsuite/`,
`*_test.go`). So Semgrep does not look at tests; `trivy-fs.yaml` still scans them for secrets. A
root `.semgrepignore` **replaces** that list entirely: an empty one scans everything, and one that
restates only `.git/`, `node_modules/` and `.venv/` scans the test trees too.

```yaml
jobs:
  semgrep:
    permissions:
      contents: read
      pull-requests: write
    uses: safeinsights/ci-workflows/.github/workflows/semgrep.yaml@<commit sha> # v4.0.0
```

To accept a specific finding, add a `# nosemgrep: <rule-id>` comment with a reason on the line of
the match or the line before it.

## `sonarqube.yaml`

Reads `sonar-project.properties` from the caller's repo root. It never runs the caller's code,
because `SONAR_TOKEN` would be exposed to it. Run tests in another job and pass coverage in as an
artifact. It skips Dependabot runs, because those get no secrets.

| Input | Default | Notes |
|---|---|---|
| `coverage-artifact` | empty (no coverage) | Name of an artifact uploaded by an earlier job |
| `coverage-path` | `.` | Where to download it, matching the paths in `sonar-project.properties` |

Secrets: `SONAR_TOKEN`, `SONAR_HOST_URL`.

```yaml
jobs:
  sonarqube:
    needs: test-Python
    uses: safeinsights/ci-workflows/.github/workflows/sonarqube.yaml@<commit sha> # v4.0.0
    with:
      coverage-artifact: python-coverage
      coverage-path: python-3.12
    secrets:
      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
      SONAR_HOST_URL: ${{ secrets.SONAR_HOST_URL }}
```

## Testing changes

`self-test.yaml` runs on every PR. It runs actionlint, tests the bundled Semgrep rules against
their fixtures (`semgrep scan --test`), scans this repo with `semgrep.yaml` and `trivy-fs.yaml`, and
builds and scans `tests/fixtures/hello` through `harbor-image.yaml` without pushing. It also runs
the `invisible-unicode` action on this repo and its `node:test` tests. Pushing and
signing only happen on a caller's `main`, so the first such run is the real test of a change to
those steps. Locally: `actionlint` from the repo root.

`ai-code-review-unit` runs the `node:test` tests of `ai-code-review/` (`node --test tests/ai-code-review/*.test.mjs`
locally). `ai-code-review.yaml` also runs on each PR of this repo in enforce mode, at `depth: quick`
(`.github/ai-review.json`). That file also protects `ai-code-review/**`, so the gate never approves a
change to its own code. Most PRs here change one of these paths, so that check fails until a person
approves the head commit and re-runs it. The check is not required in this repo.

## `ai-code-review.yaml`

Reviews a pull request with [OpenAI Codex](https://github.com/openai/codex) on Amazon Bedrock and
posts the result as one PR review from `github-actions[bot]`, with inline comments. Design:
[`docs/superpowers/specs/2026-12-10-ai-code-review-v5-design.md`](docs/superpowers/specs/2026-12-10-ai-code-review-v5-design.md).

1. **Rules.** The repo under review supplies them: root `CLAUDE.md`, `AGENTS.md` and `REVIEW.md`, the
   files they import with an `@path` line, and the nearest `REVIEW.md` above each changed file.
2. **Finders.** Several Codex runs, each with its own focus (logic, security and data, tests and
   compatibility, concurrency and performance), report findings with a file, line, severity
   (`important`, `pre_existing`, `nit`) and evidence.
3. **Verifiers.** Separate runs vote on each finding. A finding is posted only when a majority confirms it.
4. **Post.** Inline comments on diff lines, other findings in the review body, a count first. A hidden
   marker keeps the round, the open Important findings and the fingerprints of posted findings.
5. **Re-review.** On each push only the new changes are reviewed (the full diff after a rebase or
   force-push), posted findings are not repeated, and the verifiers check each open Important finding
   again at its current line. From round 4 the review asks the author to reconsider the approach.

| Input | Default | Notes |
|---|---|---|
| `depth` | `standard` | `quick`: 1 finder on Terra, 1 verifier. `standard`: 2 finders on Sol, 3 verifiers, 2 must agree. `deep`: 4 finders on Sol, 3 verifiers, 2 must agree. Verifiers use Sol. Sol is GPT-6.2 Sol, the Opus-class model (about $2.20 in / $11 out per million tokens); Terra is GPT-6.1 Terra and costs about half |

**Pass or fail.** The job fails while an Important finding is open or while the PR changes a rule file.
An `APPROVED` review on the head commit from a person with write access (owner, member or
collaborator) overrides both, also when the PR diff is too large to read. A review event runs no Codex and
assumes no AWS role: it reads the last review and decides again.

### `REVIEW.md`

Optional. Put one at the root, or in a directory for the files below it. Say what failure means there,
which paths to skip, and how many nits you want. The review reads it from the PR's own merge commit,
so a change to it is a rule-file change and needs a person's approval.

### Credentials and security

Inference runs in the si-devops AWS account: the job exchanges its GitHub OIDC token for
`github-code-review-bedrock-role` (defined in
[`iac/github-code-review`](https://github.com/safeinsights/iac/tree/main/github-code-review)) and
Codex's `amazon-bedrock` provider picks those credentials up from the AWS SDK chain, so there is no
API key, GitHub App or secret anywhere. The caller's own `GITHUB_TOKEN` fetches the diffs and posts
the review from the Node process (`ai-code-review/review.mjs`), which removes it from Codex's
environment.

The workflow checks out its own `ai-code-review/` scripts at the commit the caller pinned. GitHub has
no context variable for that commit, so it reads the `job_workflow_sha` claim of the job's OIDC token.

Not reviewed, by design:

- **PRs from forks.** GitHub issues no OIDC token to a run started from a fork, so the job skips them
  (`if:`) rather than failing at the credentials step. On public repos, external contributors' PRs get
  no bot review; push the branch into the repo to get one.
- **Draft PRs**, until marked ready for review. (Enforce mode reviews drafts; see below.)
- **PRs opened by bots** such as Dependabot: version bumps that a human gates anyway.

Only PRs from branches in the same repository run, so the author already has write access. The
`codex exec` CLI is run directly rather than through `openai/codex-action`: that action cannot run
without an OpenAI API key, because the proxy it starts to keep the key away from Codex is mandatory,
and here Codex authenticates with the job's AWS credentials itself. Codex runs in its read-only
sandbox against a checkout that holds no token, with web search off, with only the core environment
passed to the commands it runs (the AWS session is not in their environment) and under `no_new_privs`
so `sudo` is inert. The job has `contents: read`, `pull-requests: write`, `id-token: write` only. The
worst a hostile PR can realistically do is steer its own review, and the rule-file gate makes a person
look at any change to the rules it is reviewed against; the credentials Codex
itself holds last an hour and are good for nothing but calling the allowed models, which the
budget bounds. (The `GITHUB_ENV` file the credentials step wrote is not on disk either: the runner
deletes each step's command files when the next step starts.) And anyone able to open such a PR
already has `id-token: write` in a `safeinsights` repo and could assume the role from a workflow of
their own, so a review steered into exposing the session would gain them nothing they lack.

The Codex CLI version is pinned in the workflow (`CODEX_VERSION`) and bumped by hand, since Dependabot
does not see npm installs in `run` steps.

Costs: each push runs `finders + verifiers × batches` Codex calls (15 findings per batch), plus
Actions minutes. A monthly Bedrock budget alert in si-devops is the backstop, and `concurrency` cancels
a superseded review of the same PR. An approval during a review waits for that review to finish.

### Setting up a caller

Nothing to configure in the repo: no secrets, no environment, no app install. Add the workflow below
and grant the three permissions, which the called job needs. The AWS role trusts `pull_request` jobs
from every `safeinsights` repo, by org name and by org ID (the immutable OIDC subject that repos
created or renamed since 2026-07-15 present), so a new repo needs no AWS change.

```yaml
name: AI code review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted]
permissions:
  contents: read
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    uses: safeinsights/ci-workflows/.github/workflows/ai-code-review.yaml@<commit sha> # v5.0.0
    with:
      depth: standard
```

To block merges, make `review / review` a required status check in the branch protection of the
default branch.

### Enforce mode

When an org ruleset requires `ai-code-review.yaml`, GitHub runs it from this repo at the ruleset's
commit, so a PR cannot change it. The check then passes and approves the PR (an `APPROVE` review by
github-actions[bot]) only when all of these are true: the PR targets the default branch; the
author, and the author and committer of every commit, have write access to the repo; the PR changes no protected path; it changes at most `maxChangedLines` lines (default 1500);
every finder run completed and no Important or Pre-existing finding is open; and no judge rates
the risk `high` (see `maxAutoPassImpact` below). In all other cases the review is a comment, the
check dismisses the bot's earlier approvals of the PR, and the check fails until a person with
write access approves the head commit and re-runs it. A check that passes on a person's approval
also dismisses all bot approvals, so only that person's approval counts. Observe mode never approves and never
dismisses. Forks and bots always need a person. Drafts get the full review, because a ruleset
starts no run when a draft is marked ready; each push to a draft costs a review. A dismissed
approval does not change a check that passed on it: re-run the check after you dismiss one.

An approval of an earlier commit counts for the code up to that commit. If a person with write
access approved an earlier commit, and that approval is still their latest decision, the check
reviews and judges only the files that changed since that commit. A file counts when the PR's
change to it (its hunks, without line numbers) differs between the approved commit and the head.
So a deletion, a moved line, a line put back to its base text, or a file that the PR adds and then
deletes is reviewed, and a file that only a merge of the base branch changed is not. A merge
conflict that the author resolves to the PR's version undoes a base change; that file is reviewed
too. For each of those files, the finders, verifiers and judges get the PR's change at the approved
commit and at the head, and review only the difference. They do not get the diff between the two
commits, because in a file that a merge changed, the base branch's lines show in it as additions.
The rules above then apply to those files: no open Important or Pre-existing finding, no `high`
vote, no protected path, and the size limit, which counts only the lines whose PR change differs. If they pass, the bot approves the PR, so a small change that a
reviewer asked for (for example a test) needs no new approval. If no file counts, the check passes
with no AI review. The approved commit must still be in the history of the PR: after a rebase or a
force-push, the check tries the next older approval that still stands, and if there is none, a
person must approve again. The approval must also still stand after the bot approves; if it does
not, the check dismisses the bot approval and fails. The review names the approval that it used,
or says why an approval did not count.

The run logs `MODE=enforce` or `MODE=observe`; a run is `observe` only when it has a
`workflow_call` input and a caller's `workflow_ref`. Design:
[`docs/superpowers/specs/2026-12-14-ai-code-review-v6-design.md`](docs/superpowers/specs/2026-12-14-ai-code-review-v6-design.md).

`.github/ai-review.json` (optional, read from the base commit; a file that does not parse fails the
check):

```json
{ "depth": "standard", "protectedPaths": ["src/database/migrations/**"], "maxChangedLines": 1500 }
```

`maxChangedLines` (additions plus deletions, default 1500) is the same for low and medium risk. A
file that still has `maxChangedLinesMedium` fails the check as an unknown key.

With the default risk guide, `maxAutoPassImpact` is `"medium"` by default: a PR at medium risk
passes when no judge votes `high` and the PR adds lines to at least one file that matches
`testPaths`. The default is `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/test_*.py`,
`**/tests/**`, `**/test/**` and `**/__tests__/**`. A repo that sets `"low"` lets only low risk pass.

```json
{ "maxAutoPassImpact": "low", "testPaths": ["src/**/*.test.ts"] }
```

A repo can replace the default risk guide with `.github/ai-review-risk.md`, also read from the base
commit. With its own guide, `maxAutoPassImpact` is `"low"` by default, because an older guide can
rate as `medium` a change that a revert does not repair. A repo that sets `"medium"` must make sure
that its guide rates all such changes as `high`.

Built-in protected paths: `.github/**`, `**/CODEOWNERS`, `**/CLAUDE.md`, `**/AGENTS.md`,
`**/AGENTS.override.md`, `**/REVIEW.md`, `**/package.json`, `**/pnpm-lock.yaml`, `**/package-lock.json`, `**/yarn.lock`,
`**/bun.lock`, `**/bun.lockb`, `**/.yarnrc*`, `**/.pnpmfile.*`, `pnpm-workspace.yaml`, `**/.npmrc`,
`.gitmodules`, `**/.nvmrc`, `**/.tool-versions`, `.codex/**`, `**/requirements*.txt`,
`**/requirements*.in`, `**/pyproject.toml`, `**/uv.lock`, `**/poetry.lock`, `**/Pipfile`,
`**/Pipfile.lock`, `**/Dockerfile*`, `**/docker-compose*.y*ml`, `**/compose*.y*ml`, `**/*.tf`.

To turn it on for a repo, in one change window:

1. Turn on "Allow GitHub Actions to create and approve pull requests" in that repo only (Settings >
   Actions > General > Workflow permissions). Any workflow in a PR branch can then approve as
   github-actions[bot] too; the required check in step 2 still fails such a PR unless the gate passes
   or a person approves. If the org setting must be on to allow this, keep the repo setting off in
   every repo that has no such ruleset: there, a bot approval from any workflow counts as the
   required approval. A new repo copies the org setting, so turn it off in each new repo too.
2. Add an org ruleset with the rule "Require workflows to pass before merging", targeting that repo's
   default branch, with workflow `.github/workflows/ai-code-review.yaml` from this repo, pinned to a
   release commit SHA. On the first PR, confirm that the run logs `MODE=enforce`.
3. Set required approvals on the default branch to 1. Keep "Dismiss stale pull request approvals
   when new commits are pushed" off: it dismisses the earlier approvals that the check reviews the
   later changes from. The check still fails a PR whose changes since an approval do not pass.
4. Remove the repo's own `ai-code-review.yaml` caller, so the review runs once.
5. List in `CODEOWNERS` only the paths that must always have a person.

The write-access rule also passes an outside collaborator with write access. GitHub links a commit
to an account by its email and does not verify it, so the commit check trusts people with write
access.

## `jira-ready-pr.yaml`

Finds the Jira keys of a PR and POSTs them to the incoming webhook of the Jira Automation rule
"OTTER: ready PR webhook -> Code Review". The rule moves each card that is left of Code Review to
Code Review.

Keys come from the PR title and branch name. The description is read only when those have no key.
Jira itself links every key in a description, so with the old scheduled rule a PR that mentioned
other cards moved them too.

| Input | Default | Notes |
|---|---|---|
| `project-key` | `OTTER` | Jira project key to look for |

Skipped: closed and merged PRs, drafts (until ready for review), PRs from forks and PRs opened by bots, which get no secrets.

### Setting up a caller

The two secrets come from the rule's Incoming webhook trigger in Jira (Project settings, Automation).
Set them once as org secrets that the calling repos can read.

```yaml
name: Jira ready PR
on:
  pull_request:
    types: [opened, reopened, ready_for_review, edited]
permissions: {}
jobs:
  jira:
    uses: safeinsights/ci-workflows/.github/workflows/jira-ready-pr.yaml@<commit sha> # v4.2.1
    secrets:
      JIRA_READY_PR_WEBHOOK_URL: ${{ secrets.JIRA_READY_PR_WEBHOOK_URL }}
      JIRA_READY_PR_WEBHOOK_SECRET: ${{ secrets.JIRA_READY_PR_WEBHOOK_SECRET }}
```

## `invisible-unicode` action

Checks the contents and the names of every git-tracked file in the checked-out repo for invisible
and bidirectional Unicode characters (Trojan Source, CVE-2021-42574, and hidden instructions to AI
agents). It finds characters by Unicode property, not by a fixed range: format characters (bidi
controls, zero width, tags), default-ignorable code points (variation selectors), control
characters, U+2028, U+2029 and U+2800. Each finding is an error annotation with its line and column.

- Tab and a CRLF line ending are permitted in file contents. File names permit no control character.
- A file that is not valid UTF-8 fails, because UTF-16 or Latin-1 text would hide its controls.
  A file name that is not valid UTF-8 fails too, because the file could not be found and read.
- A tracked file that is missing from the checkout fails, so a sparse checkout does not work.
- A symlink is not followed. Its target text is checked instead.
- Files with a known binary extension (`BINARY_EXTENSIONS` in
  [`check-invisible-unicode.mjs`](.github/actions/invisible-unicode/check-invisible-unicode.mjs))
  are skipped. To skip a new binary type, add its extension there.
- Any error, such as `git` failing or no git repo, fails the step.

It runs on the runner's own `node` with no dependencies. Run it right after `actions/checkout`,
before `pnpm install`, so no install script of the code under test runs first. The tests are in
`tests/invisible-unicode`; locally: `node --test tests/invisible-unicode/invisible-unicode.test.mjs`.

```yaml
steps:
  - uses: actions/checkout@<commit sha> # v7.0.1
  - uses: safeinsights/ci-workflows/.github/actions/invisible-unicode@<commit sha> # v4.3.0
```
