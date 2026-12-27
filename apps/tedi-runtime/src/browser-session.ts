import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type {
	BrowserHostnamePolicy,
	BrowserSessionPolicy,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	Browser,
	BrowserConnector,
	type BrowserConnectorSessionOptions,
	type BrowserBinding,
	type BrowserLiveView,
	browserRun,
	DurableBrowserSessionStore,
	type ListableBrowserSessionStore,
	type QuickActionBinding,
} from "agents/browser";
import {
	createBrowserRuntime,
	createQuickActionTools,
} from "agents/browser/ai";
import { browserTool } from "agents/browser/ai-sdk";
import { type ToolSet, tool } from "ai";
import { z } from "zod";
import {
	type BrowserEgressDecision,
	type PersistentBrowserEgress,
	persistentBrowserEgress,
} from "./browser-egress-policy";
import {
	browserChatTransport,
	refuseBrowserControl,
} from "./browser-chat-transport";
import { browserInteractionTools } from "./browser-interaction-tools";
import {
	BROWSER_RESTARTED_NOTE,
	SDK_RESTARTED_NOTICE,
	withBrowserExecuteUsage,
} from "./browser-session-usage";

/** Why a persistent browser was closed. */
export type BrowserSessionCloseReason =
	| "tedi_request"
	| "takeover_closed"
	| "egress_changed"
	| "login_ended"
	| "operator_end";

/** The DO-installed browser's storage name; the configured name labels events. */
const TEDI_BROWSER_NAME = "tedi";

/**
 * A persistent browser's observed window grew (`active`) or ended (`closed`).
 * Host-side only: feeds the budget store's persistent-minute accounting.
 */
export type BrowserSessionWindowEvent =
	| {
			kind: "active";
			sessionId: string;
			startedAt: number;
			lastSeenAt: number;
			keepAliveMs: number;
	  }
	| { kind: "closed"; sessionId: string; endedAt: number };

/**
 * A persistent browser's lifecycle, for the run ledger. `sessionId` is the
 * Browser Run id: host-side only, never returned to the model.
 */
export type BrowserSessionLifecycleEvent =
	| {
			kind: "opened" | "reused" | "restarted";
			name: string;
			sessionId: string;
			allowedDomains: string[] | null;
	  }
	| {
			kind: "closed";
			name: string;
			sessionId?: string;
			reason: BrowserSessionCloseReason;
	  };

/**
 * The run-ledger row for a lifecycle event. Open, reuse and restart ids are
 * stable per run and session, so a browser reused by many calls in one run
 * records one `reused` row.
 */
export function browserSessionRuntimeEvent(
	event: BrowserSessionLifecycleEvent,
	turn: { tediId: string; runId: string; conversationId: string },
	now: Date = new Date(),
): TediRuntimeEvent {
	const { kind, ...payload } = event;
	return {
		id:
			kind === "closed"
				? `${turn.runId}:browser-session:closed:${event.name}:${now.getTime()}`
				: `${turn.runId}:browser-session:${kind}:${event.sessionId}`,
		tediId: turn.tediId,
		kind: `browser.session.${kind}`,
		conversationId: turn.conversationId,
		runId: turn.runId,
		payload,
		runtime: { backend: "cloudflare-agents" },
		createdAt: now.toISOString(),
	};
}

/** Durable key-value slot for the guardrails a browser was launched with. */
export interface BrowserLaunchMarkerStore {
	get(key: string): Promise<unknown> | unknown;
	put(key: string, value: string): Promise<void> | void;
}

/**
 * The tedi's browser, whichever session mode its tool policy selects. The
 * caller applies the tool gates separately.
 */
