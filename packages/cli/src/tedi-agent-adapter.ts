import { MAX_TEDI_TURN_MINUTES } from "@tedix/api-contract/schemas/tedi-turn-time-limit";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { createHash } from "node:crypto";
import type {
	AgentAdapter,
	AgentCapabilities,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import { transientReadFailure } from "./read-retry";

function tediRequestId(marker: string) {
	return createHash("sha256").update(marker).digest("hex");
}

export function tediCapabilities(): AgentCapabilities {
	return {
		resume: "native",
		interrupt: false,
		steering: false,
		longLivedProcess: false,
		pushesStatus: false,
		terminalStatusQuality: "strong",
		approvals: false,
	};
}

/** The caller owns authentication; snapshots contain no gateway credentials. */
export function createTediAgentAdapter(provider: {
	sessionKey: string;
	deadline: AbortSignal;
	call(
		method: "run_tedi_turn" | "messages_read",
		input: object,
		signal?: AbortSignal,
	): Promise<unknown>;
	readTurn(runId: string, signal: AbortSignal): Promise<unknown>;
	wait(ms: number, signal: AbortSignal): Promise<unknown>;
}): AgentAdapter {
	return {
		capabilities: tediCapabilities,
		probe: async () => {
			await provider.call("messages_read", {
				session_key: provider.sessionKey,
				limit: 1,
			});
			return { installed: true, signedIn: null, models: null, quota: null };
		},
		async openSession(options) {
			if (options.resume && options.resume.sessionId !== provider.sessionKey)
				throw new Error("Tedi resume belongs to a different session");
			await provider.call("messages_read", {
				session_key: provider.sessionKey,
				limit: 1,
			});
			const snapshot: AgentSessionSnapshot = structuredClone(
				options.resume ?? {
					version: 1,
					sessionId: provider.sessionKey,
					cwd: options.cwd,
					model: options.model,
					settings: options.settings,
				},
			);
			const events = new AgentEvents();
			const controller = new AbortController();
			const signal = AbortSignal.any([controller.signal, provider.deadline]);
			let watching: string | undefined;
			let busy = false;
			let done: Promise<void> | undefined;
			const read = () =>
				provider.call(
					"messages_read",
					{
						session_key: snapshot.sessionId,
						limit: 20,
					},
					signal,
				);
			const messages = (value: unknown) => {
				if (!isRecord(value) || !Array.isArray(value.messages))
					throw new AgentUnavailable("Tedi messages are unavailable");
				return value.messages.filter(isRecord);
			};
			const observe = (turnId: string, marker: string) => {
				if (watching === turnId) return;
				watching = turnId;
				busy = true;
				events.push({ type: "turn_started", turnId, marker });
				done = (async () => {
					let delay = 3_000;
					for (;;) {
						signal.throwIfAborted();
						await provider.wait(delay, signal);
						signal.throwIfAborted();
						let reply: unknown;
						try {
							reply = await provider.readTurn(turnId, signal);
						} catch (error) {
							signal.throwIfAborted();
							const failure = agentFailure(error, "turn");
							if (
								!transientReadFailure(error) &&
								!["unavailable", "transient", "rate_limit"].includes(
									failure.kind,
								)
							)
								throw error;
							// Observation is unavailable; the cloud turn has not failed.
							delay = Math.min(delay * 2, 15_000);
							continue;
						}
						signal.throwIfAborted();
						delay = 3_000;
						events.push({ type: "session_status", status: "running" });
						if (reply === null) continue;
						if (!isRecord(reply) || reply.runId !== turnId)
							throw new Error("Invalid Tedi turn observation");
						if (reply.status === "canceled") {
							events.push({
								type: "turn_terminal",
								turnId,
								status: "interrupted",
							});
							return;
						}
						if (reply.status !== "completed" || typeof reply.text !== "string")
							throw new Error(
								`Tedi turn ${turnId} ended with ${reply.status}: ${reply.error ?? "no reply"}`,
							);
						events.push({
							type: "message",
							turnId,
							role: "assistant",
							text: reply.text,
						});
						events.push({ type: "turn_terminal", turnId, status: "completed" });
						return;
					}
				})()
					.catch((error) => {
						if (!controller.signal.aborted)
							events.push({
								type: "turn_terminal",
								turnId,
								status: "failed",
								failure: agentFailure(
									provider.deadline.aborted
										? new Error(
												`Timed out waiting for Tedi turn ${turnId} reply`,
											)
										: error,
									"turn",
								),
							});
					})
					.finally(() => {
						busy = false;
					});
			};
			const recover = async (marker: string) => {
				signal.throwIfAborted();
				const turnId =
					snapshot.pending?.marker === marker
						? snapshot.pending.turnId
						: undefined;
				const recovered =
					turnId ??
					messages(await read()).find(
						(m) =>
							typeof m.runId === "string" &&
							m.runId.endsWith(`:mcp:${tediRequestId(marker)}`),
					)?.runId;
				signal.throwIfAborted();
				if (typeof recovered !== "string") return "unknown" as const;
				snapshot.pending = { marker, turnId: recovered };
				observe(recovered, marker);
				return "delivered" as const;
			};
			events.push({ type: "session_status", status: "ready" });
			return {
				events,
				async startTurn({ text, marker }) {
					signal.throwIfAborted();
					if (!marker.trim()) throw new Error("Invalid tedi request marker");
					if (busy)
						throw new Error("Tedi does not support steering an active turn");
					busy = true;
					snapshot.pending = { marker };
					try {
						const requestId = tediRequestId(marker);
						const accepted = await provider.call("run_tedi_turn", {
							session_key: snapshot.sessionId,
							client_request_id: requestId,
							text,
							time_limit_minutes: MAX_TEDI_TURN_MINUTES,
						});
						if (
							!isRecord(accepted) ||
							accepted.accepted !== true ||
							typeof accepted.run_id !== "string" ||
							!accepted.run_id.endsWith(`:mcp:${requestId}`)
						)
							throw new Error(
								"Tedi did not return this turn's acceptance receipt",
							);
						snapshot.pending = { marker, turnId: accepted.run_id };
						observe(accepted.run_id, marker);
					} catch (error) {
						busy = false;
						throw error;
					}
				},
				recover,
				snapshot: () => structuredClone(snapshot),
				async close() {
					controller.abort();
					await done;
					events.end();
				},
			};
		},
	};
}
