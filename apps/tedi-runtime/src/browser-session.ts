import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type {
	BrowserHostnamePolicy,
	BrowserSessionPolicy,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	Browser,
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
	BrowserBudgetExceededError,
	browserBudgetExhaustedResult,
	type BrowserBudgetUsage,
} from "./browser-budget-store-do";
import {
	browserInteractionTools,
	isBrowserInteractionTool,
} from "./browser-interaction-tools";
import {
	type BrowserEgressDecision,
	browserToolEgressDecision,
	type PersistentBrowserEgress,
	persistentBrowserEgress,
} from "./browser-egress-policy";
import { readReleaseManifest } from "./release-manifest-read";

/** Prefixed to the SDK notice so the model knows a login may be gone. */
export const BROWSER_RESTARTED_NOTE =
	"Browser was restarted; re-login may be needed (earlier tabs, cookies and logins are gone).";

/** Opening words of the restart notice the SDK's browserTool adds to a run. */
export const SDK_RESTARTED_NOTICE = "The browser was restarted";

/** Heading of the usage note prepended to browser_execute's description. */
export const BROWSER_EXECUTE_USAGE_HEADING = "## Tedix browser usage";

const PREFER_QUICK_ACTIONS = `- To read a page at the requested URL, prefer the one-shot tools: browser_markdown({ url }) for text, browser_extract({ url, prompt, schema }) for structured fields, browser_links({ url }) for links, and browser_scrape({ url, selectors }) for elements. For a main heading, scrape ["h1, [role=heading][aria-level='1']", "title"] together and report the title separately if the heading is missing. To fill a form or click through a page, use browser_open, browser_click, browser_type and browser_screenshot. Use browser_execute only for actions those tools do not cover. Follow links only when asked.`;

const SIGN_IN_HANDOFF =
	'- For a page behind a sign-in, open its login page with browser_open, then call request_browser_takeover({ reason: "login", note }) and continue only after get_browser_takeover_status reports approved. Never type credentials.';

/**
 * Tedix rules for browser_execute. Persistent mode adds only the Tedix
 * parts: the SDK's own description documents its `browser` global. Dynamic
 * mode lists the exact `cdp` connector calls, so the model does not guess
 * CDP method names or spend calls on discovery.
 */
export function browserExecuteUsage(mode: TediBrowserSession["mode"]): string {
	if (mode === "persistent") {
		return [
			BROWSER_EXECUTE_USAGE_HEADING,
			PREFER_QUICK_ACTIONS,
			SIGN_IN_HANDOFF,
			"- Call browser_session_close when the task is done.",
		].join("\n");
	}
	return [
		`${BROWSER_EXECUTE_USAGE_HEADING} (verified calls: use them directly, without codemode.search, codemode.describe or cdp.spec())`,
		PREFER_QUICK_ACTIONS,
		"- browser_execute runs one async arrow function, async () => { ... }, that returns a small JSON value. Its only browser global is cdp, with exactly these calls: cdp.send({ method, params, sessionId }) and cdp.attachToTarget({ targetId }), which returns { sessionId }. Method names are standard CDP: Target.createTarget, Page.navigate, Runtime.evaluate. There is no cdp.navigate, cdp.click, page or document object: click, type and read inside the page with Runtime.evaluate and params { expression, returnByValue: true, awaitPromise: true }; the value is at result.value.",
		"- Do a whole flow (open, click, read) in one browser_execute run: the browser closes when the run ends unless that run calls cdp.startSession().",
		`${SIGN_IN_HANDOFF} A page opened with browser_execute instead needs cdp.startSession() in that run.`,
		"- Call browser_session_close when the task is done.",
		"",
		"Example: navigate the interactive session and check which page loaded.",
		"async () => {",
		'  const { targetId } = await cdp.send({ method: "Target.createTarget", params: { url: "about:blank" } });',
		"  const { sessionId } = await cdp.attachToTarget({ targetId });",
		"  const js = async (expression) => {",
		'    const r = await cdp.send({ method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true }, sessionId });',
		"    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);",
		"    return r.result.value;",
		"  };",
		'  const nav = await cdp.send({ method: "Page.navigate", params: { url: "https://example.com" }, sessionId });',
		"  if (nav.errorText) throw new Error(nav.errorText);",
		"  for (let i = 0; i < 60; i++) {",
		'    const page = await js("new Promise(r => setTimeout(() => r({ url: location.href, title: document.title, ready: document.readyState }), 250))").catch(() => null);',
		'    if (page?.ready === "complete" && /^https?:/.test(page.url)) return { url: page.url, title: page.title };',
		"  }",
		'  throw new Error("page did not finish loading");',
		"}",
	].join("\n");
}