export interface TediBrowserSession {
	readonly mode: BrowserSessionPolicy["mode"];
	/** Changes whenever the policy would build a different session. */
	readonly signature: string;
	readonly tools: ToolSet;
	/**
	 * The egress verdict for browser_execute, whose CDP code cannot be
	 * inspected per call. `null` allows it (persistent mode enforces the
	 * allowlist as Browser Run guardrails); `undefined` leaves the per-call
	 * policy in charge.
	 */
	readonly executeEgress?: Extract<
		BrowserEgressDecision,
		{ decision: "deny" }
	> | null;
	/** Persistent mode: the hostname guardrails every launch carries. */
	readonly allowedDomains?: string[];
	/** Live View for the durable session's tabs; host-side only. */
	liveView(): Promise<BrowserLiveView | undefined>;
	/** Id of the durable session, without creating one. */
	currentSessionId(): Promise<string | undefined>;
	/** Returns false when there was no browser to close. */
	close(reason: BrowserSessionCloseReason): Promise<boolean>;
}

export interface TediBrowserSessionOptions {
	ctx: DurableObjectState;
	browser: BrowserBinding & QuickActionBinding;
	loader: WorkerLoader;
	policy: BrowserSessionPolicy | undefined;
	/** Organization then tedi `browserEgress`. */
	hostnamePolicies?: readonly (BrowserHostnamePolicy | undefined)[];
	/**
	 * The named Browser installed through the tedi DO's Lifecycle. When absent
	 * (tests), one is built over {@link TediBrowserSessionOptions.store}.
	 */
	namedBrowser?: Browser;
	/** Defaults to the DO's own storage; ignored when `namedBrowser` is set. */
	store?: ListableBrowserSessionStore;
	chat?: { key: string; control: BrowserBinding };
	/** Defaults to the DO's own storage. */
	launchMarkers?: BrowserLaunchMarkerStore;
	/** Persistent mode: every open, reuse, restart and close. */
	onLifecycle?: (event: BrowserSessionLifecycleEvent) => Promise<void> | void;
	/** Persistent mode: lifetime observations for budget accounting. */
	onWindow?: (event: BrowserSessionWindowEvent) => Promise<void> | void;
	/** Test seam for the SDK's persistent browser tool. */
	persistentTool?: typeof browserTool;
}

/**
 * The tedi's named persistent Browser, for `Lifecycle.use()` on the DO.
 * Provider options read the current policy at each launch, so keep-alive and
 * guardrails follow config without rebuilding the capability.
 */
export function createTediBrowser(options: {
	binding: BrowserBinding;
	keepAliveMs(): number | undefined;
	guardrails(): { allowedDomains: string[] } | undefined;
}): Browser {
	return new Browser({
		name: TEDI_BROWSER_NAME,
		provider: browserRun(options.binding, {
			get keepAliveMs() {
				return options.keepAliveMs();
			},
			get guardrails() {
				return options.guardrails();
			},
		}),
	});
}

function persistentEgressKey(egress: PersistentBrowserEgress): string {
	if (!egress.enforceable) return `refused-${egress.reason}`;
	return egress.allowedDomains
		? `allow=${egress.allowedDomains.join(",")}`
		: "open";
}

export function browserSessionSignature(
	policy: BrowserSessionPolicy | undefined,
	hostnamePolicies: readonly (BrowserHostnamePolicy | undefined)[] = [],
): string {
	if (policy?.mode !== "persistent") return "dynamic";
	const base = `persistent:${policy.name}:${policy.keepAliveMs}`;
	const egress = persistentBrowserEgress(hostnamePolicies);
	return egress.enforceable && !egress.allowedDomains
		? base
		: `${base}:${persistentEgressKey(egress)}`;
}

