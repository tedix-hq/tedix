#!/bin/bash
set -eu
unset ELECTRON_RUN_AS_NODE
node node_modules/electron/install.js
dir=$(mktemp -d "$TMPDIR/browser-test.XXXXXX")
trap 'rm -rf "$dir"' EXIT
bun build scripts/test-browser.ts --target=node --format=cjs --external electron --outfile="$dir/test.cjs"
HOME="$dir" node_modules/electron/dist/Electron.app/Contents/MacOS/Electron --user-data-dir="$dir/data" "$dir/test.cjs"
