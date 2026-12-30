#!/bin/sh
# Installs the deletion guard as the pre-commit hook of this clone.
# The hook is copied into the common git directory, so every worktree of the
# clone gets it, whatever branch it is on. Run it again after the hook changes.
set -e
here=$(cd "$(dirname "$0")" && pwd)
hooks="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)/hooks"
mkdir -p "$hooks"
if [ -f "$hooks/pre-commit" ] && ! grep -q 'Deletion guard' "$hooks/pre-commit"; then
  echo "install: $hooks/pre-commit exists and is not the deletion guard; left as it is" >&2
  exit 1
fi
cp "$here/pre-commit" "$hooks/pre-commit"
chmod 755 "$hooks/pre-commit"
echo "deletion guard installed in $hooks/pre-commit"
