#!/usr/bin/env bash
# A release-pipeline smoke test against a disposable local git remote.
# It never accesses a package registry or the real GitHub repository.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/fixture" "$TMP/remote.git"
git -C "$TMP/remote.git" init --bare -q --initial-branch=main
cd "$TMP/fixture"
git init -q -b main
git config user.name "Release test"
git config user.email "release-test@invalid.example"
git config commit.gpgsign false
git config tag.gpgsign false
git config core.hooksPath /dev/null
git remote add origin "file://$TMP/remote.git"
printf '%s\n' '{"private":true,"name":"fixture","version":"1.0.0","workspaces":["packages/*"]}' > package.json
mkdir -p packages/example packages/other
printf '%s\n' '{"name":"example-release-fixture","version":"1.0.0","files":["index.js"],"type":"module"}' > packages/example/package.json
echo 'export const value = 1;' > packages/example/index.js
echo 'other' > packages/other/file.txt
git add .
git commit -qm 'chore: seed fixture'
git tag --no-sign example-release-fixture-v1.0.0
echo 'export const value = 2;' > packages/example/index.js
git add packages/example
git commit -qm 'fix: fix example'
echo 'changed' > packages/other/file.txt
git add packages/other
git commit -qm 'feat: other package only'
git push -q origin main --tags
ln -s "$ROOT/node_modules" node_modules
cd packages/example
printf '%s\n' '{"extends":"semantic-release-monorepo","branches":["main"],"plugins":["@semantic-release/commit-analyzer","@semantic-release/release-notes-generator"]}' > .releaserc.json
# The fixture is on main; the outer Actions environment describes the PR branch.
# Do not pass that environment (or any credentials) into the fixture release.
env -i PATH="$PATH" HOME="$HOME" TMPDIR="$TMP" node "$ROOT/node_modules/semantic-release/bin/semantic-release.js" --dry-run --no-ci > "$TMP/release.log" 2>&1 || { cat "$TMP/release.log"; exit 1; }
grep -q 'next release version is 1.0.1' "$TMP/release.log" || { cat "$TMP/release.log"; exit 1; }
NPM_CONFIG_WORKSPACES_UPDATE=false node "$ROOT/node_modules/npm/bin/npm-cli.js" version 1.0.1 --no-git-tag-version --ignore-scripts
node "$ROOT/node_modules/npm/bin/npm-cli.js" pack --ignore-scripts --json --pack-destination "$TMP" > "$TMP/pack.json"
tar -tf "$TMP/example-release-fixture-1.0.1.tgz" | grep -q 'package/index.js'
echo 'Release tooling: monorepo filtering, version bump, package archive passed.'
