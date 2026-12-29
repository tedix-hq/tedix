import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AgentFailure, AgentTurnTelemetry } from "../../agent-adapter";
import { agentFailure, sessionStatementFailure } from "../../agent-failure";
import { parseLaneResult } from "../../lane-result-parse";
import type { T3TurnReceipt } from "../../t3";
import { T3Unavailable } from "./t3-connection-types";
import { connection } from "./t3-endpoint";
import { t3Idle } from "./t3-quota";
import type { T3ThreadState } from "./t3-schemas";
import { t3ReadHealth } from "./t3-silence";
import { readT3Thread, showT3Thread } from "./t3-threads";

const readInterval = 5_000;
const maxReadBackoff = 60_000;
/** How long T3 may stay silent before a watched run counts as lost. */
const t3SilenceLimit = 10 * 60_000;
/** While the pushed status is unchanged, still read the full thread this often. */
const fullReadInterval = 60_000;
/** How long a sent run may take to show up as the thread's latest run. */
const runRecordGrace = 60_000;
/** A turn's answer can be outside the short window used for polling. */
const resultMessages = 40;
/**
 * How long a finished run waits for a read with its token counts. Only the
 * projection has them; the CLI fallback of a busy T3 does not.
 */
const usageReadLimit = 2 * 60_000;
const activeStatuses = new Set(["preparing", "queued", "starting", "running"]);
/**
 * How long a finished run waits for the background tasks it left running. A
 * queued push can take two hours; a task T3 never clears must not hold the
 * Attempt forever.
 */
const backgroundTaskLimit = 150 * 60_000;
/** An agent that has already handed in a result gets a short drain window. */
const answeredBackgroundGrace = 15_000;

export function extractT3RunTelemetry(
	state: T3ThreadState,
	runId: string,
): AgentTurnTelemetry {
	const attemptIds = new Set(
		(state.attempts ?? [])
			.filter((attempt) => attempt.runId === runId)
			.map((attempt) => attempt.id),
	);
	const encodedRunPrefix = `run-attempt:run:${encodeURIComponent(runId)}:`;
	const seenTurnIds = new Set<string>();
	const samples: NonNullable<AgentTurnTelemetry["usageSamples"]> = [];
	let totalInput = 0;
	let totalCached = 0;
	let totalOutput = 0;
	let totalReasoning = 0;
	let hasUsage = false;
	let completedTurns = 0;

	for (const turn of state.providerTurns ?? []) {
		const matchesAttempt = turn.runAttemptId
			? attemptIds.size > 0
				? attemptIds.has(turn.runAttemptId)
				: turn.runAttemptId === runId ||
					turn.runAttemptId.startsWith(encodedRunPrefix)
			: false;
		if (!matchesAttempt || seenTurnIds.has(turn.id)) continue;
		seenTurnIds.add(turn.id);
		if (turn.status === "completed") completedTurns++;

		const ttu = turn.turnTokenUsage;
		const tok = turn.tokenUsage;
		if (!ttu && !tok) continue;

		const cached = Math.trunc(
			ttu?.cachedInputTokens ?? tok?.cachedInputTokens ?? 0,
		);
		const cacheWrite = Math.trunc(
			ttu?.cacheCreationTokens ?? tok?.cacheCreationTokens ?? 0,
		);
		const rawInput = Math.trunc(ttu?.inputTokens ?? tok?.inputTokens ?? 0);
		const input = Math.max(rawInput, cached + cacheWrite);
		const reasoning = Math.trunc(
			ttu?.reasoningTokens ?? tok?.reasoningOutputTokens ?? 0,
		);
		const rawOutput = Math.trunc(ttu?.outputTokens ?? tok?.outputTokens ?? 0);
		const output = Math.max(rawOutput, reasoning);
		if (input === 0 && output === 0) continue;

		totalInput += input;
		totalCached += cached;
		totalOutput += output;
		totalReasoning += reasoning;
		hasUsage = true;

		const sampleModel = turn.model || ttu?.models?.[0] || state.thread.model;
		if (samples.length < 10_000) {
			const parsed = LaneTelemetryInputSchema.shape.usageSamples
				.unwrap()
				.element.safeParse({
					model: sampleModel,
					// Neither T3 turn counter establishes a single provider request.
					granularity: "aggregate",
					input,
					cached,
					output,
					reasoning,
					cacheWrite,
				});
			if (parsed.success) samples.push(parsed.data);
		}
	}

	const tools: Record<string, number> = {};
	const seenItems = new Set<string>();
	for (const item of state.turnItems ?? []) {
		if (item.runId !== runId || seenItems.has(item.id)) continue;
		seenItems.add(item.id);
		let name: string | undefined;
		if (
			item.type === "command_execution" ||
			item.type === "file_change" ||
			item.type === "web_search" ||
			item.type === "subagent"
		) {
			name = item.type;
		} else if (item.type === "dynamic_tool" || item.type === "mcp_tool_call") {
			name = (item.toolName?.trim() || item.type).slice(0, 200);
		}
		if (!name) continue;
		if (!Object.hasOwn(tools, name) && Object.keys(tools).length >= 200)
			continue;
		tools[name] = (tools[name] ?? 0) + 1;
	}

	const usageParsed = hasUsage
		? LaneTelemetryInputSchema.shape.usage.safeParse({
				input: totalInput,
				cached: totalCached,
				output: totalOutput,
				reasoning: totalReasoning,
			})
		: null;

	const nativeUsageSession =
		state.attempts?.length === 1 && state.attempts[0]?.runId === runId
			? state.attempts[0].nativeThreadId
			: undefined;
	return {
		...(nativeUsageSession && { nativeUsageSession }),
		usage: usageParsed?.success ? usageParsed.data : null,
		...(samples.length ? { usageSamples: samples } : {}),
		tools,
		turns: completedTurns,
	};
}

