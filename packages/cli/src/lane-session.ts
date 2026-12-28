import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	laneLimitsSchema,
	type LaneLimits,
} from "@tedix/api-contract/schemas/runner-routing";
import type { NativeProviderActivity } from "@tedix/api-contract/schemas/dispatcher-health";
import type {
	AgentFailure,
	AgentSession,
	AgentSessionSnapshot,
	AgentTurnTelemetry,
} from "./agent-adapter";
import type { AgentRuntime } from "./agent-runtime";
import { sessionStatementFailure } from "./agent-failure";
import { laneLimitReason, type LaneLimitState } from "./lane-limits";

export class AgentTurnUnconfirmedError extends Error {}
export class AgentStopUnconfirmedError extends AgentTurnUnconfirmedError {}

const storeFailureRetry =
	'Your previous turn stopped because the local session store failed a statement ("Failed to execute statement"). Check the checkout and the Work for what is already done, then continue from there without repeating finished work.';
const providerStartFailure = /^The provider could not start this turn(?:\.|$)/;
const providerStartRetry =
	"The provider could not start your previous turn. Retry the preceding request in this session.";
const providerExitRetry =
	"The Codex app-server exited during your previous turn. Check the checkout and Work for actions already completed, then continue the interrupted request and return the requested result.";
const retryMarkerPrefix = "[Tedix retry ";

export interface ManagedLaneSession {
	runtime: AgentRuntime;
	session: AgentSession;
}

/** How long a send that timed out may still arrive before the brief is sent again. */
const lateDeliveryMs = 30_000;

export interface LaneSessionDelivery {
	pending?: AgentSessionSnapshot["pending"];
	/** The turn text is the pending turn's own brief, so it may be sent again if it never arrived. */
	resendAbsent?: boolean;
	beforeSend?: () => Promise<void>;
	/** Expiry from the existing Attempt heartbeat. Zero means no authority. */
	dnsRecoveryLease?: () => number;
	checkpoint?: (pending: NonNullable<AgentSessionSnapshot["pending"]>) => void;
	onTurnStarted?: () => void;
	shouldStop?: () => boolean;
}

export async function runSessionTurn(
	{ runtime, session }: ManagedLaneSession,
	text: string,
	delivery: LaneSessionDelivery,
	options: {
		canStart?: () => boolean;
		limits?: LaneLimits;
		limitState?: LaneLimitState;
		onLimitState?: (state: LaneLimitState) => void;
		onAgentEvent?: (observedAt: number) => void;
		onUsage?: (
			usage: AgentTurnTelemetry["usage"],
			samples: AgentTurnTelemetry["usageSamples"],
			nativeSession?: string,
		) => void;
		onNativeActivity?: (value: NativeProviderActivity) => void;
		providerStallMs?: number;
		stopAfterMs?: number;
		lateDeliveryMs?: number;
	} = {},
): Promise<
	Partial<AgentTurnTelemetry> & {
		exit: number;
		message: string;
		failure?: AgentFailure;
	}
