#!/bin/bash
set -eu
unset ELECTRON_RUN_AS_NODE
node node_modules/electron/install.js
electron="node_modules/electron/dist/$(cat node_modules/electron/path.txt)"
# The first flag lets the test run while the screen is locked. The second keeps
# pages that are not on screen, DevTools among them, loading on a busy Mac: macOS
# otherwise gives their processes next to no time while every CPU is taken.
flags=(--disable-backgrounding-occluded-windows --disable-renderer-backgrounding)
dir=$(mktemp -d "${TMPDIR:-/tmp}/browser-test.XXXXXX")
weston_pid=
cleanup() {
	if [ -n "$weston_pid" ]; then
		kill "$weston_pid" 2>/dev/null || true
		wait "$weston_pid" 2>/dev/null || true
	fi
	rm -rf "$dir"
}
trap cleanup EXIT
run() {
	# A short name: macOS limits the length of a socket's path.
	home="$dir/$2"
	mkdir "$home"
	bun build "scripts/$1.ts" --target=node --format=cjs --external electron --outfile="$home/test.cjs"
	mkdir "$home/out"
	bun build src/browser-passkeys-preload.ts --target=node --format=cjs --external electron --outfile="$home/out/browser-passkeys-preload.cjs"
	if [ "$1" = test-browser ]; then
		cp settings.html "$home/"
		bun build src/preload.ts --target=node --format=cjs --external electron --outfile="$home/out/preload.cjs"
		bun build src/local-settings.ts --target=browser --outdir="$home/out"
		bun build ui.css --target=browser --outdir="$home/out"
	fi
	HOME="$home" "$electron" --user-data-dir="$home/data" "${flags[@]}" "$home/test.cjs"
}
# On Linux with Weston and weston-screenshooter, run:
# bun run test:browser --wayland
# Use a private compositor so other test windows cannot cover the screenshot.
if [ "${1:-}" = --wayland ]; then
	command -v weston >/dev/null && command -v weston-screenshooter >/dev/null || {
		echo "The Wayland browser test needs weston and weston-screenshooter." >&2
		exit 1
	}
	export XDG_RUNTIME_DIR="$dir/w" WAYLAND_DISPLAY=wayland-test
	mkdir -m 700 "$XDG_RUNTIME_DIR"
	weston --backend=headless --renderer=pixman --debug --no-config --idle-time=0 \
		--socket="$WAYLAND_DISPLAY" --width=1280 --height=900 >"$dir/weston.log" 2>&1 &
	weston_pid=$!
	for ((i=0; i<100; i++)); do
		[ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || break
		kill -0 "$weston_pid" 2>/dev/null || break
		sleep 0.05
	done
	if [ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]; then
		cat "$dir/weston.log" >&2
		exit 1
	fi
	flags+=(--ozone-platform=wayland)
	run test-browser b
	exit
fi
# As the installed Linux app starts. On a computer without a screen, use
# xvfb-run with a window manager such as openbox.
if [ "$(uname)" = Linux ]; then flags+=(--ozone-platform=x11); fi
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