const runOrdinal = (runId: string) => {
	const match = /:ordinal:(\d+)$/.exec(runId);
	return match ? Number(match[1]) : undefined;
};

/**
 * T3 returns a run id before its thread projection lists that run as latest.
 * Until then the thread shows no run or an earlier one; only a later run
 * means another turn took the thread.
 */
export function t3RunNotRecorded(
	thread: T3ThreadState["thread"],
	runId: string,
) {
	if (thread.latestRunId === runId) return false;
	if (thread.latestRunId === null) return true;
	const latest = runOrdinal(thread.latestRunId);
	const sent = runOrdinal(runId);
	return latest !== undefined && sent !== undefined && latest < sent;
}

/**
 * A later run on the thread: the provider continued on its own (for example
 * after a background task finished) or a message was queued behind the run.
 */
export function t3LaterRun(thread: T3ThreadState["thread"], runId: string) {
	return !!thread.latestRunId && runFollows(thread.latestRunId, runId);
}

function runFollows(later: string, runId: string) {
	if (later === runId) return false;
	const latest = runOrdinal(later);
	const sent = runOrdinal(runId);
	return latest !== undefined && sent !== undefined && latest > sent;
}

function latestRunCompleted(thread: T3ThreadState["thread"]) {
	return (
		(thread.latestRunStatus ?? thread.status) === "completed" &&
		thread.activeRunId === null &&
		thread.pendingRequestCount === 0
	);
}

/** T3 can start a continuation when the work a completed run left behind ends. */
export function t3AwaitsBackground(thread: T3ThreadState["thread"]) {
	return latestRunCompleted(thread) && !!thread.pendingBackgroundTasks?.length;
}

function answeredRun(state: T3ThreadState, runId: string) {
	const { thread } = state;
	const latest = thread.latestRunId;
	const answer = state.messages.at(-1);
	if (
		!latest ||
		(latest !== runId && !t3LaterRun(thread, runId)) ||
		!latestRunCompleted(thread) ||
		answer?.runId !== latest ||
		answer.role !== "assistant"
	)
		return;
	try {
		// Settlement separately checks the declaration against the admitted Work.
		if (parseLaneResult(answer.text, () => {}))
			return { runId: latest, message: answer.text };
	} catch {
		// A partial or invalid declaration should not stop pending work.
	}
}

const declaresResult = (text: string) => /^TEDIX_LANE_RESULT/m.test(text);

/** Answers of the run and of the runs that continue it. */
function runAnswers(state: Pick<T3ThreadState, "messages">, runId: string) {
	return state.messages.filter(
		(row) =>
			row.role === "assistant" &&
			!!row.runId &&
			(row.runId === runId || runFollows(row.runId, runId)),
	);
}

