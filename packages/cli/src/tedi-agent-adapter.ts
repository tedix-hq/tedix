import { MAX_TEDI_TURN_MINUTES } from "@tedix/api-contract/schemas/tedi-turn-time-limit";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { createHash } from "node:crypto";
import type {
	AgentAdapter,
	AgentCapabilities,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { agentFailure, credentialExpired } from "./agent-failure";
import { AgentEvents } from "./agent-runtime";

function tediRequestId(marker: string) {
	return createHash("sha256").update(marker).digest("hex");
}

/** Sign-in and permission refusals: trying again cannot change the answer. */
export function tediAccessRefused(error: unknown): boolean {
	for (let cause = error; cause instanceof Error; cause = cause.cause)
		if (
			agentFailure(cause, "turn").kind === "auth" ||
			credentialExpired.test(cause.message) ||
			/\b(?:FORBIDDEN|UNAUTHORIZED|insufficient_scope|permission denied|not authorized|tedix login)\b|\((?:401|403)\)/i.test(
				cause.message,
			)
		)
			return true;
	return false;
}

/**
 * This process may no longer read the turn, or could not until its own time ran
 * out. The tedi may still be working, so this is not a failure of the task.
 */
export class TediContactLost extends Error {
	readonly kind = "transport_interrupted";
	constructor(turn: string, cause: unknown) {
		super(
			`Lost contact with ${turn}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
	}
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
	/** The server starts one turn per `client_request_id`, however often it is sent. */
	sendTurn(input: object): Promise<unknown>;
	/** The run a request started, or undefined when the server has none. */
	findRun(requestId: string, signal: AbortSignal): Promise<string | undefined>;
	readTurn(runId: string, signal: AbortSignal): Promise<unknown>;
	wait(ms: number, signal: AbortSignal): Promise<unknown>;
}): AgentAdapter {
	return {
		capabilities: tediCapabilities,
		probe: async () => {
			await provider.findRun(tediRequestId("probe"), provider.deadline);
			return { installed: true, signedIn: null, models: null, quota: null };
		},
		async openSession(options) {
			if (options.resume && options.resume.sessionId !== provider.sessionKey)
				throw new Error("Tedi resume belongs to a different session");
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
			let refused: { marker: string; error: unknown } | undefined;
			// A failed or unusable read says nothing about the cloud turn, which
			// works on in the checkout this process keeps open. On 26 Dec 2026 one
			// such read after a restart closed the checkout under a working tedi.
			const untilRead = async <T>(
				turn: string,
				read: () => Promise<T>,
			): Promise<T> => {
				let delay = 3_000;
				let unread: { error: unknown } | undefined;
				try {
					for (;;) {
						signal.throwIfAborted();
						try {
							return await read();
						} catch (error) {
							signal.throwIfAborted();
							if (tediAccessRefused(error))
								throw new TediContactLost(turn, error);
							unread = { error };
						}
						await provider.wait(delay, signal);
						delay = Math.min(delay * 2, 15_000);
					}
				} catch (error) {
					if (unread && provider.deadline.aborted)
						throw new TediContactLost(turn, unread.error);
					throw error;
				}
			};
			const observe = (turnId: string, marker: string) => {
				if (watching === turnId) return;
				watching = turnId;
				busy = true;
				events.push({ type: "turn_started", turnId, marker });
				done = (async () => {
					for (;;) {
						signal.throwIfAborted();
						await provider.wait(3_000, signal);
						const reply = await untilRead(`Tedi turn ${turnId}`, async () => {
							const read = await provider.readTurn(turnId, signal);
							if (read === null) return null;
							if (!isRecord(read) || read.runId !== turnId)
								throw new Error("Invalid Tedi turn observation");
							return read;
						});
						signal.throwIfAborted();
						events.push({ type: "session_status", status: "running" });
						if (reply === null) continue;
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
									provider.deadline.aborted &&
										!(error instanceof TediContactLost)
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
				if (refused?.marker === marker) throw refused.error;
				const recovered =
					(snapshot.pending?.marker === marker
						? snapshot.pending.turnId
						: undefined) ??
					(await untilRead("the Tedi turn just sent", () =>
						provider.findRun(tediRequestId(marker), signal),
					));
				signal.throwIfAborted();
				if (!recovered) return "unknown" as const;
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
					refused = undefined;
					try {
						const requestId = tediRequestId(marker);
						const accepted = await provider.sendTurn({
							session_key: snapshot.sessionId,
							client_request_id: requestId,
							text,
							time_limit_minutes: MAX_TEDI_TURN_MINUTES,
						});
						if (
							!isRecord(accepted) ||
							// A turn that ended while no process watched answers `ok` alone.
							(accepted.accepted !== true && accepted.ok !== true) ||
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
						if (tediAccessRefused(error)) refused = { marker, error };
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
