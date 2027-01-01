#!/bin/bash
# Host entry point. See replay-mac.md for the guest prerequisites.
set -euo pipefail
if [[ $# != 4 || ( "$3" == --calculator && -z "$4" ) ]]; then
  echo 'Usage: replay-mac.sh VM /path/to/Electron.app "Editor Name" "short name"' >&2
  echo '   or: replay-mac.sh VM /path/to/Electron.app --calculator OLLAMA_MODEL' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
guest="admin@$(tart ip "$1")"
[[ "$2" =~ ^/[a-zA-Z0-9_./-]+/Electron\.app$ ]] || exit 2
ssh -o BatchMode=yes "$guest" "test \"\$(sysctl -n kern.hv_vmm_present)\" = 1 && test -d '$2'"
channel=local
if [[ "$3" == --calculator ]]; then
  channel=nightly
  if ! ssh "$guest" 'curl -fsS --max-time 5 http://127.0.0.1:11434/api/tags >/dev/null'; then
    echo 'Calculator replay requires a real Ollama vision model on guest port 11434.' >&2
    exit 2
  fi
else
  pages=$(ssh "$guest" 'curl -fsS http://127.0.0.1:9222/json/list')
  if grep -F 'http://127.0.0.1:11434/' <<<"$pages" >/dev/null; then
    echo 'Close the previous Control Mac test page in the VM first.' >&2
    exit 2
  fi
fi
work=$(mktemp -d)
stage="$work/stage"
mkdir -p "$stage/suite" "$stage/out/mac-speech"
echo "Local test files: $work"
cp scripts/replay-mac.cjs mac-assist.html "$stage"
cp -R out/mac-control out/mac-screen "$stage/out/"
cp scripts/replay-mic.sh "$stage/out/mac-speech/arm64"
chmod +x "$stage/out/mac-speech/arm64"
if [[ "$3" == --calculator ]]; then
  xcrun swiftc -target arm64-apple-macosx13.0 scripts/replay-calculator.swift \
    -o "$stage/out/replay-calculator"
fi
bun build src/mac-assist-ui.ts --target browser --outfile "$stage/out/mac-assist-ui.js"
bun build ui.css --target browser --outdir "$stage/out"
for pair in mac-assist:controller mac-control:input mac-assist-preload:mac-assist-preload; do
  bun build "src/${pair%:*}.ts" --target=node --format=cjs --external=electron \
    --define "DESKTOP_CHANNEL=\"$channel\"" --outfile "$stage/out/${pair#*:}.cjs"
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
launch="open -W -n"
# Capture Calculator as the previous app before the controller opens.
if [[ "$3" == --calculator ]]; then launch="open -a Calculator && open -g -W -n"; fi
ssh -o ExitOnForwardFailure=yes -R 127.0.0.1:18082:127.0.0.1:18082 "$guest" \
  "$launch '$2' --args '$remote/stage/replay-mac.cjs' --test-desktop"
scp -qr "$guest:$remote/stage" "$work/result"
bun scripts/replay-report.ts "$work/result/results.jsonl"
