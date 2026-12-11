#!/usr/bin/env bash
# Packs @tgseek/sdk and create-tgseek-plugin the way `npm publish` would, installs
# the tarballs into an empty directory outside the repository, scaffolds a plugin
# there and runs its type check, its tests and its build.
#
# This is the check that a plugin author needs nothing from this repository. It
# downloads the template's other development dependencies from the npm registry,
# so it needs network access; `test/sdk-package.test.ts` covers the same ground
# offline for every template.
#
# Usage: bash scripts/check-sdk-pack.sh [template ...]   (default: tool observer-llm)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if [ "$#" -gt 0 ]; then templates=("$@"); else templates=(tool observer-llm); fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "== build"
bun run packages/sdk/build.ts
bun run packages/create-tgseek-plugin/build.ts

echo "== pack"
(cd packages/sdk && npm pack --silent --pack-destination "$work" >/dev/null)
(cd packages/create-tgseek-plugin && npm pack --silent --pack-destination "$work" >/dev/null)
sdk_tarball="$(ls "$work"/tgseek-sdk-*.tgz)"
create_tarball="$(ls "$work"/create-tgseek-plugin-*.tgz)"

echo "== install the scaffold from its tarball"
mkdir "$work/tools"
(cd "$work/tools" && npm init --yes >/dev/null && npm install --silent --no-audit --no-fund "$create_tarball")

for template in "${templates[@]}"; do
  project="$work/plugin-$template"
  echo "== $template: scaffold"
  bun "$work/tools/node_modules/create-tgseek-plugin/dist/cli.js" "$project" --template "$template" --id "pack-$template"
  # The SDK comes from the tarball just packed, not from the registry.
  SDK_TARBALL="$sdk_tarball" bun -e '
    const file = process.argv[1];
    const pkg = JSON.parse(await Bun.file(file).text());
    pkg.devDependencies["@tgseek/sdk"] = "file:" + process.env.SDK_TARBALL;
    await Bun.write(file, JSON.stringify(pkg, null, 2) + "\n");
  ' "$project/package.json"
  (
    cd "$project"
    echo "== $template: install"
    bun install
    echo "== $template: typecheck"
    bun run typecheck
    echo "== $template: test"
    bun test
    echo "== $template: build"
    bun run build
    test -f "dist/pack-$template.mjs"
    test -f dist/plugin.json
  )
done

echo "check-sdk-pack: ok (${templates[*]})"