const failedRunStatuses = ["failed", "interrupted", "cancelled", "rolled_back"];

function t3ReconnectFailure(state: T3ThreadState, runId: string) {
	return (
		state.thread.latestRunId === runId &&
		["failed", "interrupted"].includes(state.thread.status) &&
		/^OpenCode ended the turn with an error while T3 Code was reconnecting\.?$/i.test(
			state.error?.trim() ?? "",
		)
	);
}

function t3AppServerExited(state: T3ThreadState, runId: string) {
	return (
		state.thread.latestRunId === runId &&
		["failed", "interrupted"].includes(state.thread.status) &&
		/^(?:Error: )?Codex app-server closed$/i.test(state.error?.trim() ?? "")
	);
}

function failedRun(
	state: T3ThreadState,
	runId: string,
): {
	exit: number;
	message: string;
	failure?: AgentFailure;
} {
	const message =
		(state.thread.latestRunId === runId ? state.error : null) ??
		(state.thread.latestRunId === runId &&
		failedRunStatuses.includes(state.thread.status)
			? `T3 run ${state.thread.status}`
			: "T3 run did not complete");
	// Provider errors belong to a run. Thread status only describes the latest run.
	const providerError = state.turnItems
		?.filter(
			(item) => item.runId === runId && item.type === "error" && item.failure,
		)
		.at(-1)?.failure;
	const detail =
		(providerError &&
			sessionStatementFailure(
				`${providerError.message} ${providerError.code ?? ""}`,
				"T3 provider turn",
			)) ||
		sessionStatementFailure(message, "T3 thread status");
	return detail
		? {
				exit: 1,
				message: detail,
				failure: {
					kind: "session_store_unavailable",
					message: detail,
					phase: "turn",
					retryable: true,
				},
			}
		: { exit: 1, message };
}

function runResult(state: T3ThreadState, runId: string) {
	const failedAttempts = state.attempts?.filter(
		(attempt) =>
			attempt.runId === runId &&
			failedRunStatuses.includes(attempt.status ?? ""),
	);
	const answers = runAnswers(state, runId);
	if (failedAttempts?.length) {
		// A continuation can finish the Work after T3 cancels the original run.
		// The settlement reader still checks the declaration against the admitted Work.
		if (failedAttempts.every((attempt) => attempt.status === "cancelled")) {
			const declaration = answers.reverse().find((answer) => {
				if (answer.runId === runId || !declaresResult(answer.text))
					return false;
				try {
					return parseLaneResult(answer.text, () => {}) !== undefined;
				} catch {
					return false;
				}
			});
			if (declaration) return { exit: 0, message: declaration.text };
		}
		return failedRun(state, runId);
	}
	// A later run continues this one after a background task ends. Its answer
	// settles the turn, unless only an earlier answer declares a result (a
	// note after a heartbeat ended does not replace the declaration).
	const message =
		answers.filter((row) => declaresResult(row.text)).at(-1) ?? answers.at(-1);
	// Some providers finish after committing without a final message. The
	// run is finished: settle it from the checkout's evidence rather than
	// resuming it.
	if (!message)
		return {
			exit: 0,
			message: "T3 run completed without a final assistant message",
		};
	return { exit: 0, message: message.text };
}

