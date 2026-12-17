#!/usr/bin/env bash
# report.sh's gate count decides pass/fail for every caller, so assert it against a fixture with
# findings at every severity.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
report="$here/../../.github/actions/semgrep/report.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run() {
    : >"$tmp/output"
    FAIL_ON="$1" GITHUB_OUTPUT="$tmp/output" "$report" "$2" "$tmp/report.md" >"$tmp/annotations"
}

expect_gating() {
    run "$1" "$here/results.json"
    local got
    got=$(sed -n 's/^gating=//p' "$tmp/output")
    if [ "$got" != "$2" ]; then
        echo "FAIL: FAIL_ON='$1' gave gating=$got, want $2"
        exit 1
    fi
    echo "ok: FAIL_ON='$1' -> gating=$got"
}

# The fixture holds 2 ERROR, 1 WARNING, 1 INFO plus one each of Semgrep's CRITICAL, HIGH, MEDIUM
# and LOW, which must count as ERROR, ERROR, WARNING and INFO respectively.
expect_gating ERROR 4
expect_gating ERROR,WARNING 6
expect_gating 'error, warning' 6
expect_gating INFO 2

run ERROR "$here/results.json"
errors=$(grep -c '^::error ' "$tmp/annotations" || true)
warnings=$(grep -c '^::warning ' "$tmp/annotations" || true)
if [ "$errors" != 4 ] || [ "$warnings" != 2 ]; then
    echo "FAIL: annotations errors=$errors warnings=$warnings, want 4 and 2 (INFO is not annotated)"
    exit 1
fi
rows=$(grep -c '^| \(ERROR\|WARNING\|INFO\)' "$tmp/report.md" || true)
if [ "$rows" != 8 ]; then
    echo "FAIL: report table has $rows rows, want 8"
    exit 1
fi
if ! grep -q '^| ERROR (CRITICAL)' "$tmp/report.md"; then
    echo "FAIL: the table should show Semgrep's own severity next to the mapped one"
    exit 1
fi
echo "ok: annotations and report table"

echo '{"results": [], "errors": []}' >"$tmp/clean.json"
run ERROR "$tmp/clean.json"
if [ "$(sed -n 's/^gating=//p' "$tmp/output")" != 0 ] || ! grep -q 'no findings' "$tmp/report.md"; then
    echo "FAIL: a clean scan must gate 0 and say 'no findings'"
    exit 1
fi
echo "ok: clean scan"

# Both shapes of a Semgrep error: a plain type, and a [type, spans] pair.
cat >"$tmp/errors.json" <<'EOF'
{"results": [], "errors": [
    {"level": "warn", "type": "Syntax error", "message": "Syntax error at line src/a.test.ts:1:\n `import {", "path": "src/a.test.ts"},
    {"level": "warn", "type": ["PartialParsing", [{"path": "ci.yml"}]], "message": "Syntax error at line ci.yml:193:\n When parsing", "path": "ci.yml"}
]}
EOF
run ERROR "$tmp/errors.json"
if ! grep -qx 'warn Syntax error: Syntax error at line src/a.test.ts:1:' "$tmp/annotations" ||
    ! grep -qx 'warn PartialParsing: Syntax error at line ci.yml:193:' "$tmp/annotations"; then
    echo "FAIL: the job log must list each Semgrep error on one line"
    exit 1
fi
if ! grep -q 'Semgrep reported 2 non-fatal errors' "$tmp/report.md"; then
    echo "FAIL: the report must count the Semgrep errors"
    exit 1
fi
echo "ok: errors listed in the log"