> {
	const limits = laneLimitsSchema.parse(options.limits ?? {});
	const stopAt =
		options.stopAfterMs === undefined
			? undefined
			: Date.now() + options.stopAfterMs;
	const state = options.limitState ?? {
		startedAt: Date.now(),
		turns: 0,
		tokens: 0,
	};
	let { turns: baseTurns, tokens: baseTokens } = state;
	const { timeoutSec, maxTokens, maxCostUsd, usdPerMillionTokens } = limits;
	const finalLimits = {
		timeoutSec,
		maxTokens,
		maxCostUsd,
		usdPerMillionTokens,
	};
	let pending = delivery.pending;
	let telemetry: AgentTurnTelemetry | undefined;
	let stopped = false;
	let stalled = false;
	let outage = false;
	let waiting = false;
	let retried = pending?.marker.startsWith(retryMarkerPrefix) ?? false;
	let message = "";
	let finalMessage: string | undefined;
	let stopTimer: ReturnType<typeof setTimeout> | undefined;
	let stopPoll: ReturnType<typeof setInterval> | undefined;
	let checkTimer: ReturnType<typeof setInterval> | undefined;
	let turnTimer: ReturnType<typeof setTimeout> | undefined;
	const stopConfirmation = Promise.withResolvers<boolean>();
	let closing: Promise<void> | undefined;
	const close = () => (closing ??= session.close());
	const clearStopTimers = () => {
		clearTimeout(stopTimer);
		clearInterval(stopPoll);
		stopTimer = undefined;
	};
	const finishStop = (confirmed: boolean) => {
		if (stopTimer === undefined) return;
		clearStopTimers();
		stopConfirmation.resolve(confirmed);
		void close().catch(() => {});
	};
	const startStopTimer = () => {
		if (stopped) return;
		stopped = true;
		stopTimer = setTimeout(() => finishStop(false), 30_000);
		const readStopped = session.isTurnStopped;
		if (readStopped) {
			let reading = false;
			stopPoll = setInterval(async () => {
				if (reading) return;
				reading = true;
				try {
					if (await readStopped.call(session)) finishStop(true);
				} catch {
					// A missed state read does not confirm that the turn ended.
				} finally {
					reading = false;
				}
			}, 1000);
		}
	};
	const stop = () => {
		if (stopped) return;
		runtime.watchSession(session, undefined);
		startStopTimer();
		void runtime.interrupt(session).catch(() => {});
	};
	const activity = (value: NativeProviderActivity["state"]) =>
		options.onNativeActivity?.({
			state: value,
			observedAt: new Date().toISOString(),
		});
	runtime.watchSession(session, {
		warnAfterMs: options.providerStallMs,
		onWarning: () => activity("provider_stall_warning"),
		onProgress: () => activity("provider_progress"),
		onStall: () => {
			stalled = true;
			outage = session.stalledByOutage?.() ?? false;
			activity("provider_stall_stopped");
			startStopTimer();
		},
	});
	const checkLimits = (active: boolean) => {
		const reason = laneLimitReason(active ? limits : finalLimits, state);
		if (reason && !state.reason) {
			state.reason = reason;
			options.onLimitState?.({ ...state });
		}
		return state.reason;
	};
	const checkStart = () => {
		const reason = checkLimits(true);
		if (reason) return { exit: 1, message: reason };
		if (options.canStart?.() === false || delivery.shouldStop?.())
			return { exit: 1, message: "" };
		if (stopAt !== undefined && Date.now() >= stopAt)
			return { exit: 1, message: "Timed out waiting to start the agent turn" };
	};
	const save = (snapshot: AgentSessionSnapshot) => {
		if (!snapshot.pending) return;
		delivery.checkpoint?.(snapshot.pending);
		pending = snapshot.pending;
	};
	try {
		let recovered: Awaited<ReturnType<AgentSession["recover"]>> | undefined;
		if (pending) {
			const { marker, turnId } = pending;
			const recover = () => runtime.read(() => session.recover(marker, turnId));
			recovered = await recover();
			if (recovered === "absent" && delivery.resendAbsent) {
				await sleep(options.lateDeliveryMs ?? lateDeliveryMs);
				recovered = await recover();
			}
			if (
				recovered !== "delivered" &&
				!(recovered === "absent" && delivery.resendAbsent)
			)
				throw new Error(
					"Agent delivery is unconfirmed; the brief was not sent again",
				);
		}
		if (recovered === "delivered") save(session.snapshot());
		else {
			if (pending)
				console.error(
					"[agent] the session has no run and no message; sending the brief again",
				);
			for (;;) {
				const blocked = checkStart();
				if (blocked) return blocked;
				if (!session.isIdle || (await runtime.read(session.isIdle))) break;
				// Only a turn with a confirmed ID may be interrupted.
				await sleep(1000);
			}
			let blocked = checkStart();
			if (blocked) return blocked;
			await delivery.beforeSend?.();
			blocked = checkStart();
			if (blocked) return blocked;
			await runtime.startTurn(
				session,
				// A repeated brief keeps its marker, so either copy can be recognized.
				{ text, marker: pending?.marker ?? `[Tedix turn ${randomUUID()}]` },
				async (snapshot) => save(snapshot),
			);
		}
		let turnId = session.snapshot().pending?.turnId;
		if (!turnId) throw new Error("Agent did not confirm the turn ID");
		delivery.onTurnStarted?.();
		const checkStop = () => {
			if (checkLimits(true) || delivery.shouldStop?.()) stop();
		};
		checkStop();
		checkTimer = setInterval(checkStop, 1000);
		if (stopAt !== undefined)
			turnTimer = setTimeout(stop, Math.max(0, stopAt - Date.now()));
		const finishTurn = (
			succeeded: boolean,
			resultMessage: string,
			failure?: AgentFailure,
		) => {
			state.turns =
				baseTurns + Math.max(succeeded ? 1 : 0, telemetry?.turns ?? 0);
			const reason = checkLimits(false);
			if (!reason && succeeded) options.onLimitState?.({ ...state });
			return {
				...telemetry,
				...(!reason && !waiting && !stopped && failure && { failure }),
				// The runner records this as an environment failure, so it does
				// not count towards the Work's failure limit.
				...(!reason &&
					!waiting &&
					outage &&
					!succeeded && {
						failure: {
							kind: "transport_interrupted" as const,
							message: "The thread host did not respond",
							phase: "turn" as const,
							retryable: true,
						},
					}),
				exit: reason ? 1 : waiting ? 2 : succeeded ? 0 : 1,
				message:
					reason ??
					(waiting
						? "Agent is waiting for a provider request in its session"
						: stalled && !succeeded
							? `The dispatcher stopped the turn after a stall warning. ${resultMessage}`
							: resultMessage),
			};
		};
		const finishInterrupted = () => {
			const answer = stopped ? finalMessage : undefined;
			return finishTurn(!!answer, answer || "Agent turn interrupted");
		};
		const events = session.events[Symbol.asyncIterator]();
		for (;;) {
			const { value: event, done } = await events.next();
			if (done) {
				if (!stopped)
					throw new Error("Agent observation ended before the turn settled");
				break;
			}
			if (
				stopped &&
				!closing &&
				event.type === "session_status" &&
				event.status === "closed"
			)
				return finishInterrupted();
			if (!("turnId" in event) || event.turnId !== turnId) continue;
			if (event.type === "turn_snapshot") {
				options.onAgentEvent?.(Date.now());
				telemetry = event.telemetry;
				options.onUsage?.(
					telemetry.usage,
					telemetry.usageSamples,
					telemetry.nativeUsageSession,
				);
				state.turns = baseTurns + telemetry.turns;
				state.tokens =
					baseTokens +
					(telemetry.usage
						? telemetry.usage.input + telemetry.usage.output
						: 0);
				checkStop();
			} else if (event.type === "request" && event.status === "pending") {
				waiting = true;
				stop();
			} else if (event.type === "message" && event.role === "assistant") {
				message = event.text;
				if (event.phase === "final" || /^TEDIX_LANE_RESULT /m.test(message))
					finalMessage = message;
			} else if (event.type === "turn_observation_lost") {
				if (!stopped) throw new Error(event.message);
				break;
			} else if (event.type === "turn_terminal") {
				if (event.status === "interrupted") return finishInterrupted();
				const terminalFailure =
					event.status === "failed" ? event.failure : undefined;
				const storeFailure =
					terminalFailure &&
					sessionStatementFailure(
						terminalFailure.message,
						undefined,
						terminalFailure.kind === "session_store_unavailable",
					);
				const failure: AgentFailure | undefined =
					terminalFailure && storeFailure
						? {
								...terminalFailure,
								kind: "session_store_unavailable",
								retryable: !retried,
								message: storeFailure,
							}
						: terminalFailure;
				// The host can report a startup failure as a final assistant message.
				const startupFailed = providerStartFailure.test(
					(failure?.message ?? finalMessage ?? "").trim(),
				);
				const resultMessage = failure?.message ?? message;
				const lease =
					failure?.phase === "turn" &&
					!finalMessage &&
					session.canContinueTurn &&
					/\bENOTFOUND\b/.test(failure.message)
						? delivery.dnsRecoveryLease
						: undefined;
				const retryText = lease
					? "DNS failed during the previous turn. Check the checkout and Work for completed actions, then continue the interrupted task without repeating them."
					: startupFailed
						? providerStartRetry
						: failure?.kind === "provider_process_exited"
							? providerExitRetry
							: storeFailure
								? storeFailureRetry
								: undefined;
				const finish = () =>
					finishTurn(!failure && !startupFailed, resultMessage, failure);
				if (!retryText || retried || stopped || checkStart()) return finish();

				// Wait for proof of connectivity from this Attempt, without new
				// network probes or extending the lease or the turn's own limits.
				if (lease) {
					const previous = lease();
					const deadline = Date.now() + 10 * 60_000;
					if (!previous) return finish();
					while (lease() <= Math.max(previous, Date.now())) {
						if (!lease() || stopped || checkStart() || Date.now() >= deadline)
							return finish();
						await sleep(1000);
					}
				}

				// Let the terminal turn's observer finish before sending again.
				await sleep(500);
				const isIdle = lease ? undefined : session.isIdle;
				let idle = !isIdle;
				for (let wait = 0; isIdle && !idle && wait < 30; wait++) {
					if (stopped || checkStart()) return finish();
					idle = await runtime.read(isIdle);
					if (!idle) await sleep(1000);
				}
				if (!idle || stopped || checkStart()) return finish();
				await delivery.beforeSend?.();
				if (
					lease &&
					(!(await runtime.read(() =>
						session.canContinueTurn!(event.turnId),
					)) ||
						lease() <= Date.now())
				)
					return finish();
				if (stopped || checkStart()) return finish();
				retried = true;
				console.error(
					`[agent] retrying once after: ${resultMessage.slice(0, 200)}`,
				);
				baseTurns = state.turns;
				baseTokens = state.tokens;
				telemetry = undefined;
				message = "";
				finalMessage = undefined;
				await runtime.startTurn(
					session,
					{ text: retryText, marker: `${retryMarkerPrefix}${randomUUID()}]` },
					async (snapshot) => save(snapshot),
				);
				turnId = session.snapshot().pending?.turnId;
				if (!turnId) throw new Error("Agent did not confirm the turn ID");
			}
		}
		if (!(await stopConfirmation.promise))
			throw new AgentStopUnconfirmedError(
				"Agent run stop could not be confirmed",
			);
		return finishInterrupted();
	} catch (error) {
		if (pending && !(error instanceof AgentTurnUnconfirmedError))
			throw new AgentTurnUnconfirmedError(String(error));
		throw error;
	} finally {
		clearStopTimers();
		clearTimeout(turnTimer);
		clearInterval(checkTimer);
		await close();
	}
}