export function t3TurnResult(
	state: T3ThreadState,
	runId: string,
	awaitBackground = true,
): { exit: number; message: string; failure?: AgentFailure } | undefined {
	const { thread } = state;
	if (t3RunNotRecorded(thread, runId)) return undefined;
	if (awaitBackground && t3AwaitsBackground(thread)) return undefined;
	if (t3LaterRun(thread, runId)) {
		// Runs on a thread are sequential: once a later run has started, this
		// one has ended. The turn settles after the later run stops changing
		// the checkout, or once it waits on a person.
		if (thread.activeRunId === runId) return undefined;
		if (
			t3Idle(thread) ||
			latestRunCompleted(thread) ||
			(thread.status === "waiting" && thread.pendingRequestCount > 0)
		)
			return runResult(state, runId);
		return undefined;
	}
	if (thread.latestRunId !== runId)
		throw new Error(
			"T3 thread has a different latest run; its result cannot settle this Attempt",
		);
	const appServerExited = t3AppServerExited(state, runId);
	if (appServerExited || t3ReconnectFailure(state, runId)) {
		if (thread.activeRunId !== null) return undefined;
		// A provider disconnect can hide an answer already persisted for this run.
		// Partial text and other runs' answers cannot replace a failed result.
		const declaration = state.messages
			.filter(
				(row) =>
					row.runId === runId &&
					row.role === "assistant" &&
					/^TEDIX_LANE_RESULT +\{[^\r\n]*\}[ \t\r]*$/m.test(row.text),
			)
			.at(-1);
		if (declaration) return { exit: 0, message: declaration.text };
		if (appServerExited) {
			const failure: AgentFailure = {
				kind: "provider_process_exited",
				message: "Codex app-server closed",
				phase: "turn",
				retryable: true,
			};
			return { exit: 1, message: failure.message, failure };
		}
		const failure = agentFailure(
			{
				kind: "transport_interrupted",
				message: `${state.error} No saved result was found for this run; the turn was not replayed.`,
			},
			"turn",
		);
		return { exit: 1, message: failure.message, failure };
	}
	if (latestRunCompleted(thread)) return runResult(state, runId);
	if (failedRunStatuses.includes(thread.status)) return failedRun(state, runId);
	if (thread.status === "waiting" && thread.pendingRequestCount > 0)
		return {
			exit: 2,
			message: "T3 is waiting for a provider request in its thread",
		};
}

const watches = new Set<() => void>();
let watchTimer: ReturnType<typeof setInterval> | undefined;

