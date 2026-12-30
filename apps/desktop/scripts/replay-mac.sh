#!/bin/bash
# Host entry point. See replay-mac.md for the guest prerequisites.
set -euo pipefail
if [[ $# != 4 ]]; then
  echo 'Usage: replay-mac.sh VM /path/to/Electron.app "Editor Name" "short name"' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
guest="admin@$(tart ip "$1")"
[[ "$2" =~ ^/[a-zA-Z0-9_./-]+/Electron\.app$ ]] || exit 2
ssh "$guest" "test -d '$2' && test \"\$(sysctl -n kern.hv_vmm_present)\" = 1 && curl -fsS http://127.0.0.1:9222/json/list >/dev/null"
if ssh "$guest" 'curl -fsS http://127.0.0.1:9222/json/list' | grep -F 'http://127.0.0.1:11434/' >/dev/null; then
  echo 'Close the previous Control Mac test page in the VM first.' >&2
  exit 2
fi
work=$(mktemp -d)
stage="$work/stage"
mkdir -p "$stage/suite" "$stage/out/mac-speech"
echo "Local test files: $work"
cp scripts/replay-mac.cjs mac-assist.html "$stage"
cp -R out/mac-control out/mac-screen "$stage/out/"
cp scripts/replay-mic.sh "$stage/out/mac-speech/arm64"
chmod +x "$stage/out/mac-speech/arm64"
bun build src/mac-assist-ui.ts --target browser --outfile "$stage/out/mac-assist-ui.js"
bun build ui.css --target browser --outdir "$stage/out"
for pair in mac-assist:controller mac-control:input mac-assist-preload:mac-assist-preload; do
  bun build "src/${pair%:*}.ts" --target=node --format=cjs --external=electron \
    --define 'DESKTOP_CHANNEL="local"' --outfile "$stage/out/${pair#*:}.cjs"
done
bun scripts/replay-cases.ts "$stage/suite" "$3" "$4"
bun scripts/replay-speech.ts &
bridge=$!
trap 'kill "$bridge" 2>/dev/null || true' EXIT
remote=$(ssh "$guest" 'mktemp -d /tmp/tedix-replay.XXXXXXXX')
[[ "$remote" =~ ^/tmp/tedix-replay\.[a-zA-Z0-9]+$ ]] || exit 2
echo "VM test files: $remote"
scp -qr "$stage" "$guest:$remote/"
kill -0 "$bridge"
ssh -o ExitOnForwardFailure=yes -R 127.0.0.1:18082:127.0.0.1:18082 "$guest" \
  "open -W -n '$2' --args '$remote/stage/replay-mac.cjs' --test-desktop"
scp -qr "$guest:$remote/stage" "$work/result"
bun scripts/replay-report.ts "$work/result/results.jsonl"
