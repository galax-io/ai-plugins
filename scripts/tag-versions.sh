#!/usr/bin/env bash
#
# tag-versions.sh <before> <after> [--push] — the tags a merged change of the plugin versions owes (BCKLG-1297).
#
# The version of a plugin is the one in plugins/<name>/plugin.meta.json; the tag <name>/vX.Y.Z says it is released.
# For each version that is new or changed between <before> and <after> the script names that tag.
#
# Without --push it only prints `tag <name>` for each. With --push it tags <after> and pushes each tag; a tag that
# exists, here or on origin, is skipped and never moved. <after> has to be on origin/main. Every version is
# checked before the first tag is made, so a bad manifest tags nothing.
#
# A version that no tag names and that is above the tags of its plugin is tagged even when <before> has it already:
# a run of this script that did not finish paid nothing, and this one pays it.
#
# <before> that is not a commit here (the first push of a branch): nothing is tagged.
# Exit: 0 done | 1 refused or failed | 2 wrong usage.
set -euo pipefail

push=false
args=()
for a in "$@"; do
  case "$a" in
    --push) push=true ;;
    *) args+=("$a") ;;
  esac
done
if [ "${#args[@]}" -ne 2 ]; then
  echo "usage: tag-versions.sh <before> <after> [--push]" >&2
  exit 2
fi
before="${args[0]}"
after="${args[1]}"

refuse() {
  echo "tag-versions: $*" >&2
  exit 1
}

versions() { # <revision> -> lines "<plugin> <version>"
  local file name
  git ls-tree -r --name-only "$1" -- plugins | grep -E '^plugins/[^/]+/plugin\.meta\.json$' | while IFS= read -r file; do
    name="${file#plugins/}"
    printf '%s %s\n' "${name%/*}" "$(git show "$1:$file" | jq -r '.version // "-"')"
  done
}

# A version that did not change here is still owed when it has no tag and is above every tag its plugin has. A plugin
# that has no tag at all was never released by this process: its version is not read as new.
owed() { # <name> <version>
  local prefix="$1/v" version=$2 latest
  git rev-parse -q --verify "refs/tags/$prefix$version" >/dev/null && return 1
  latest="$(git tag -l "${prefix}[0-9]*.[0-9]*.[0-9]*" | sed "s|^$prefix||" | sort -V | tail -1)"
  [ -n "$latest" ] || return 1
  [ "$(printf '%s\n%s\n' "$latest" "$version" | sort -V | tail -1)" = "$version" ]
}

git cat-file -e "${after}^{commit}" 2>/dev/null || refuse "$after is not a commit here"
if ! git cat-file -e "${before}^{commit}" 2>/dev/null; then
  echo "tag-versions: no previous revision at $before; nothing is tagged"
  exit 0
fi

old="$(versions "$before")"
new="$(versions "$after")"

tags=()
while read -r name version; do
  [ -n "$name" ] || continue
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "$name: '$version' is not an X.Y.Z version"
  if [ "$(awk -v n="$name" '$1 == n { print $2 }' <<<"$old")" = "$version" ]; then
    owed "$name" "$version" || continue
  fi
  tags+=("$name/v$version")
done <<<"$new"

if "$push"; then
  git fetch -q origin main || refuse "cannot fetch origin/main"
  git merge-base --is-ancestor "$after" origin/main || refuse "$after is not on main; nothing is tagged"
fi

for t in "${tags[@]+"${tags[@]}"}"; do
  if git rev-parse -q --verify "refs/tags/$t" >/dev/null ||
    { "$push" && [ -n "$(git ls-remote --tags origin "refs/tags/$t")" ]; }; then
    echo "skip $t (exists)"
    continue
  fi
  echo "tag $t"
  if "$push"; then
    git tag "$t" "$after"
    git push -q origin "refs/tags/$t" || refuse "cannot push $t"
  fi
done
