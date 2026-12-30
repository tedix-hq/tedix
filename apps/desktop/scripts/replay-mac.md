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

## Replay MiniSkydive Arena with the screen planner

Use this optional diagnostic to compare changes to the screen planner. It
runs the original offline games in headless Chromium and sends screenshots
and the on-device transcript to a local OpenAI-compatible vision server.
Use a trusted checkout of MiniSkydive. No microphone
or host desktop input is used.

From apps/desktop, compile the helpers as above, enable US English on-device
recognition and install the repository's Playwright Chromium build. Start the
vision server, then supply the Arena directory, a new output directory, model
name and loopback port. Replace the sample paths and model name.

```sh
bun scripts/replay-arena.ts /path/to/MiniSkydive/skydive-arena /tmp/arena-before model-name 8080 stop that
```

To test Azure instead, sign in with Azure CLI using an account that can
invoke the gpt-6.3-astra deployment. This sends game images, transcripts
and recent actions to Azure and incurs usage charges. Start with one task.
The runner writes token counts and the returned model to usage.jsonl.
It uses your Azure CLI session and does not require an API key.

```sh
AZURE_OPENAI_RESOURCE=your-resource bun scripts/replay-arena.ts /path/to/MiniSkydive/skydive-arena /tmp/arena-astra gpt-6.3-astra azure stop
```

Use `azure-sequence` in place of `azure` to test up to eight short commands
per prediction in the isolated game. This experiment uses MiniSkydive's
line format for a subset of inputs. It cannot launch apps or send input to
macOS. Compare it separately from the standard single-step planner. A new
cue can arrive before a sequence finishes.

Desktop itself asks for at most three follow-up steps after an action
(`src/mac-sequence.ts`): a click, text or a key. Each one runs only right
after the step before it was delivered, in the same task and window, with
the same picture where it clicks, and passes the same review rules as a
single step. Anything else drops the rest and plans from a new picture.
The replay does not exercise that path.

Use `azure-recall` to exercise the Desktop planner with recent pictures
and one action per request. Use `azure-history` to combine that same memory
with experimental sequences. Up to seven earlier pictures from the last
minute go to the model at low detail. This costs more input tokens.
History stays in memory and resets at the start of each game. Desktop
also resets it on window or task changes and interruption. Neither run
tests the packaged app or gives the model access to the host.

Omit the task names to run all 13. The runner selects English, Agent and
Continuous Ladder from level one, starts each game and uses its prompt and score
download. Keep the same Arena revision, model, browser and machine between
runs. Repeat trials to measure variation. An invalid export or timeout fails
the command. Only a complete suite gets an average in results.json. Each
task records elapsed milliseconds, the audio buffer count, input count,
final speech count, malformed responses, early completions and planning
times in milliseconds. Each game has a fifteen-minute diagnostic limit.
A malformed JSON reply counts as a missed decision while the game keeps
running. The planner sees timestamped actions and game speech, including
partial transcripts marked as provisional.
The runner requires five valid levels per task and ten rounds for Cups,
including rounds after a miss. See the continuous-ladder protocol in the
MiniSkydive technical report, page 16. Never pool Survival scores with these.

Compare these results only with other planner runs. The adapter keeps
sampling until the game ends, even when the planner reports completion.
It does not exercise Desktop approvals, native input, pointer tracking or
interruptions. Speech recognition misses nonverbal cues such as rhythm.
