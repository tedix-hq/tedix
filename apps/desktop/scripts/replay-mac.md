# Replay voice commands on a test Mac

Use a disposable, logged-in Apple silicon Tart guest. The test takes over the
guest's main display, opens tabs and saves screenshots of failures. Use clean
profiles with no private data. Leave the guest alone until it finishes.

1. On the host, install dependencies and run `bun scripts/compile-main.ts` from
   `apps/desktop`. This builds the native helpers. Use a Mac with English (US)
   on-device speech recognition ready and the Samantha voice installed.
2. In the guest, use English (US). Install the matching Electron app and grant
   it Accessibility and Screen Recording. Open a test editor with a unique
   short name and a visible window. Leave Calculator available. Stop other
   model servers and close any previous Control Mac test pages.
3. Start Chrome in the guest with a fresh test profile. Check that the guest
   allows SSH for the test admin user. Do not expose the debugging port to the network.

```sh
open -n "/Applications/Google Chrome.app" --args --no-first-run \
  --user-data-dir="$(mktemp -d)" --remote-debugging-port=9222 about:blank
```

Run from the host in `apps/desktop`. Substitute the VM name, path to Electron
in the guest, the exact editor app name and what to call it in speech.

```sh
bash scripts/replay-mac.sh test-mac /Applications/Electron.app "Example Editor" Example
```

The runner builds the checkout's Control Mac panel, preload and controller.
It uses a temporary Electron profile with routine actions across apps enabled.
The guest plays generated recordings through a Web Audio microphone. An SSH
tunnel carries PCM to the host's local speech helper and returns partial and
final transcripts. No physical microphone or Cloud account is needed. A local
model stub advertises vision support and rejects planning requests. Each
unexpected request counts against the test.

The suite runs ten commands in five phrasings twice. It checks foreground app,
Chrome page count and review prompts, then checks Mute and Stop. It never
approves a review. A failed trial saves a screenshot. A reset between trials
is recorded separately. Read `result/results.jsonl` under the printed local
test directory. Latency is milliseconds from the end of playback to the first
observed result, including polling. Timed-out trials are failures. Compare
like-for-like runs on the same VM with `bun scripts/replay-report.ts before.jsonl after.jsonl`.
Remove the printed test directories and
discard the guest test profile when finished.

This checks local speech and actual Mac input. It does not evaluate a vision
model, the packaged app, microphone hardware or an Arena score. Run
`probe-mac-control.cjs` separately for interruption races and
`check-control-mac.ts` for pointer and keyboard accuracy.
