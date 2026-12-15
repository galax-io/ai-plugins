#!/usr/bin/env bash
# tag-versions_test.sh — tests for scripts/tag-versions.sh (BCKLG-1297). Hermetic: real git against a local bare
# repository; no network, no credentials.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
script="${repo_root}/scripts/tag-versions.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

pass=0
fail=0
ok() {
  printf '  PASS %s\n' "$1"
  pass=$((pass + 1))
}
bad() {
  printf '  FAIL %s\n     %s\n' "$1" "${2:-}" >&2
  fail=$((fail + 1))
}
check() { # a check passes only when the script exists: a negative assertion proves nothing without it
  if [ -f "$script" ] && [ "$2" -eq 0 ]; then ok "$1"; else bad "$1" "${3:-}"; fi
}

plugin() { # <name> <version>: the manifest of a plugin in $work
  mkdir -p "$work/plugins/$1"
  printf '{ "name": "%s", "version": "%s" }\n' "$1" "$2" >"$work/plugins/$1/plugin.meta.json"
}

n=0
new_repo() { # sets $work (a clone, on main) and $origin (its bare remote); base commit = $base
  n=$((n + 1))
  origin="$tmp/origin$n.git"
  work="$tmp/work$n"
  git init -q --bare -b main "$origin"
  git init -q -b main "$work"
  git -C "$work" config user.name "Test User"
  git -C "$work" config user.email "test@example.com"
  git -C "$work" remote add origin "$origin"
  plugin gatling 2.4.0
  plugin k6 0.1.0
  git -C "$work" add . && git -C "$work" commit -q -m "feat: base"
  git -C "$work" push -q origin main
  base="$(git -C "$work" rev-parse HEAD)"
}
change() { # <message>: commit what stands in $work as the next revision on main and push it
  git -C "$work" add -A && git -C "$work" commit -q --allow-empty -m "$1"
  git -C "$work" push -q origin main
  head="$(git -C "$work" rev-parse HEAD)"
}
run() { # sets $out and $rc
  out="$(cd "$work" && bash "$script" "$@" 2>&1)"
  rc=$?
}
has_tag() { git -C "$work" rev-parse -q --verify "refs/tags/$1" >/dev/null; }
remote_has_tag() { git -C "$origin" rev-parse -q --verify "refs/tags/$1" >/dev/null; }

echo "tag-versions.sh"

new_repo
plugin gatling 2.5.0
change "feat: gatling"
run "$base" "$head"
check "a plugin whose version changed is named, and only it" "$([ "$rc" -eq 0 ] && grep -qx 'tag gatling/v2.5.0' <<<"$out" && ! grep -q k6 <<<"$out" && echo 0 || echo 1)" "rc=$rc out=$out"
check "without --push nothing is tagged" "$(! has_tag gatling/v2.5.0 && echo 0 || echo 1)" "$out"
run "$base" "$head" --push
check "--push tags the commit, here and on the remote" "$([ "$rc" -eq 0 ] && [ "$(git -C "$work" rev-parse 'gatling/v2.5.0^{commit}')" = "$head" ] && remote_has_tag gatling/v2.5.0 && echo 0 || echo 1)" "rc=$rc out=$out"
run "$base" "$head" --push
check "a tag that exists is skipped and nothing is pushed twice" "$([ "$rc" -eq 0 ] && grep -qx 'skip gatling/v2.5.0 (exists)' <<<"$out" && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
plugin jmeter 0.1.0
change "feat: a new plugin"
run "$base" "$head"
check "a plugin that is new is tagged" "$([ "$rc" -eq 0 ] && grep -qx 'tag jmeter/v0.1.0' <<<"$out" && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
change "docs: no version changes"
run "$base" "$head" --push
check "unchanged versions tag nothing" "$([ "$rc" -eq 0 ] && ! grep -q '^tag ' <<<"$out" && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
run "0000000000000000000000000000000000000000" "$base" --push
check "no previous revision: nothing is tagged" "$([ "$rc" -eq 0 ] && ! has_tag gatling/v2.4.0 && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
plugin gatling 2.5.0
plugin k6 0.2
change "fix: a bad version"
run "$base" "$head" --push
check "a version that is not X.Y.Z is refused and nothing is tagged" "$([ "$rc" -eq 1 ] && ! has_tag gatling/v2.5.0 && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
git -C "$work" checkout -q -b topic
plugin gatling 2.5.0
git -C "$work" commit -q -am "fix: on a branch" && head="$(git -C "$work" rev-parse HEAD)"
run "$base" "$head" --push
check "--push refuses a commit that is not on main" "$([ "$rc" -eq 1 ] && ! has_tag gatling/v2.5.0 && ! remote_has_tag gatling/v2.5.0 && echo 0 || echo 1)" "rc=$rc out=$out"

# a run that did not finish owed its tag: the next run pays it, while the version has no tag and is above the tags
new_repo
git -C "$work" tag gatling/v2.4.0 "$base" && git -C "$work" push -q origin --tags
plugin gatling 2.5.0
change "feat: gatling, its run failed"
failed="$head"
plugin k6 0.2.0
change "feat: k6"
run "$failed" "$head" --push
check "a version whose run did not finish is tagged by the next run" "$([ "$rc" -eq 0 ] && grep -qx 'tag gatling/v2.5.0' <<<"$out" && grep -qx 'tag k6/v0.2.0' <<<"$out" && remote_has_tag gatling/v2.5.0 && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
git -C "$work" tag gatling/v2.6.0 "$base" && git -C "$work" push -q origin --tags
change "docs: the manifest holds a version below the tags"
run "$base" "$head" --push
check "a version below the tags of its plugin is not caught up" "$([ "$rc" -eq 0 ] && ! has_tag gatling/v2.4.0 && echo 0 || echo 1)" "rc=$rc out=$out"

new_repo
run "$base"
check "wrong usage is refused" "$([ "$rc" -eq 2 ] && echo 0 || echo 1)" "rc=$rc out=$out"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
