#!/bin/sh
# Capture the exact change in a Git worktree without touching its index or objects.
# Usage: snapshot.sh <worktree> <new-output-directory>
# Two captures of the same state are identical, so compare them with `diff -r`.
set -eu
unset CDPATH
# A snapshot can hold secrets. Git must not refresh the real index during a read.
umask 077
export GIT_OPTIONAL_LOCKS=0

[ $# -eq 2 ] || { echo "usage: snapshot.sh <worktree> <new-output-directory>" >&2; exit 2; }
root=$(git -C "$1" rev-parse --show-toplevel)
mkdir "$2"
out=$(cd "$2" && pwd -P)
case "$out/" in
  "$(cd "$root" && pwd -P)"/*) rmdir "$out"; echo "output must be outside the worktree" >&2; exit 2 ;;
esac
cd "$root"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

git rev-parse HEAD > "$out/head"
git rev-parse --abbrev-ref HEAD > "$out/branch"
git status --porcelain=v1 -uall > "$out/status"
git diff --cached --binary --no-ext-diff --no-textconv HEAD -- > "$out/index.diff"

# A private index and object store include new files and leave the repository unchanged.
index=$(git rev-parse --path-format=absolute --git-path index)
objects=$(git rev-parse --path-format=absolute --git-path objects)
[ ! -f "$index" ] || cp "$index" "$tmp/index"
mkdir "$tmp/objects"
export GIT_INDEX_FILE="$tmp/index" GIT_OBJECT_DIRECTORY="$tmp/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
git add -A
git write-tree > "$out/tree"
git diff --cached --binary --no-ext-diff --no-textconv HEAD -- > "$out/change.diff"
