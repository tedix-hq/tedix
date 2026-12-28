# Native integration with T3 Code

Open T3 Code or run `t3 serve`, and add the repository as a T3 project. The
runner supports T3 CLI and server 0.1.13 or newer on the same machine. Add routes for
the provider instances and models configured on that server. For example,
an entry in a rule's `routes` can be:

```json
{
	"executor": "t3",
	"model": "codex/gpt-5.4",
	"options": { "reasoningEffort": "medium" },
	"capabilities": ["browser-use"]
}
```

Install a named dispatcher with `tedix -w acme --organization <org> runner serve
--executor t3 --repo <checkout> --placement-config <file> --install`, or include
T3 routes in an `any-local` dispatcher's policy. On the Desktop app, Settings
→ This Mac shows missing, unreachable, or incompatible T3 runner problems.

Tedix makes the worktree, registers the idle T3 thread as a distinct executor
session, and starts its Work Attempt. It sends the brief and follow-ups with
`t3 thread send` and reads the exact run with `t3 thread show --json`. It keeps
the Work lease and checks the declared result before settlement. A fresh
Attempt gets its own T3 thread. A runner restart checks the saved turn under
the original Attempt. If a send cannot be confirmed, the runner looks for its
receipt before sending any more work. It sends the first brief again only when
the thread still shows no run and no message 30 seconds after the first check.
A run that ends while a task it started in the background, such as a queued
push, is still running does not settle yet. T3 continues the thread when the
task ends, and that answer settles the Attempt. The wait lasts at most two
and a half hours.
Once a run has ended, the runner archives its thread. The thread and its
transcript stay in T3, so the link on the Work Item still opens it. Threads
left from earlier runs, or whose checkout is gone, are archived in batches.

Put a frontier model in a rule for the appropriate `complexities`, and a
cheaper one in the final rule. Work supplies `metadata.complexity`, Priority
and its deadline. Rules may filter by `priorities` and `dueWithinMinutes`.
Set up one route per eligible provider instance. Tedix reads subscription
windows from the local T3 server, skips exhausted instances, and shows
unknown headroom for providers that omit quota data. A subscription route with
an unknown or stale reading does not count as spare allowance; Clef prefers
routes whose allowance is under its weekly pace line, then credits. Provider limit errors
put that instance in backoff.

Use `metadata.requiredCapabilities` to name route requirements. Declare
`browser` or `computer-use` on the routes that can provide them.
Set `TEDIX_RUNNER_COMPUTER_USE=1` in a dispatcher's environment only after
verifying native controls on that host for the routes that declare `computer-use`.
For a macOS background service, supply the variables when installing the host agent.
For end-to-end QA, tag Work `qa:web` or `qa:desktop`. A web route needs
`browser` and `demo-web`; a Mac desktop route needs `computer-use` and
`demo-desktop`. After verifying the dedicated test environment on a runner,
set `TEDIX_QA_SURFACES` to `web`, `desktop`, or `web,desktop` there.
Independent Checks keep these routing requirements. Remove the corresponding
setting if native controls or the test environment stop working. These settings
describe host readiness; they do not grant access.
Report missing controls as `browser` or `computer-use` for one alternate
placement. Missing access or an unknown capability waits for review.
Use `metadata.runnerCapabilities` for machine-specific requirements:
`machine:<name>` matches a Tedix runner's machine, and
`t3-environment:<id>` matches the local T3 environment reported by
`tedix scheduler placement --json`. Run a Tedix dispatcher on each eligible host.
To run disjoint edits in parallel, declare the paths with `work claim-files`
before admission. Work with overlapping file claims waits for their release.
Break tasks that need several independent runs into child Work Items with
`work create --parent <id>`, each with an outcome and file claims for one
thread. A routing rule with an empty route list can leave oversized Work
waiting for this breakdown.

To try a disposable brief from a registered T3 project, run
`tedix -w acme session run --executor t3 --project <project-id> --brief brief.txt
--model codex/gpt-5.4`. This opens a T3-owned worktree. Use the dispatcher
for accepted Work and its managed checkout. The optional supervisor Lead
duty also accepts `{"executor":"t3","session":"<existing-thread-id>"}` for a
thread registered as a verified Tedix Agent-Session.
