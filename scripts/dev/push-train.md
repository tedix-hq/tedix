# Local push trains

`bun run push` keeps the machine-wide queue. One waiting ticket still fetches,
rebases and pushes through the normal pre-push hook. With multiple clean,
compatible tickets, the oldest process builds one candidate in a temporary
integration worktree under the repository's `.worktrees/`. Recovery
journals stay in the common Git directory. Commits are cherry-picked in arrival
order, retaining their messages, authors and provenance trailers.

Clean, detached runner worktrees with one commit can share a train across
sessions. Each waiting process checks its own cherry-pick and authorizes it
through its own CLI before and after the shared gates. The hook asks all
participating lanes at once over private local sockets. Each lane reads its
Work and current Attempt in one request. Credentials stay with the
submitting process. When rebuilding after a timeout, split, refused lane or
conflict, the queue can check peers before integration. A peer that cannot
answer in time keeps its ticket for a later train. While it waits, a runner
lane also asks its own CLI every two minutes whether its run has ended, and
leaves the queue when it has.
Other tickets need the same known session as the holder. A ticket without a
known session pushes alone.

Each intermediate commit gets the existing secret scan, including private
rules for the canonical remote. The final normal Git push runs the full hook
once. Its preflight combines the actual pushed range with every original lane
range, so a later lane reverting a file cannot hide an earlier lane's selected
checks. Formatter selection conservatively uses a full check for multiple trees.

A train takes at most 12 lanes (`MAX_TRAIN_LANES`). Each lane has 20 seconds
to integrate and scan its commits. A conflict, failed scan, or integration
timeout leaves that lane out. The others are gated together; conflicting lanes
retry alone on the new main. Failed scans are refused and timed-out lanes keep
their queue place.
If authorization
rejects one specific commit, its lane fails and the remaining lanes form a
fresh candidate that runs all applicable checks. Other change failures
split the candidate into arrival-ordered halves, each rebuilt from fresh main
and gated again; batches of three or fewer go lane by lane. Each candidate
stops at its first failed gate and still checks whether the base fails too.
A candidate must pass all applicable gates before it can push. One red lane among
n therefore costs about 1 + 2·log2(n) gate runs instead of 1 + n. When the
failed gate's output (including the full gate log it points to) names files
that only some lanes changed, those lanes are the suspects: the other lanes
are re-gated and pushed first as one candidate, then the suspects are gated
again on the new main. A red lane then costs about three gate runs, and the
green lanes land after the first one. Each lane
receives its own result and published SHA; failed lanes do not stop later
independent ones. An external main update rebuilds and re-gates the candidate,
with the same two retries as the single-lane queue.

Tickets pin clean checkouts. Dirty checkouts, merge histories, old queue tickets
and differing dry-run modes are skipped when a train forms and keep their place
for the single-lane path. No holder edits another lane's checkout. A successful
lane updates its own checkout only if its branch or detached state, HEAD and
clean state still match its ticket.

A queue process that dies before selection loses its ticket. After selection,
a runner must stay available for both authorization passes. Once authorized,
its pinned commit can still land and the result stays under
`<git-common-dir>/push-results/`. If the holder dies
after publication, a later holder verifies the prepared candidate is on main
and restores the exact per-lane SHA receipts from its journal. A journal whose
candidate never landed is removed once all its waiting processes have exited.
Living train locks do not expire during fallback; dead holders remain
recoverable.
The temporary integration worktree is unregistered on normal success or failure
while the lock is held. Its files are deleted in the background, so the next
push does not wait for them.

## Six-lane simulation

Run `bun test scripts/dev/push-queue.test.ts scripts/dev/push-train.test.ts`.
The fixture creates bare remotes and six real lane worktrees, runs actual Git
pushes and hooks, and compares six serial candidates with one combined train.
The hook sleeps 40 ms instead of running production checks.

A local run on 2026-10-20 measured 1,545 ms serial versus 1,019 ms batched,
with **six versus one hook invocations**. These fixture times measure queue and
Git overhead, not production gate speed.

Using the comparison report's 4.5-minute gate assumption, six already-waiting
green lanes take about **27 minutes serial versus 4.5 minutes batched**, plus
integration, per-commit scanning and polling overhead. Mean completion falls
from 15.75 to approximately 4.5 minutes; the last lane saves 22.5 minutes.
This is a modeled projection, not a measured production rollout. Failure
fallback costs one failed batch gate plus the halving runs described above.

## Waiting sessions

If the command times out while waiting, the worker keeps its place in the queue.
Use `bun run push --detach` to return once the worker has registered its ticket.
Run `bun run push --status <ticket-id>` from any worktree of the repository.
It exits `2` while waiting, `0` when the push or dry run passed, and `1` on a
refusal, interruption, or unknown ticket. The ticket result and its log are in
the shared Git directory and remain readable after the submitting checkout
is removed. The dispatcher keeps an admitted Attempt open while its ticket
is active and checks landing on `origin/main` before settling it.

Without a ticket ID, `bun run push --status` fetches main and checks whether the
current checkout's commit is on `origin/main`.

The lock records the running train's tickets. After nine minutes, the holder
stops starting candidates. An active push keeps the lock and can finish within
its own budget. Unfinished lanes keep their tickets for another hold. The base
budgets are four minutes per `git push`, 90 seconds per queue gate, 150 seconds
for API parity, and 30 seconds for an authorization read. Once the one-minute
load exceeds the core count, these budgets grow with load per core, up to four
times, subject to their enclosing command's deadline. Each authorization pass
is capped at three minutes, and the gate lock waits up to 30 seconds. A shared
gate timeout leaves the candidate's tickets queued. A single-lane push whose
20-second `git fetch` or `git rebase` times out also keeps its ticket and
place. After five such retries the next timeout refuses it. The next candidate runs its
full checks and both live authorization passes.

Every lock hold appends its duration to
`<git-common-dir>/push-queue-history.jsonl` (at least the last 200 or 48 hours).
Entries list each candidate, including single-lane pushes and retries:
its starting one-minute load, each lane's integration time (including its
secret scan), push wall time, and the outcome and elapsed time of each gate.
Gate times are for the combined candidate and are not counted once per lane. A
waiting process prints its place, whether it is in the running train, and an
estimate from the median of the last ten holds; without history it prints no
estimate.

## When a push is refused

The last line is one sentence starting `Push refused:`. It says what stopped
the push and what to do next, and can be copied onto the Work Item as it is.

A failed gate always blocks the push. What differs is whose failure it is,
which the gate runner decides and prints as its `pre-push-verdict:` line:

| The gate                                                       | Counts against the change           | Next step                      |
| -------------------------------------------------------------- | ----------------------------------- | ------------------------------ |
| rejected the change (an assertion, a type error, a lint rule)  | yes, diagnostic history only        | fix it, push again             |
| was killed, or only timed out or ran out of memory             | separately, diagnostic history only | push again                     |
| fails on the push base too, in files the change does not touch | no                                  | wait for main, then push again |

A timeout beside a failed assertion is the change's failure. A gate that
prints nothing recognizable is the change's failure. To learn whether main
fails too, the runner re-runs up to two failed tree-wide gates in a temporary
checkout of the push base under `.worktrees/push-base-*` and removes it.
Previous failures never block a new gate run or require an override. A stack
that passes its current gates may push. Report failures on the Work Item and
fix forward.