export function createTediBrowserSession(
	options: TediBrowserSessionOptions,
): TediBrowserSession {
	const { policy } = options;
	const hostnamePolicies = options.hostnamePolicies ?? [];
	const signature = browserSessionSignature(policy, hostnamePolicies);
	if (policy?.mode !== "persistent") {
		const { chat } = options;
		const session: BrowserConnectorSessionOptions = {
			mode: "dynamic",
			key: chat?.key,
		};
		const store = new DurableBrowserSessionStore(options.ctx.storage);
		const runtime = createBrowserRuntime({
			ctx: options.ctx,
			browser: chat ? browserChatTransport(options.browser) : options.browser,
			loader: options.loader,
			name: "tedi-native-browser",
			quickActions: { maxChars: 0 },
			session,
			store,
		});
		const control = chat
			? new BrowserConnector(options.ctx, {
					browser: chat.control,
					session,
					store,
				})
			: runtime.connector;
		return {
			mode: "dynamic",
			signature,
			tools: {
				...withBrowserExecuteUsage(runtime.tools, "dynamic", Boolean(chat)),
				...browserInteractionTools(runtime.tools, "dynamic"),
			},
			liveView: () => control.liveView({ mode: "tab" }),
			currentSessionId: async () =>
				(await runtime.connector.sessionInfo())?.sessionId,
			close: async () => {
				await runtime.connector.closeSession();
				return true;
			},
		};
	}
	const egress = persistentBrowserEgress(hostnamePolicies);
	const allowedDomains = egress.enforceable ? egress.allowedDomains : undefined;
	const browser =
		options.namedBrowser ??
		new Browser({
			name: options.chat?.key ?? `tedi-${policy.name}`,
			provider: browserRun(
				options.chat ? refuseBrowserControl(options.browser) : options.browser,
				{
					keepAliveMs: policy.keepAliveMs,
					...(allowedDomains ? { guardrails: { allowedDomains } } : {}),
				},
			),
			store:
				options.store ?? new DurableBrowserSessionStore(options.ctx.storage),
		});
	const markers = options.launchMarkers ?? options.ctx.storage;
	const markerKey = `tedi-browser-launch:${browser.name}`;
	const lastSessionKey = `tedi-browser-last-session:${browser.name}`;
	const emit = async (event: BrowserSessionLifecycleEvent) => {
		try {
			await options.onLifecycle?.(event);
		} catch (error) {
			console.warn("[browser-session] lifecycle record failed", {
				exception: exceptionTopology(error),
			});
		}
	};
	const close = async (reason: BrowserSessionCloseReason) => {
		const stored = await markers.get(lastSessionKey);
		const closing = typeof stored === "string" ? stored : undefined;
		const closed = await browser.close();
		if (closed) {
			if (closing) {
				await options.onWindow?.({
					kind: "closed",
					sessionId: closing,
					endedAt: Date.now(),
				});
			}
			await emit({
				kind: "closed",
				name: policy.name,
				...(closing ? { sessionId: closing } : {}),
				reason,
			});
		}
		return closed;
	};
	// Guardrails are fixed when Browser Run launches a session, so a browser
	// launched under other guardrails must not be reattached.
	let launchChecked: Promise<void> | undefined;
	const ensureLaunchGuardrails = () => {
		launchChecked ??= (async () => {
			const previous = await markers.get(markerKey);
			if (previous === signature) return;
			if (previous !== undefined) await close("egress_changed");
			await markers.put(markerKey, signature);
		})().catch((error: unknown) => {
			launchChecked = undefined;
			throw error;
		});
		return launchChecked;
	};
	const execute = (options.persistentTool ?? browserTool)({
		browser,
		loader: options.loader,
	});
	const tools: ToolSet = {
		...createQuickActionTools({ browser: options.browser, maxChars: 0 }),
		browser_execute: {
			...execute,
			execute: async (input, toolOptions) => {
				await ensureLaunchGuardrails();
				const resolved = await browser.resolve();
				let active = resolved;
				const previous = await markers.get(lastSessionKey);
				const kind = resolved.restarted
					? "restarted"
					: previous === resolved.sessionId
						? "reused"
						: "opened";
				if (typeof previous === "string" && previous !== resolved.sessionId) {
					await options.onWindow?.({
						kind: "closed",
						sessionId: previous,
						endedAt: Date.now(),
					});
				}
				await markers.put(lastSessionKey, resolved.sessionId);
				await emit({
					kind,
					name: policy.name,
					sessionId: resolved.sessionId,
					allowedDomains: allowedDomains ?? null,
				});
				try {
					const output = await execute.execute(input, toolOptions);
					const sdkRestarted =
						output.notice?.includes(SDK_RESTARTED_NOTICE) === true;
					if (!sdkRestarted && !resolved.restarted) return output;
					if (sdkRestarted) {
						active = await browser.resolve();
						await markers.put(lastSessionKey, active.sessionId);
						if (active.sessionId !== resolved.sessionId) {
							await options.onWindow?.({
								kind: "closed",
								sessionId: resolved.sessionId,
								endedAt: Date.now(),
							});
						}
					}
					if (kind !== "restarted" || active.sessionId !== resolved.sessionId) {
						await emit({
							kind: "restarted",
							name: policy.name,
							sessionId: active.sessionId,
							allowedDomains: allowedDomains ?? null,
						});
					}
					return {
						...output,
						notice: output.notice
							? `${BROWSER_RESTARTED_NOTE} ${output.notice}`
							: BROWSER_RESTARTED_NOTE,
					};
				} finally {
					await options.onWindow?.({
						kind: "active",
						sessionId: active.sessionId,
						startedAt: active.createdAt,
						lastSeenAt: Date.now(),
						keepAliveMs: policy.keepAliveMs,
					});
				}
			},
		} as ToolSet[string],
	};
	return {
		mode: "persistent",
		signature,
		tools: {
			...withBrowserExecuteUsage(tools, "persistent", Boolean(options.chat)),
			...browserInteractionTools(tools, "persistent"),
		},
		executeEgress: egress.enforceable
			? null
			: { decision: "deny", hostname: null, reason: egress.reason },
		...(allowedDomains ? { allowedDomains } : {}),
		liveView: () => browser.liveView({ mode: "tab" }),
		currentSessionId: async () => (await browser.liveView())?.sessionId,
		close,
	};
}

