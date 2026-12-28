#!/bin/bash
set -eu
unset ELECTRON_RUN_AS_NODE
node node_modules/electron/install.js
electron="node_modules/electron/dist/$(cat node_modules/electron/path.txt)"
# The flag lets the test run while the screen is locked.
flags=(--disable-backgrounding-occluded-windows)
# As the installed app starts. On a computer without a screen, run this script
# under xvfb-run with a window manager such as openbox.
if [ "$(uname)" = Linux ]; then flags+=(--ozone-platform=x11); fi
dir=$(mktemp -d "${TMPDIR:-/tmp}/browser-test.XXXXXX")
trap 'rm -rf "$dir"' EXIT
run() {
	# A short name: macOS limits the length of a socket's path.
	home="$dir/$2"
	mkdir "$home"
	bun build "scripts/$1.ts" --target=node --format=cjs --external electron --outfile="$home/test.cjs"
	mkdir "$home/out"
	bun build src/browser-passkeys-preload.ts --target=node --format=cjs --external electron --outfile="$home/out/browser-passkeys-preload.cjs"
	HOME="$home" "$electron" --user-data-dir="$home/data" "${flags[@]}" "$home/test.cjs"
}
# They share no folder, socket or profile, so they run side by side. More than
# three at a time make a video miss its pictures.
run test-browser-actions a &
actions=$!
run test-browser-recording c &
recording=$!
failed=0
run test-browser b || failed=1
run test-browser-downloads d || failed=1
run test-browser-passkeys p || failed=1
wait $actions || failed=1
wait $recording || failed=1
exit $failed
