import {
	activityRowPhase,
	formatActivityRow,
	formatThinkingRow,
	THINKING_ROW_KEY,
	type StatusSpinner,
	spinnerLabel,
} from "./activity";
import { createAnswerStream } from "./answer-stream";
import { streamHomeRunEvents } from "./events";
import type { TedixHomeClient } from "./home-client";
import {
	type HomeRunSummary,
	isSettledHomeStatus,
	summarizeHomePayload,
} from "./home-payload";
import { isRateLimitError } from "./home-rate-limit";
import { isConnectionError } from "./operator/runtime-errors";
import type { CliOptions } from "./shared";
import { stripControlChars, type ColorMode } from "./terminal";
import { hydrateDelegatedChildResult } from "./turn-child-result";
import { installTurnInterruptHandler } from "./turn-interrupt";

/**
 * Wait for a Home run to settle while rendering a live spinner and inline
 * kernel-activity rows. Settlement is driven by an
 * authoritative Task poll (so requires_approval terminates the wait);
 * the event stream feeds decorative activity rows in parallel and never fails
 * the turn.
 */
export async function waitForSettlement(
	client: TedixHomeClient,
	homeRunId: string,
	initial: HomeRunSummary,
	options: CliOptions,
	color: ColorMode,
	spinner: StatusSpinner,
	schedulePoll: (
		done: () => void,
		ms: number,
	) => ReturnType<typeof setTimeout> = setTimeout,
): Promise<HomeRunSummary> {
	const ac = new AbortController();
	const deadlineTimer = setTimeout(() => ac.abort(), options.pollTimeoutMs);
	let receivedActivity = false;
	let activityUnavailable = false;
	// The event tail sees settlement before the next status poll would. When it
	// ends on its own (settled/closed stream, not our abort) it wakes the settle
	// loop so the terminal read happens now instead of after a full interval.
	let tailSettled = false;
	let wakeSettleLoop: (() => void) | null = null;
	const signalTailSettled = () => {
		if (ac.signal.aborted) return;
		if (wakeSettleLoop) wakeSettleLoop();
		else tailSettled = true;
	};
	// One wake per signal: a tail that settled while a status read was in
	// flight skips the next pause only, never every pause after it.
	const waitForPollOrSettle = (ms: number): Promise<void> =>
		new Promise<void>((resolve) => {
			if (tailSettled || ac.signal.aborted) {
				tailSettled = false;
				resolve();
				return;
			}
			const done = () => {
				clearTimeout(timer);
				ac.signal.removeEventListener("abort", done);
				wakeSettleLoop = null;
				resolve();
			};
			const timer = schedulePoll(done, ms);
			wakeSettleLoop = done;
			ac.signal.addEventListener("abort", done, { once: true });
		});
	const quietTimer = setTimeout(() => {
		if (!receivedActivity && !ac.signal.aborted)
			spinner.log(
				`No activity received yet. Check this run with: tedix inspect ${homeRunId}`,
			);
	}, 15_000);
	// Tail an event stream (the parent run, or a delegated child run) into the
	// spinner as activity rows. Decorative — failures never break the turn.
	const tailInto = (
		scope: { childRunId?: string; delegatedTediId?: string },
		tediLabel?: string,
	): Promise<void> =>
		(async () => {
			// Additive streamed-answer channel for the PARENT run: batched
			// `message.delta` rows render on the live spinner line while the turn is
			// in flight. The canonical `message.completed` answer is still the only
			// thing printSummary commits — a settled run drops the live fragment. A
			// delegated child tail keeps activity rows only; two answer streams
			// cannot share one live line.
			const answerStream = tediLabel ? null : createAnswerStream();
			// The planner's provisional rationale (`message.reasoning`) is the same
			// sequence-keyed shape; it renders as ONE muted live "thinking" line
			// that the settled run dismisses (the answer supersedes it).
			const rationaleStream = tediLabel
				? null
				: createAnswerStream({ kind: "message.reasoning" });
			try {
				const stream = streamHomeRunEvents(
					client,
					{ homeRunId, ...scope },
					{
						live: true,
						pollIntervalMs: options.pollIntervalMs,
						signal: ac.signal,
						onConnectionChange: (connected) => {
							if (!ac.signal.aborted)
								spinner.log(
									connected
										? "Activity connection restored."
										: "Activity connection interrupted; retrying. Run status is checked separately.",
								);
						},
					},
				);
				for await (const event of stream) {
					receivedActivity = true;
					const streamed = answerStream?.ingest(event);
					if (streamed) {
						spinner.stream(streamed.settled ? "" : streamed.text);
					}
					const thinking = rationaleStream?.ingest(event);
					if (thinking) {
						const row = thinking.settled
							? null
							: formatThinkingRow(thinking.text, color);
						if (row) {
							spinner.log(row, { key: THINKING_ROW_KEY, phase: "start" });
						} else {
							spinner.dismiss(THINKING_ROW_KEY);
						}
					}
					const row = formatActivityRow(event, color, { tediLabel });
					if (row) {
						// An in-flight tool is one live line replaced in place; the
						// matching completion commits it. Key by tedi so a delegated
						// child's rows never overwrite the parent's.
						const phase = activityRowPhase(event);
						spinner.log(
							row,
							phase
								? { ...phase, key: `${tediLabel ?? ""}:${phase.key}` }
								: undefined,
						);
					}
				}
				// The stream returns on its own only once the run is settled or the
				// terminal page drained; a tail we aborted says nothing.
				signalTailSettled();
			} catch {
				clearTimeout(quietTimer);
				if (!ac.signal.aborted && !activityUnavailable) {
					activityUnavailable = true;
					spinner.log(
						`Activity updates unavailable; continuing to check run status. Run: ${homeRunId}`,
					);
				}
			}
		})();

	const tails: Promise<void>[] = [tailInto({})];
	let childTailStarted = false;

	// P4: install turn-running interrupt handler (TTY-only; no-op on non-TTY).
	// Must be removed before the outer onSignal (teardown) handler re-takes over.
	const removeTurnInterrupt = installTurnInterruptHandler(
		client,
		homeRunId,
		ac,
	);

	let summary = initial;
	const deadline = Date.now() + options.pollTimeoutMs;
	// Poll at once, then back off 1s -> 2s -> `--poll-interval` (the ceiling).
	// Most turns settle within a few seconds of submission; a fixed 5s pause
	// before the first read was pure wait. The first pause is one event-loop
	// tick so the tail issues its long-poll before the status read.
	const backoffMs = [0, 1_000, 2_000];
	let pollCount = 0;
	try {
		while (Date.now() < deadline) {
			const step = backoffMs[pollCount] ?? options.pollIntervalMs;
			await waitForPollOrSettle(Math.min(step, options.pollIntervalMs));
			pollCount++;
			if (ac.signal.aborted) break;
			try {
				const task = await client.getTask(homeRunId, ac.signal);
				const taskResult =
					task.result && typeof task.result === "object"
						? (task.result as Record<string, unknown>)
						: {};
				const taskSummary = summarizeHomePayload({
					run: {
						id: task.taskId,
						status:
							task.status === "working"
								? "running"
								: task.status === "input_required"
									? "requires_approval"
									: task.status === "cancelled"
										? "canceled"
										: task.status,
						metadata: {
							kernelRoute: taskResult.kernelRoute,
						},
					},
					assistantMessage: { content: taskResult.assistantText },
				});
				if (task.status === "working") {
					summary = {
						...summary,
						status: "running",
						progressLabel:
							task.statusMessage &&
							!/^(working|running)$/i.test(task.statusMessage)
								? stripControlChars(task.statusMessage)
								: summary.progressLabel,
						kernelRoute: taskSummary?.kernelRoute ?? summary.kernelRoute,
					};
				} else {
					// Task state owns lifecycle status. Hydrate the richer Home product
					// record once at a terminal/input boundary for answer, approval, and
					// delegation metadata that the protocol Task intentionally omits. Do
					// not commit the local terminal state before this read succeeds: a
					// transient read failure must keep polling, not exit with an empty answer.
					const hydrated = summarizeHomePayload(
						await client.readHomeRun(homeRunId, ac.signal),
					);
					summary = hydrated
						? {
								...hydrated,
								assistantText:
									hydrated.assistantText || taskSummary?.assistantText || "",
							}
						: (taskSummary ?? summary);
				}
			} catch (error) {
				// A transient connection blip should not fail a healthy turn — keep
				// the last summary and keep polling until the deadline. The event
				// tails already tolerate the same; only non-connection errors abort.
				if (ac.signal.aborted) break;
				if (!isConnectionError(error) && !isRateLimitError(error)) throw error;
				spinner.update(
					isRateLimitError(error)
						? "Run status rate-limited; retrying…"
						: "Run status connection interrupted; retrying…",
				);
				continue;
			}
			spinner.update(spinnerLabel(summary, color));
			// Once delegation dispatches a child run, tail its events inline too.
			if (!childTailStarted && summary.childRunId && summary.delegatedTediId) {
				childTailStarted = true;
				tails.push(
					tailInto(
						{
							childRunId: summary.childRunId,
							delegatedTediId: summary.delegatedTediId,
						},
						summary.targetTediLabel ?? "tedi",
					),
				);
			}
			if (isSettledHomeStatus(summary.status)) break;
		}
	} finally {
		removeTurnInterrupt();
		clearTimeout(deadlineTimer);
		clearTimeout(quietTimer);
		ac.abort();
		await Promise.allSettled(tails);
	}

	summary = await hydrateDelegatedChildResult(client, summary, options);

	return summary;
}