/**
 * Tools that read and end the tedi's browser session. Neither consumes
 * browser budget; neither returns Browser Run ids or Live View URLs.
 */
export function browserSessionTools(
	session: () => TediBrowserSession,
	policy: () => BrowserSessionPolicy | undefined,
	onClosed: () => Promise<void>,
	/** The human login the browser holds, if any. */
	login: () => Promise<unknown> = async () => null,
): ToolSet {
	return {
		browser_session_status: tool({
			description:
				"Read this tedi's browser session: mode, persistent name and idle keep-alive, the hostname guardrails it launches with, whether a browser is open now, and the human sign-in it holds (site hosts, approver, expiry). Does not open a browser or consume budget.",
			inputSchema: z.object({}),
			execute: async () => {
				const current = session();
				const active = policy();
				return {
					mode: current.mode,
					...(active?.mode === "persistent"
						? { name: active.name, keepAliveMs: active.keepAliveMs }
						: {}),
					egress:
						current.executeEgress === undefined
							? "per_call"
							: current.executeEgress === null
								? current.allowedDomains
									? "guardrails"
									: "unrestricted"
								: `browser_execute_refused:${current.executeEgress.reason}`,
					allowedDomains: current.allowedDomains ?? null,
					open: (await current.currentSessionId()) !== undefined,
					login: await login(),
				};
			},
		}),
		browser_session_close: tool({
			description:
				"End this tedi's browser session: close its tabs and discard cookies and logins. The next browser_execute starts a fresh browser and reports a restart. Use when a task is done with a signed-in site or the session is in a bad state. Does not consume budget.",
			inputSchema: z.object({}),
			execute: async () => {
				const closed = await session().close("tedi_request");
				await onClosed();
				return { closed };
			},
		}),
	};
}