/** Prepend the usage note to the SDK's browser_execute description. */
function withBrowserExecuteUsage(
	tools: ToolSet,
	mode: TediBrowserSession["mode"],
): ToolSet {
	const execute = tools.browser_execute;
	if (!execute) return tools;
	const usage = browserExecuteUsage(mode);
	const sdk = execute.description;
	return {
		...tools,
		browser_execute: {
			...execute,
			description:
				typeof sdk === "function"
					? (options: Parameters<typeof sdk>[0]) =>
							`${usage}\n\n${sdk(options)}`
					: `${usage}\n\n${sdk ?? ""}`,
		} as ToolSet[string],
	};
}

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
 * tools are ungoverned here; {@link governBrowserTools} applies the gates.
 */
export interface TediBrowserSession {
	readonly mode: "dynamic" | "persistent";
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
	dynamicSessionKey?: string;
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
		const runtime = createBrowserRuntime({
			ctx: options.ctx,
			browser: options.browser,
			loader: options.loader,
			name: "tedi-native-browser",
			quickActions: { maxChars: 0 },
			session: {
				mode: "dynamic",
				...(options.dynamicSessionKey === undefined
					? {}
					: { key: options.dynamicSessionKey }),
			},
		});
		return {
			mode: "dynamic",
			signature,
			tools: {
				...withBrowserExecuteUsage(runtime.tools, "dynamic"),
				...browserInteractionTools(runtime.tools, "dynamic"),
			},
			liveView: () => runtime.connector.liveView({ mode: "tab" }),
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
			name: `tedi-${policy.name}`,
			provider: browserRun(options.browser, {
				keepAliveMs: policy.keepAliveMs,
				...(allowedDomains ? { guardrails: { allowedDomains } } : {}),
			}),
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
			...withBrowserExecuteUsage(tools, "persistent"),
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

export interface BrowserToolGates {
	approvalRequired: boolean;
	hostnamePolicies: readonly (BrowserHostnamePolicy | undefined)[];
	/** {@link TediBrowserSession.executeEgress}. */
	executeEgress?: BrowserEgressDecision | null;
	enforceTakeover(toolName: string): Promise<void>;
	onEgressDenied(
		toolName: string,
		decision: Extract<BrowserEgressDecision, { decision: "deny" }>,
	): Promise<void>;
	/** Throws {@link BrowserBudgetExceededError} once the daily budget is spent. */
	consumeBudget(): void;
	/** Records an exhausted budget; the tool then returns a result, not an error. */
	onBudgetExhausted?(
		toolName: string,
		usage: BrowserBudgetUsage,
	): void | Promise<void>;
	/** Retains quick action results. Interactive tools project their own results. */
	retain(result: unknown): Promise<unknown>;
}

/**
 * Wrap the SDK browser tools in the takeover, egress, budget and approval
 * gates, in that order, for either session mode.
 */
export function governBrowserTools(
	sdkTools: ToolSet,
	gates: BrowserToolGates,
): ToolSet {
	const governed: ToolSet = {};
	for (const [name, definition] of Object.entries(sdkTools)) {
		const execute = definition.execute;
		governed[name] = {
			...definition,
			...(name === "browser_markdown" &&
			typeof definition.description === "string"
				? {
						description: `${definition.description} Reads of https://downloads.tedix.dev/desktop/nightly/latest.json and https://downloads.tedix.dev/latest.json verify the published version and sourceSha without consuming browser allowance, even at zero remaining calls. Report a current version only when status is verified.`,
					}
				: {}),
			...(gates.approvalRequired ? { needsApproval: true } : {}),
			...(execute
				? {
						execute: async (input: unknown, options: unknown) => {
							await gates.enforceTakeover(name);
							const interactive =
								name === "browser_execute" || isBrowserInteractionTool(name);
							// A click or typed Enter can navigate anywhere, so the plain
							// tools take browser_execute's session verdict.
							let egress =
								interactive && gates.executeEgress !== undefined
									? gates.executeEgress
									: browserToolEgressDecision(
											interactive ? "browser_execute" : name,
											input,
											gates.hostnamePolicies,
										);
							// Guardrails would block a disallowed URL; refuse it before
							// a tab opens.
							if (!egress && name === "browser_open")
								egress = browserToolEgressDecision(
									name,
									input,
									gates.hostnamePolicies,
								);
							if (egress?.decision === "deny") {
								await gates.onEgressDenied(name, egress);
								throw new Error(
									`Browser egress denied (${egress.reason}${egress.hostname ? `: ${egress.hostname}` : ""})`,
								);
							}
							if (name === "browser_markdown") {
								const release = await readReleaseManifest(input);
								if (release) return gates.retain(release);
							}
							try {
								gates.consumeBudget();
							} catch (error) {
								if (!(error instanceof BrowserBudgetExceededError)) throw error;
								await gates.onBudgetExhausted?.(name, error.usage);
								return browserBudgetExhaustedResult(name, error.usage);
							}
							const result = await execute(input as never, options as never);
							return interactive ? result : gates.retain(result);
						},
					}
				: {}),
		} as ToolSet[string];
	}
	return governed;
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
