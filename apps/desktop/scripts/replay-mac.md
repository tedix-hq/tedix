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
For a per-task breakdown, run `bun scripts/mac-timing-report.ts <desktop-log>`
from `apps/desktop`. The first three milestones are relative to the request.
If no first effect was observed, the table gives the reason. Discarded
planning is part of the planning total. First effect uses the first presented
change in the task area after dispatch, which may precede the helper's reply.
Remove the printed test directories and
discard the guest test profile when finished.

This checks local speech and actual Mac input. It does not evaluate a vision
model, the packaged app, microphone hardware or an Arena score. Run
`probe-mac-control.cjs` separately for interruption races and
`check-control-mac.ts` for pointer and keyboard accuracy.

## Replay two Calculator requests with a real planner

Use the same disposable, logged-in Apple silicon Tart guest, Electron app and
permissions. In the guest, leave Calculator in Basic mode with its history
closed, and run Ollama on `127.0.0.1:11434` with a downloaded vision model.
This case does not need Chrome or an editor. It uses Desktop's local Ollama
planner and Nightly's mode that logs when a step would ask for approval.
From `apps/desktop` on the host, after compiling the helpers:

```sh
bash scripts/replay-mac.sh test-mac /Applications/Electron.app --calculator qwen3-vl:4b-instruct
```

Replace `qwen3-vl:4b-instruct` with the exact installed vision model tag.
Before launching Electron, the runner checks that the guest’s `/api/tags`
lists that name and that `/api/show` reports `vision`. An empty model list
means the server is reachable but has no models available. To inspect it,
run `curl -fsS http://127.0.0.1:11434/api/tags` inside the guest.

The runner opens Calculator before starting Electron in the background,
then seeds and verifies `735` in Calculator. It speaks “Calculate thirty seven
times nineteen in Calculator” and waits for the display to show `703` and
Control Mac to return to listening. Then it speaks “Now add twenty one to that
result in Calculator” and requires `724`. Each turn must have a transcript and
a real planner response. A review prompt, microphone or session restart, wrong
display, or a turn timing out after 30 seconds fails the case.

The report and `result/results.jsonl` give each attempted turn's first observed
match in milliseconds from the end of generated playback (`latency`, or `null`
if there was no match). This is an upper bound including polling and the
accessibility read. Compare runs using the same guest and model. These times
are not directly comparable to the Skydive measurements on a physical Mac.

Both voice suites now include a `timing` object per attempted turn:

- Controller planning, frame waits, freshness and completion checks come
  from the existing turn samples. `observedControllerMs` is the union of
  those recorded intervals; the individual phases may overlap. Completion
  checks can themselves involve a model request.
- `modelRequestMs` is wall time in the union of observed Ollama requests,
  through JSON consumption for successful requests. `decoderMs` uses Ollama's
  `eval_duration` in milliseconds, excluding prompt evaluation. It is unknown
  when a receipt is missing or concurrent requests prevent placing decoder
  intervals on a timeline. Do not add model time to controller time.
- `replayVerificationMs` measures time in the replay's outcome probes, excluding
  sleeps between polls. `firstCorrectEffectMs` is the first match observed by
  those probes after playback, rather than the controller's first visible
  change. It can be present even if a later check fails the trial.
- `discardedPlans` counts the controller's recorded discarded plans. Missing
  signals are `null`; controller signals are unknown if the trial captured no
  usable turn report or more than one. Older JSONL rows have `timing: null`
  in the summary. Existing pass checks and latency percentiles are unchanged.

To check the timing report without a guest, model, or UI, run from the root:

```sh
bun test --isolate apps/desktop/src/replay-timing.test.ts
```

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
invoke your deployment. Supply its name in place of the model name.
The runner checks that Azure returns the same model throughout the run, so the
scores stay separate. This sends game images, transcripts
and recent actions to Azure and incurs usage charges. Start with one task.
The runner writes token counts and the returned model to usage.jsonl.
It uses your Azure CLI session and does not require an API key.

```sh
AZURE_OPENAI_RESOURCE=your-resource bun scripts/replay-arena.ts /path/to/MiniSkydive/skydive-arena /tmp/arena-astra gpt-6.3-astra azure-desktop stop
```

Use `azure-desktop` to run the Desktop planner with up to three follow-ups.
For a before/after comparison, run once with `ARENA_CONTEXT=baseline` and
again without it, using the same model and a new output directory. For the
memory comparison, pass `festival desk studio courier` to both runs.
Each game reports plan time per turn, median and worst planning time,
and total input tokens. Reused actions have no model call. `usage.jsonl`
records input tokens for each call, including checking and recall.
A reply that fills with blanks is stopped early. It has the status `stopped`,
no token count, and counts as a malformed response.
The replay uses the Cloud stream parser
and Desktop’s follow-up rules and click target checks. It drops the queue
if the screenshot is unchanged. Each game has one fixed browser page.
There is no Mac control identity or text-field evidence, so a queued type
after a click requires another model call. The replay counts reused actions
in results.json. Test permissions, interruptions and focus in the packaged app.

A wait reply waits for its region to change, with the app's own comparison, and
the next turn plans on the picture that ended the wait. After 30 seconds without
a change the task ends, as in the app: the replay sends nothing more and waits
for Arena to finish the game. A show-only reply, and every later one in that
task, sends no input. A shown step is watched with a 256-point copy of the
picture and a waited region with a 480-point copy, as in the app.

Before an input starts, the replay runs the app's own two checks against a new
screenshot: the whole picture must still be the one the reply was planned on,
and so must the surroundings of a click or drag. It knows nothing about levels
or rounds. A failed check drops the reply and plans again. The fifth reply in a
row that fails the whole-picture check ends the task. A blinking or moving area
is ignored, but a timer bar that has drained further is a change, so games with
a running timer lose most replies that take more than a moment. That is what
the app's check does with these pictures.

`turns.jsonl` has one line per turn with the reply, its planning time and what
happened to it, and one line for the follow-ups a reply carried. With Azure,
`replies.jsonl` also has each model reply, including recall, note and completion
check replies. Neither holds pictures, prompts, heard words or credentials.
`results.json` has `harness: 3` and lists what still differs from the app.
Do not compare its scores with runs from another harness number or from runs
without one.

Continuous mode uses the bounded task context and clears its local archive
after each game. Baseline mode uses the previous action list and, for Azure,
up to seven earlier pictures. The replay never gives the model access
to the host or tests capture privacy in the packaged app.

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
