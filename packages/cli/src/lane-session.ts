import { randomUUID } from "node:crypto";
import {
	laneLimitsSchema,
	type LaneLimits,
} from "@tedix/api-contract/schemas/runner-policy";
import type { NativeProviderActivity } from "@tedix/api-contract/schemas/dispatcher-health";
import type {
	AgentSession,
	AgentSessionSnapshot,
	AgentTurnTelemetry,
} from "./agent-adapter";
import { AgentRuntime, AgentStallMonitor } from "./agent-runtime";
import { laneLimitReason, type LaneLimitState } from "./lane-limits";

export class AgentTurnUnconfirmedError extends Error {}

export interface ManagedLaneSession {
	runtime: AgentRuntime;
	session: AgentSession;
}

export interface LaneSessionDelivery {
	pending?: AgentSessionSnapshot["pending"];
	beforeSend?: () => Promise<void>;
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
		onNativeActivity?: (value: NativeProviderActivity) => void;
		providerStallMs?: number;
		stopAfterMs?: number;
	} = {},
) {
	const limits = laneLimitsSchema.parse(options.limits ?? {});
	const state = options.limitState ?? {
		startedAt: Date.now(),
		turns: 0,
		tokens: 0,
	};
	const { turns: baseTurns, tokens: baseTokens } = state;
	const { timeoutSec, maxCostUsd, usdPerMillionTokens } = limits;
	const finalLimits = { timeoutSec, maxCostUsd, usdPerMillionTokens };
	let pending = delivery.pending;
	let telemetry: AgentTurnTelemetry | undefined;
	let liveness: { progress: string; busy: boolean } | undefined;
	let lastSnapshot = 0;
	let stopped = false;
	let stalled = false;
	let waiting = false;
	let message = "";
	let stopTimer: ReturnType<typeof setTimeout> | undefined;
	let checkTimer: ReturnType<typeof setInterval> | undefined;
	let turnTimer: ReturnType<typeof setTimeout> | undefined;
	let stopUnconfirmed = false;
	let closing: Promise<void> | undefined;
	const close = () => (closing ??= session.close());
	const stop = () => {
		if (stopped) return;
		stopped = true;
		stopTimer = setTimeout(() => {
			stopUnconfirmed = true;
			void close().catch(() => {});
		}, 30_000);
		void runtime.interrupt(session).catch(() => {});
	};
	const activity = (value: NativeProviderActivity["state"]) =>
		options.onNativeActivity?.({
			state: value,
			observedAt: new Date().toISOString(),
		});
	const stall = new AgentStallMonitor({
		warnAfterMs: options.providerStallMs,
		busy: () =>
			!liveness ||
			liveness.busy ||
			stopped ||
			Date.now() - lastSnapshot > 120_000,
		confirm: session.confirmStallSafe,
		onWarning: () => activity("provider_stall_warning"),
		onProgress: () => activity("provider_progress"),
		onStall: () => {
			stalled = true;
			activity("provider_stall_stopped");
			stop();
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
	const save = (snapshot: AgentSessionSnapshot) => {
		if (!snapshot.pending) return;
		delivery.checkpoint?.(snapshot.pending);
		pending = snapshot.pending;
	};
	try {
		if (pending) {
			const { marker, turnId } = pending;
			if (
				(await runtime.read(() => session.recover(marker, turnId))) !==
				"delivered"
			)
				throw new Error(
					"Agent delivery is unconfirmed; the brief was not sent again",
				);
			save(session.snapshot());
		} else {
			const reason = checkLimits(true);
			if (reason) return { exit: 1, message: reason };
			await delivery.beforeSend?.();
			if (options.canStart?.() === false) return { exit: 1, message: "" };
			if (session.isIdle && !(await runtime.read(session.isIdle)))
				throw new Error("Agent session already has an active turn");
			if (options.canStart?.() === false) return { exit: 1, message: "" };
			await runtime.startTurn(
				session,
				{ text, marker: `[Tedix turn ${randomUUID()}]` },
				async (snapshot) => save(snapshot),
			);
		}
		const turnId = session.snapshot().pending?.turnId;
		if (!turnId) throw new Error("Agent did not confirm the turn ID");
		delivery.onTurnStarted?.();
		const checkStop = () => {
			if (checkLimits(true) || delivery.shouldStop?.()) stop();
		};
		checkStop();
		checkTimer = setInterval(checkStop, 1000);
		if (options.stopAfterMs !== undefined)
			turnTimer = setTimeout(stop, options.stopAfterMs);
		stall.start();
		const events = session.events[Symbol.asyncIterator]();
		for (;;) {
			const { value: event, done } = await events.next();
			if (stopUnconfirmed)
				throw new Error("Agent run stop could not be confirmed");
			if (done)
				throw new Error("Agent observation ended before the turn settled");
			if (!("turnId" in event) || event.turnId !== turnId) continue;
			if (event.type === "turn_snapshot") {
				options.onAgentEvent?.(Date.now());
				if (event.liveness.progress !== liveness?.progress) stall.progress();
				liveness = event.liveness;
				lastSnapshot = Date.now();
				telemetry = event.telemetry;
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
			} else if (event.type === "turn_observation_lost") {
				throw new Error(event.message);
			} else if (event.type === "turn_terminal") {
				const succeeded = event.status === "completed";
				state.turns =
					baseTurns + Math.max(succeeded ? 1 : 0, telemetry?.turns ?? 0);
				if (event.status === "failed") message = event.failure.message;
				if (event.status === "interrupted") message = "Agent turn interrupted";
				if (stalled && !succeeded)
					message = `The dispatcher stopped the turn after a stall warning. ${message}`;
				const reason = checkLimits(false);
				if (!reason && succeeded) options.onLimitState?.({ ...state });
				return {
					...telemetry,
					exit: reason ? 1 : waiting ? 2 : succeeded ? 0 : 1,
					message:
						reason ??
						(waiting
							? "Agent is waiting for a provider request in its session"
							: message),
				};
			}
		}
	} catch (error) {
		if (pending) throw new AgentTurnUnconfirmedError(String(error));
		throw error;
	} finally {
		stall.close();
		clearTimeout(stopTimer);
		clearTimeout(turnTimer);
		clearInterval(checkTimer);
		await close();
	}
}