/** All native threads share one refresh clock; each read finishes before another starts. */
export function watchT3Turn(
	threadId: string,
	runId: string,
	onRead: (state: T3ThreadState) => void,
	signal: AbortSignal,
) {
	return new Promise<NonNullable<ReturnType<typeof t3TurnResult>>>(
		(resolve, reject) => {
			let reading = false;
			// A slow or unreachable T3 is not a lost run: keep the Attempt and
			// back off. Only a long silence or a definite answer ends the watch.
			let lastAnswer = Date.now();
			const watchedSince = lastAnswer;
			let nextReadAt = 0;
			let nextFullReadAt = 0;
			let backoff = readInterval;
			let backgroundSince: number | undefined;
			let backgroundEndedAt: number | undefined;
			let finishedSince: number | undefined;
			let draining:
				| { runId: string; message: string; deadline: number }
				| undefined;
			const release = connection.hold();
			void connection.connect().catch(() => {
				// Reads fall back to the CLI while the connection backs off.
			});
			let stopped = false;
			const stop = () => {
				if (stopped) return;
				stopped = true;
				signal.removeEventListener("abort", abort);
				release();
				watches.delete(read);
				if (watches.size === 0) {
					clearInterval(watchTimer);
					watchTimer = undefined;
				}
			};
			const abort = () => {
				stop();
				reject(new Error("Thread observation closed"));
			};
			const finishAnswered = async (
				answer: NonNullable<typeof draining>,
				hasBackground: boolean,
			) => {
				if (hasBackground) {
					try {
						// T3 checks the run ID before stopping runtime work. A
						// newer run that started during the grace period is safe.
						await connection.request("orchestration.forceStopThread", {
							threadId,
							runId: answer.runId,
						});
					} catch (error) {
						console.error(
							`[t3] could not stop background work on ${threadId}: ${String(error)}`,
						);
					}
				}
				stop();
				resolve({ exit: 0, message: answer.message });
			};
			const read = () => {
				if (stopped || reading || Date.now() < nextReadAt) return;
				// The pushed status shows the run still working: nothing to read yet.
				// Nor while it waits on a background task: T3 pushes the run it
				// starts when the task ends.
				const shell = connection.thread(threadId);
				if (
					shell &&
					Date.now() < nextFullReadAt &&
					((shell.latestRunId === runId &&
						shell.activeRunId === runId &&
						activeStatuses.has(shell.status) &&
						!shell.pendingRuntimeRequest) ||
						(draining === undefined &&
							backgroundSince !== undefined &&
							shell.status === "completed" &&
							!shell.activeRunId &&
							!!shell.pendingBackgroundTasks?.length))
				) {
					lastAnswer = Date.now();
					return;
				}
				reading = true;
				void showT3Thread(threadId)
					.then((state) =>
						t3LaterRun(state.thread, runId) ||
						t3ReconnectFailure(state, runId) ||
						t3AppServerExited(state, runId)
							? showT3Thread(threadId, resultMessages)
							: state,
					)
					.then(async (state) => {
						if (stopped) return;
						t3ReadHealth.answered();
						lastAnswer = Date.now();
						backoff = readInterval;
						nextFullReadAt = Date.now() + fullReadInterval;
						onRead(state);
						if (
							t3RunNotRecorded(state.thread, runId) &&
							Date.now() - watchedSince > runRecordGrace
						)
							throw new Error(
								`T3 has not recorded run ${runId} on its thread after ${runRecordGrace / 1000} seconds`,
							);
						const hasBackground = t3AwaitsBackground(state.thread);
						const answer =
							(hasBackground || draining) && answeredRun(state, runId);
						if (answer) {
							const deadline =
								draining?.runId === answer.runId
									? draining.deadline
									: Date.now() + answeredBackgroundGrace;
							draining = { ...answer, deadline };
							if (!hasBackground || Date.now() >= deadline)
								await finishAnswered(draining, hasBackground);
							return;
						}
						draining = undefined;
						if (hasBackground) {
							backgroundEndedAt = undefined;
							if (backgroundSince === undefined) {
								backgroundSince = Date.now();
								console.error(
									`[t3] ${threadId} completed with ${state.thread.pendingBackgroundTasks?.length} background task(s) running; waiting for the run T3 starts when they end`,
								);
							}
						} else if (backgroundSince !== undefined) {
							backgroundSince = undefined;
							backgroundEndedAt = Date.now();
						}
						// T3 may list the run it continues with shortly after the
						// task ends.
						const continuing =
							backgroundEndedAt !== undefined &&
							!t3LaterRun(state.thread, runId) &&
							Date.now() - backgroundEndedAt < runRecordGrace;
						const result = continuing
							? undefined
							: t3TurnResult(
									state,
									runId,
									backgroundSince === undefined ||
										Date.now() - backgroundSince < backgroundTaskLimit,
								);
						if (result && result.exit !== 2) {
							finishedSince ??= Date.now();
							if (
								!state.providerTurns &&
								Date.now() - finishedSince < usageReadLimit
							)
								return;
							stop();
							resolve(result);
						}
					})
					.catch(async (error) => {
						if (stopped) return;
						const silent = Date.now() - lastAnswer;
						if (error instanceof T3Unavailable) {
							t3ReadHealth.unavailable();
							if (draining && Date.now() >= draining.deadline) {
								await finishAnswered(draining, true);
								return;
							}
							if (silent < t3SilenceLimit) {
								nextReadAt = Date.now() + backoff;
								backoff = Math.min(backoff * 2, maxReadBackoff);
								return;
							}
						}
						stop();
						reject(
							error instanceof T3Unavailable
								? new T3Unavailable(
										`T3 has not answered for ${Math.round(silent / 60_000)} minutes: ${error.message}`,
									)
								: error,
						);
					})
					.finally(() => {
						reading = false;
					});
			};
			if (signal.aborted) {
				abort();
				return;
			}
			signal.addEventListener("abort", abort, { once: true });
			watches.add(read);
			watchTimer ??= setInterval(() => {
				for (const watch of watches) watch();
			}, readInterval);
			read();
		},
	);
}

/**
 * The run a sent brief started. Undefined only when the thread has no run and
 * no message at all, so T3 has nothing from that send.
 */
export async function recoverT3Run(threadId: string, pending: T3TurnReceipt) {
	if (pending.runId) return pending.runId;
	const state = await readT3Thread(threadId, 12);
	if (
		!state.messages.length &&
		!state.attempts?.length &&
		!state.thread.latestRunId &&
		!state.thread.pendingRequestCount &&
		t3Idle(state.thread)
	)
		return;
	const matches = state.messages.filter(
		(row) => row.role === "user" && row.text.endsWith(pending.marker),
	);
	if (matches.length !== 1 || !matches[0]?.runId)
		throw new Error("T3 delivery is unconfirmed; the brief was not sent again");
	return matches[0].runId;
}
