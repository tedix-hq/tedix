import {
	isMachineChatTurn,
	isMachineWriteTool,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	MACHINE_REVIEW_TOOL,
	MACHINE_STORED_TOOL_NAMES,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	machineImageData,
	MachineToolRequesterSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	MACHINE_CALLS_PENDING_MESSAGE,
	MACHINE_BROWSER_PICTURE_MAX_CHARS,
	MACHINE_CLAIM_CALLS_MESSAGE,
	MACHINE_TOOL_RESULT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machine-constants";
import {
	BrowserAccessSchema,
	parseMachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_ATTEMPT_CHECKOUT_TOOLS,
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_ATTEMPT_ISOLATION_ENDED,
	MACHINE_CHECKOUT_ISOLATION,
	MACHINE_CHECKOUT_ISOLATION_KEY,
} from "@tedix/api-contract/schemas/machine-grants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { scrubText } from "@tedix/context-core/trace-safety";
import { resolveStoredLoginAuth } from "./auth-resolve";
import { fileDiscoveryCache } from "./discovery-cache";
import { TedixHomeClient } from "./home-client";
import { runStepToolMissing } from "./lane-heartbeat";
import type { MachineCommandContext } from "./lane-machine-workspace-commands";
import { readChatFiles } from "./machine-chat-files";
import type { MachineToolHandler } from "./machine-tool-handlers";
import { MACHINE_TOOL_CONNECTED_MS } from "./machine-tools-identity";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import {
	MACHINE_TOOLS_PAUSED_MESSAGE,
	type MachineToolAuditRecord,
	machineToolInputHash,
} from "./machine-tools-audit";
import { parseOptions } from "./options";
import { resolveCliSelectors, resolveCliTarget } from "./organization-target";
import { parseJson } from "./parse-json";
import { transientReadFailure } from "./read-retry";
import type { NativeToolContext } from "./work";
import { callConfiguredNativeTool } from "./work-native";

export const MACHINE_TOOL_CLAIM = "tedis.claim_machine_tool_calls";
/** How often a runner asks for calls, and how often after one arrived. */
export const MACHINE_TOOL_IDLE_MS = 10_000;
export const MACHINE_TOOL_ACTIVE_MS = 2_000;
const ACTIVE_WINDOW_MS = 120_000;
/** How long it stops asking after the server said it has no such tool. */
export const MACHINE_TOOL_UNAVAILABLE_MS = 3_600_000;
export const MACHINE_TOOL_FAILURE_LOG_MS = 60_000;
/** A call claimed over the connection arrives well within this time. */
export const MACHINE_CLAIM_ARRIVAL_MS = 3_000;
export const MACHINE_CONNECTION_PING_MS = 30_000;
/** An answer sent on the connection is confirmed well within this time. */
export const MACHINE_ANSWER_CONFIRM_MS = 30_000;
/** This many pings in a row without an answer mean the connection is dead. */
const MACHINE_CONNECTION_MISSED_PINGS = 3;
const MACHINE_CONNECTION_RETRY_MAX_MS = 60_000;
/** How often a running chat reply asks whether the person still waits for it. */
const CHAT_CHECK_MS = 3_000;
/** A check unanswered for this long counts as missed. */
const CHAT_CHECK_TIMEOUT_MS = 5_000;
/** This many missed checks in a row mean the computer is offline. */
const CHAT_CHECKS_MISSED = 3;
const CHAT_OFFLINE =
	"this computer lost its connection to Tedix, so the reply was stopped. Send the message again";

const OFFLINE_ERROR =
	/deadline|timed? ?out|ETIMEDOUT|ECONNRE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|fetch failed|unable to connect|FailedToOpenSocket/i;

const CHECKOUT_ENDED =
	"Not run: this task's Attempt has ended, or the Mac's owner switched off work in its own checkout";

/** Cuts an answer to the stored limit and says so when it did. */
function bound(text: string): string {
	if (text.length <= MACHINE_TOOL_RESULT_MAX_CHARS) return text;
	const note = `\n[cut: this answer had ${text.length} characters; narrow the request to see the rest]`;
	return `${text.slice(0, MACHINE_TOOL_RESULT_MAX_CHARS - note.length)}${note}`;
}

/** Answers one call with its handler; never throws. */
export async function answerMachineToolCall(
	handlers: Partial<Record<string, MachineToolHandler>>,
	tool: string,
	input: unknown,
	context?: MachineCommandContext,
): Promise<{ ok: true; result: string } | { ok: false; error: string }> {
	try {
		const handler = handlers[tool];
		const known = MACHINE_STORED_TOOL_NAMES.find((name) => name === tool);
		if (!handler || !known) throw new Error(`This machine has no ${tool}`);
		if (
			isRecord(input) &&
			Object.hasOwn(input, MACHINE_CHECKOUT_ISOLATION_KEY)
		) {
			const { [MACHINE_CHECKOUT_ISOLATION_KEY]: isolation, ...args } = input;
			if (isolation === MACHINE_ATTEMPT_ISOLATION_ENDED)
				throw new Error(CHECKOUT_ENDED);
			const attempt =
				isolation === MACHINE_ATTEMPT_ISOLATION &&
				MACHINE_ATTEMPT_CHECKOUT_TOOLS.includes(known);
			if (
				!context ||
				!(
					attempt ||
					(known === "run_command" && isolation === MACHINE_CHECKOUT_ISOLATION)
				)
			)
				throw new Error(
					"Runner does not support the requested checkout isolation",
				);
			input = args;
			context = {
				...context,
				...(attempt ? { attemptIsolation: true } : { checkoutIsolation: true }),
			};
		}
		const parsed = parseMachineToolInput(known, input);
		if (!parsed.ok) throw new Error(parsed.message);
		const result = await handler(parsed.input, context);
		if (known === "read_image") {
			if (!machineImageData(result))
				throw new Error("Invalid machine image preview");
			return { ok: true, result };
		}
		// A picture of the tab is checked as one and passes unchanged.
		if (
			known === "browser_tab" &&
			machineImageData(
				result,
				context?.largePicture && parsed.input.action === "take_picture"
					? MACHINE_BROWSER_PICTURE_MAX_CHARS
					: MACHINE_TOOL_RESULT_MAX_CHARS,
			)
		)
			return { ok: true, result };
		return { ok: true, result: bound(scrubText(result)) };
	} catch (error) {
		return {
			ok: false,
			error: scrubText(
				error instanceof Error ? error.message : String(error),
			).slice(0, 1_000),
		};
	}
}

export interface MachineToolClaimInput {
	reporterId: string;
	machineName: string;
	device?: { id: string; key: string };
	/** The terminals open here, so the server can say which to close. */
	terminals?: string[];
	/** Calls that waited here and are about to start. */
	recheck?: string[];
	limit: number;
	results?: Array<{
		callId: string;
		ok: boolean;
		result?: string;
		error?: string;
	}>;
}

/**
 * Asks for calls in-process under the owner's stored sign-in, the identity
 * that also reports this machine's runner health. A claim has no run, so it
 * cannot use a run's connection.
 */
export function machineToolConnection(
	scope: string[],
	organizationId?: string,
) {
	let context: NativeToolContext | undefined;
	return async (
		tool:
			| typeof MACHINE_TOOL_CLAIM
			| "tedis.claim_shared_browser_calls"
			| "tedis.report_dispatcher_health"
			| "tedis.get_runner_policy",
		input: Record<string, unknown>,
	): Promise<unknown> => {
		if (!context) {
			const { options } = parseOptions([...scope, "work"]);
			const { workspace } = resolveCliSelectors(options);
			const stored = await resolveStoredLoginAuth(workspace, {
				consentPrompt: false,
			});
			const auth = stored.auth;
			if (!auth)
				throw new Error(
					stored.loginError ?? "Machine tools need an existing owner login",
				);
			const url = options.urlExplicit
				? options.url
				: (auth.mcpUrl ?? options.url);
			const target = resolveCliTarget({
				url,
				command: "work",
				workspace,
				organization: options.organization,
				accessToken:
					(await auth.oauthProvider?.tokens())?.access_token ??
					auth.headers.Authorization?.replace(/^Bearer\s+/i, ""),
			});
			context = {
				organizationId,
				client: new TedixHomeClient({
					url,
					headers: { ...auth.headers, ...target.headers },
					oauthProvider: auth.oauthProvider,
					discoveryCache: fileDiscoveryCache(),
					timeoutMs: 20_000,
					trafficComponent: "machine-tools",
				}),
				nativeCacheScope: JSON.stringify([target.workspace, auth.source]),
				workspace: target.workspace,
				mcpUrl: url,
				bootstrapCache: fileNativeBootstrapCache(),
			};
		}
		return callConfiguredNativeTool(context, tool, input);
	};
}
export function createMachineToolClaimer(scope: string[]) {
	const call = machineToolConnection(scope);
	return (input: MachineToolClaimInput) =>
		call(MACHINE_TOOL_CLAIM, { ...input });
}

/** The part of a WebSocket the machine's connection uses. */
export interface MachineSocket {
	send(text: string): void;
	close(): void;
	addEventListener(
		type: "open" | "message" | "close" | "error",
		listener: (event: {
			data?: unknown;
			code?: number;
			reason?: string;
		}) => void,
	): void;
}

/** Opens the connection with the ticket as the offered protocol. */
export const openMachineSocket = (url: string, ticket: string): MachineSocket =>
	new WebSocket(url, [`bearer-${ticket}`]) as unknown as MachineSocket;

function requester(
	value: unknown,
): Pick<MachineToolAuditRecord, "requestedBy"> {
	const parsed = MachineToolRequesterSchema.safeParse(value);
	return parsed.success ? { requestedBy: parsed.data } : {};
}

type MachineToolOutcome = NonNullable<MachineToolClaimInput["results"]>[number];

/**
 * The claim-and-answer loop. `cycle` does one round and returns how long to
 * wait before the next; nothing it does can fail a run.
 *
 * When a claim's answer offers a connection, the loop opens it: calls then
 * arrive over the socket and are answered on it. While no connection is open
 * (the server offers none, or it dropped) the loop polls as it always has,
 * and each poll that offers a connection is a chance to open it again.
 */
export function createMachineToolsLoop(options: {
	reporterId: string;
	machineName: string;
	claim: (input: MachineToolClaimInput) => Promise<unknown>;
	handlers: Partial<Record<string, MachineToolHandler>>;
	writeUnavailable?: () => string | undefined;
	/** Holds a write while the machine cannot yet say whether it may run. */
	writeHeld?: () => Promise<void> | undefined;
	/** True while the owner paused machine tools: new calls fail at once. */
	paused?: () => boolean;
	/** Tool name and outcome only: never an input or an answer. */
	log: (event: string, reason: string) => void;
	/** Records each answered call on this machine. */
	audit?: (record: MachineToolAuditRecord) => void;
	/** Opens the connection; without it the loop only polls. */
	openSocket?: (url: string, ticket: string) => MachineSocket;
	/** For a shared-browser connection, publish the current tabs instead of polling. */
	sharedBrowserTabs?: () => string[] | undefined;
	/** Shorter waits between a chat reply's checks, for a test. */
	chatCheck?: { everyMs: number; timeoutMs: number };
	/** Called when the connection closes, so the next poll need not wait. */
	onConnectionClosed?: () => void;
	/** Move up the next poll while a command can be stopped. */
	onCommandStarted?: () => void;
	/** When the newest call still running started; undefined once none runs. */
	onRunningChange?: (newestStartedAt: number | undefined) => void;
}) {
	const running = new Set<Promise<void>>();
	/** When each running call started. */
	const runningCalls = new Map<string, number>();
	const commands = new Map<string, Promise<void>>();
	const shutdown = new AbortController();
	let finished: MachineToolOutcome[] = [];
	const pendingChatText = new Map<string, MachineToolOutcome>();
	let lastCallAt = Number.NEGATIVE_INFINITY;
	let failures = 0;
	let failureLoggedAt = Number.NEGATIVE_INFINITY;
	const claimCauses = new Map<string, number>();
	let lastClaimError = "";
	let deferred = false;
	/** The socket being opened or open, and whether it is open. */
	let socket: MachineSocket | undefined;
	let connected = false;
	let closeConnection = () => {};
	let requestPending = () => {};
	/** When calls were last asked for over the connection. */
	let askedAt = Number.NEGATIVE_INFINITY;
	/** Set while this process is about to leave: it asks for no more calls. */
	let leaving = false;
	/** Answers sent on the socket that the server has not confirmed yet. */
	const unconfirmed = new Map<
		string,
		{ outcome: MachineToolOutcome; sentAt: number }
	>();
	let dialFailures = 0;
	let nextDialAt = Number.NEGATIVE_INFINITY;

	function runningChanged() {
		try {
			options.onRunningChange?.(
				runningCalls.size ? Math.max(...runningCalls.values()) : undefined,
			);
		} catch {
			// A report that fails must not stop the call.
		}
	}

	/** Starts the calls a claim handed over. */
	function take(value: unknown) {
		for (const call of isRecord(value) && Array.isArray(value.calls)
			? value.calls
			: [])
			if (isRecord(call) && typeof call.callId === "string")
				answer(call, call.callId);
	}

	/** Asks whether a call that waited here may still start; throws when not. */
	async function recheck(callId: string) {
		let value: unknown;
		try {
			value = await options.claim({
				reporterId: options.reporterId,
				machineName: options.machineName,
				limit: 1,
				recheck: [callId],
			});
		} catch {
			// Answered below like a reply that does not say.
		}
		take(value);
		const ended = isRecord(value) ? value.endedCalls : undefined;
		if (!Array.isArray(ended))
			throw new Error(
				"Tedix could not confirm that this command may still run after it waited for another one, so nothing was run. Try again in a minute",
			);
		if (ended.includes(callId)) throw new Error(CHECKOUT_ENDED);
	}

	/**
	 * Ends a chat reply's program soon after the person stops the reply or this
	 * computer goes offline, so it does not go on using their plan.
	 */
	function watchChatReply(callId: string, reply: AbortController) {
		let missed = 0;
		const check = async () => {
			try {
				const value = await Promise.race([
					options.claim({
						reporterId: options.reporterId,
						machineName: options.machineName,
						limit: 1,
						recheck: [callId],
					}),
					new Promise<never>((_, reject) =>
						setTimeout(
							() => reject(new Error("ETIMEDOUT")),
							options.chatCheck?.timeoutMs ?? CHAT_CHECK_TIMEOUT_MS,
						),
					),
				]);
				missed = 0;
				take(value);
				if (
					isRecord(value) &&
					Array.isArray(value.endedCalls) &&
					value.endedCalls.includes(callId)
				)
					reply.abort(null);
			} catch (error) {
				// Any other refusal still came from Tedix, so the computer is online.
				missed = OFFLINE_ERROR.test(String(error)) ? missed + 1 : 0;
				if (missed >= CHAT_CHECKS_MISSED) reply.abort(new Error(CHAT_OFFLINE));
			}
			if (!reply.signal.aborted && runningCalls.has(callId)) next();
		};
		let timer: ReturnType<typeof setTimeout>;
		const next = () => {
			timer = setTimeout(
				() => void check(),
				options.chatCheck?.everyMs ?? CHAT_CHECK_MS,
			);
		};
		next();
		return () => clearTimeout(timer);
	}

	function answer(call: Record<string, unknown>, callId: string) {
		if (runningCalls.has(callId) || shutdown.signal.aborted) return;
		const localChat = call.tool === MACHINE_LOCAL_CHAT_TURN_TOOL;
		let lastUpdate = 0;
		const onChatText = (text: string) => {
			const now = Date.now();
			if (now - lastUpdate < 2_000) return;
			lastUpdate = now;
			const update = { callId, ok: true, partial: true as const, result: text };
			if (connected && socket) {
				try {
					socket.send(JSON.stringify(update));
					return;
				} catch {
					// The next poll can carry an absolute snapshot of the reply.
				}
			}
			pendingChatText.set(callId, update);
		};
		lastCallAt = Date.now();
		const startedAt = lastCallAt;
		const tool = String(call.tool);
		runningCalls.set(callId, startedAt);
		runningChanged();
		const reply = isMachineChatTurn(tool) ? new AbortController() : undefined;
		const signal = reply
			? AbortSignal.any([shutdown.signal, reply.signal])
			: shutdown.signal;
		const unwatch = reply && watchChatReply(callId, reply);
		const run = async () => {
			const write = isMachineWriteTool(tool);
			const held =
				write && !options.paused?.() ? options.writeHeld?.() : undefined;
			if (held) await held;
			const unavailable = shutdown.signal.aborted
				? "The runner on this computer is restarting, so nothing was run. Try again in a minute"
				: options.paused?.()
					? MACHINE_TOOLS_PAUSED_MESSAGE
					: write && options.writeUnavailable?.();
			if (unavailable) return { ok: false as const, error: unavailable };
			return answerMachineToolCall(options.handlers, tool, call.input, {
				callId,
				...requester(call.requestedBy),
				...(call.largePicture === true ? { largePicture: true as const } : {}),
				...(Array.isArray(call.chatFiles)
					? {
							chatFiles: () => readChatFiles(call.chatFiles, signal),
						}
					: {}),
				signal,
				recheck: () => recheck(callId),
				onChatText:
					localChat || tool === "run_command" ? onChatText : undefined,
				commandSession:
					typeof call.commandSession === "string"
						? call.commandSession
						: undefined,
				browserOrganizationId:
					typeof call.browserOrganizationId === "string"
						? call.browserOrganizationId
						: undefined,
				browserMessageAt:
					typeof call.browserMessageAt === "number"
						? call.browserMessageAt
						: undefined,
				browserAccess: BrowserAccessSchema.safeParse(call.browserAccess).data,
			});
		};
		const work = run()
			.then((answered) => {
				pendingChatText.delete(callId);
				const ended = reply?.signal.aborted === true;
				const outcome =
					ended && !answered.ok && reply.signal.reason instanceof Error
						? { ok: false as const, error: reply.signal.reason.message }
						: answered;
				const result = { callId, ...outcome };
				if (ended && reply.signal.reason === null) {
					// Nobody waits for a stopped reply.
				} else if (connected && socket) {
					unconfirmed.set(callId, { outcome: result, sentAt: Date.now() });
					try {
						socket.send(JSON.stringify(result));
					} catch {
						// The close that follows moves it to the next claim.
					}
				} else finished.push(result);
				try {
					options.log(
						"machine-tool-answered",
						`${tool.slice(0, 40)} ${outcome.ok ? "ok" : "failed"}`,
					);
				} catch {
					// A logging failure must not prevent the audit from being recorded.
				}
				try {
					options.audit?.({
						callId,
						tool: tool.slice(0, 40),
						inputSha256: machineToolInputHash(call.input),
						write: isMachineWriteTool(tool),
						...requester(call.requestedBy),
						ok: outcome.ok,
						startedAt: new Date(startedAt).toISOString(),
						durationMs: Date.now() - startedAt,
						...(outcome.ok ? {} : { error: outcome.error.slice(0, 300) }),
					});
				} catch {
					// Audit is best effort; the command must still settle.
				}
			})
			.finally(() => {
				unwatch?.();
				runningCalls.delete(callId);
				runningChanged();
				running.delete(work);
				commands.delete(callId);
			});
		running.add(work);
		if (
			call.tool === "run_command" ||
			call.tool === MACHINE_REVIEW_TOOL ||
			localChat
		) {
			commands.set(callId, work);
			options.onCommandStarted?.();
		}
	}

	function dial(url: string, ticket: string) {
		let opened: MachineSocket;
		try {
			opened = options.openSocket!(url, ticket);
		} catch {
			options.log("machine-connection-failed", "open failed; polling");
			dialFailed();
			return;
		}
		socket = opened;
		let unansweredPings = 0;
		let pinging: ReturnType<typeof setInterval> | undefined;
		let closed = false;
		let pingedAt = Date.now();
		const close = (cause: string) => {
			if (closed) return;
			closed = true;
			clearInterval(pinging);
			try {
				opened.close();
			} catch {
				// Already closed.
			}
			if (socket !== opened) return;
			socket = undefined;
			// An answer the server never confirmed goes with the next claim.
			for (const { outcome } of unconfirmed.values()) finished.push(outcome);
			unconfirmed.clear();
			dialFailed();
			const wasConnected = connected;
			connected = false;
			options.log(
				wasConnected
					? "machine-connection-closed"
					: "machine-connection-failed",
				`${cause}; ${cause === "shutdown" ? "stopping" : "polling"}`,
			);
			options.onConnectionClosed?.();
		};
		closeConnection = () => close("shutdown");
		const requestCalls = () => {
			// Not asked for, a call stays queued for the process that follows.
			if (leaving) return;
			const tabs = options.sharedBrowserTabs?.();
			if (options.sharedBrowserTabs && !tabs) return;
			askedAt = Date.now();
			try {
				opened.send(
					tabs ? JSON.stringify({ tabs }) : MACHINE_CLAIM_CALLS_MESSAGE,
				);
			} catch {
				close("claim send failed");
			}
		};
		requestPending = () => {
			if (!closed && connected) requestCalls();
		};
		opened.addEventListener("open", () => {
			if (closed) return;
			connected = true;
			pingedAt = Date.now();
			dialFailures = 0;
			options.log("machine-connection-open", options.machineName);
			requestCalls();
			pinging = setInterval(() => {
				const gap = Date.now() - pingedAt;
				pingedAt = Date.now();
				// A suspended timer must give the socket a fresh chance to answer.
				if (gap > MACHINE_CONNECTION_PING_MS * 2) {
					unansweredPings = 0;
					options.log("machine-connection-resumed", `timer gap ${gap}ms`);
					requestCalls();
				}
				if (unansweredPings >= MACHINE_CONNECTION_MISSED_PINGS)
					return close("ping timeout");
				unansweredPings += 1;
				try {
					opened.send("ping");
				} catch {
					close("ping send failed");
				}
			}, MACHINE_CONNECTION_PING_MS);
		});
		opened.addEventListener("message", ({ data }) => {
			if (closed) return;
			if (data === MACHINE_CALLS_PENDING_MESSAGE) {
				requestCalls();
				return;
			}
			if (data === "pong") {
				unansweredPings = 0;
				return;
			}
			const message = typeof data === "string" ? parseJson(data) : undefined;
			if (!isRecord(message)) return;
			if (typeof message.answered === "string")
				unconfirmed.delete(message.answered);
			else if (typeof message.callId === "string")
				answer(message, message.callId);
		});
		opened.addEventListener("close", (event) =>
			close(
				`remote close ${event.code ?? "unknown"}: ${scrubText(event.reason ?? "").slice(0, 200)}`,
			),
		);
		opened.addEventListener("error", () => close("socket error"));
	}

	/** Waits longer after each failure, at a random point of the wait. */
	function dialFailed() {
		dialFailures += 1;
		nextDialAt =
			Date.now() +
			Math.min(
				MACHINE_CONNECTION_RETRY_MAX_MS,
				1_000 * 2 ** Math.min(dialFailures - 1, 10),
			) *
				(0.5 + Math.random() / 2);
	}

	async function cycle(): Promise<number> {
		if (options.sharedBrowserTabs && socket) {
			const timedOut = [...unconfirmed.values()].some(
				({ sentAt }) => Date.now() - sentAt >= MACHINE_ANSWER_CONFIRM_MS,
			);
			if (!options.paused?.() && !timedOut) return MACHINE_TOOL_CONNECTED_MS;
			closeConnection();
		}
		// The server never confirms an answer it refused or failed to store. The
		// claim takes it instead, so it cannot keep this process from leaving.
		for (const [callId, { outcome, sentAt }] of unconfirmed) {
			if (Date.now() - sentAt < MACHINE_ANSWER_CONFIRM_MS) continue;
			unconfirmed.delete(callId);
			finished.push(outcome);
		}
		const sending = [...finished, ...pendingChatText.values()].slice(0, 20);
		let value: unknown;
		try {
			value = await options.claim({
				reporterId: options.reporterId,
				machineName: options.machineName,
				limit: 5,
				...(sending.length ? { results: sending } : {}),
			});
		} catch (error) {
			const message = scrubText(
				error instanceof Error ? error.message : String(error),
			).slice(0, 300);
			if (runStepToolMissing(message)) {
				options.log("machine-tools-unavailable", message);
				return MACHINE_TOOL_UNAVAILABLE_MS;
			}
			if (message.includes("deferred-dark-wake")) {
				if (!deferred)
					options.log(
						"machine-tools-deferred",
						"dark wake; waiting for sign-in access",
					);
				deferred = true;
				return MACHINE_TOOL_CONNECTED_MS;
			}
			const cause = message.includes("Database temporarily unavailable")
				? "database unavailable"
				: /deadline|ETIMEDOUT/i.test(message)
					? "claim deadline"
					: /ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(message)
						? "network"
						: /FORBIDDEN|UNAUTHORIZED/.test(message)
							? "authorization"
							: /policy|approval|grant/i.test(message)
								? "policy unavailable"
								: "claim error";
			lastClaimError = message;
			claimCauses.set(cause, (claimCauses.get(cause) ?? 0) + 1);
			failures += 1;
			const transient =
				transientReadFailure(error) ||
				/ENOTFOUND|Autonomous action policy is unavailable|automatic approval could not be recorded|human_mcp_grant_unavailable/i.test(
					message,
				);
			// Said again each minute, so a long outage is not one old line.
			if (
				(!transient || failures >= 4) &&
				Date.now() - failureLoggedAt >= MACHINE_TOOL_FAILURE_LOG_MS
			) {
				failureLoggedAt = Date.now();
				options.log("machine-tools-failed", message);
			}
			return transient
				? Math.min(60_000, 1_000 * 2 ** Math.min(failures - 1, 10)) *
						(0.5 + Math.random() / 2)
				: MACHINE_TOOL_IDLE_MS;
		}
		if (deferred)
			options.log(
				"machine-tools-resumed",
				"sign-in access available after dark wake",
			);
		deferred = false;
		if (failures)
			options.log(
				Number.isFinite(failureLoggedAt)
					? "machine-tools-recovered"
					: "machine-tools-retried",
				`after ${failures} claims: ${[...claimCauses].map(([cause, count]) => `${cause} (${count})`).join(", ")}; last: ${lastClaimError}`,
			);
		failures = 0;
		claimCauses.clear();
		failureLoggedAt = Number.NEGATIVE_INFINITY;
		finished = finished.filter((result) => !sending.includes(result));
		for (const result of sending)
			if (pendingChatText.get(result.callId) === result)
				pendingChatText.delete(result.callId);
		take(value);
		const offered = isRecord(value) ? value.connection : undefined;
		if (options.paused?.()) {
			// Paused: no open connection, so nothing arrives between polls.
			if (socket) closeConnection();
			return MACHINE_TOOL_IDLE_MS;
		}
		if (
			options.openSocket &&
			!socket &&
			Date.now() >= nextDialAt &&
			isRecord(offered) &&
			typeof offered.url === "string" &&
			typeof offered.ticket === "string"
		)
			dial(offered.url, offered.ticket);
		if (commands.size) return MACHINE_TOOL_ACTIVE_MS;
		if (connected) return MACHINE_TOOL_CONNECTED_MS;
		return Date.now() - lastCallAt < ACTIVE_WINDOW_MS
			? MACHINE_TOOL_ACTIVE_MS
			: MACHINE_TOOL_IDLE_MS;
	}

	/** True when no call is being answered and no answer waits to be sent. */
	const idle = () =>
		running.size === 0 && finished.length === 0 && unconfirmed.size === 0;

	/**
	 * True once this process can leave without losing a call: none is running
	 * and none it claimed can still be on its way. The server hands each call
	 * out once, so one that arrives after the process left would never run.
	 * False when it is busy; it then goes on serving as before.
	 */
	async function leave(): Promise<boolean> {
		// The server also hands out waiting calls when a connection opens.
		if (!idle() || (socket && !connected)) return false;
		leaving = true;
		const arrived = askedAt + MACHINE_CLAIM_ARRIVAL_MS - Date.now();
		if (arrived > 0) await new Promise((done) => setTimeout(done, arrived));
		if (idle()) return true;
		leaving = false;
		requestPending();
		return false;
	}

	return {
		cycle,
		updateSharedBrowserTabs: () => requestPending(),
		inFlight: () => Promise.all(running),
		idle,
		leave,
		/** Closes the connection; the loop is not used afterwards. */
		close: () => closeConnection(),
		stopCommands: async () => {
			shutdown.abort();
			await Promise.all(commands.values());
		},
	};
}
