import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { traceBundleId } from "@tedix/context-core/harness-version";
import { getTediRuntimeApproval } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { type ToolSet } from "ai";
import { isBrowserInteractionTool } from "./browser-interaction-tools";
import type { BrowserBudgetUsage } from "./browser-budget-store-do";
import {
	browserSessionRuntimeEvent,
	browserSessionSignature,
	createTediBrowserSession,
	type TediBrowserSession,
} from "./browser-session";
import {
	BROWSER_LOGIN_SESSION_KEY,
	browserLoginFromApproval,
	browserLoginRuntimeEvent,
	browserLoginSessions,
} from "./browser-login-session";
import {
	BROWSER_TAKEOVER_GATE_KEY,
	type BrowserTakeoverGate,
	decideBrowserTakeoverGate,
} from "./browser-takeover-gate";
import { createBrowserTools } from "./browser-tools";
import { observeChatBrowser } from "./browser-chat-view";
import {
	GUEST_BROWSER_TOOL,
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import {
	type ComputerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
} from "./computer-workspace-scope";
import type { AgentTediDO } from "./do";
import { identityValue } from "./facet-turn-context";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";

type ActiveTurnBinding = NonNullable<AgentTediDO["activeTurnBinding"]>;

/** Name the budget that ran out; the tool itself returns a result, not an error. */
function logBrowserBudgetExhausted(
	toolName: string,
	usage: BrowserBudgetUsage,
	tediId: unknown,
	binding: ActiveTurnBinding | null,
): void {
	console.warn({
		component: "tedi-runtime",
		event: "tedi.browser.budget_exhausted",
		tool: toolName.slice(0, 128),
		budget: "tedi_daily_browser_calls",
		cause:
			usage.limit === 0 ? "browser_calls_not_allowed" : "daily_limit_spent",
		day: usage.day,
		limit: usage.limit,
		used: usage.used,
		...(typeof tediId === "string" ? { tediId } : {}),
		...(binding?.runId ? { runId: binding.runId } : {}),
	});
}
/** Keep operator context useful without persisting auth codes or query secrets. */
function browserPageOrigin(value: string | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.origin
			: null;
	} catch {
		return null;
	}
}

/** The tedi's recorded human login, scoped to this Durable Object. */
function browserLogins(host: RuntimeToolAuthorityHost) {
	return browserLoginSessions({
		storage: host.ctx.storage,
		owner: () => ({
			tediId: identityValue(host.state.tediId),
			orgId: identityValue(host.state.orgId),
		}),
		currentSessionId: () => host.getBrowserSession().currentSessionId(),
		closeBrowser: (reason) => host.getBrowserSession().close(reason),
		emit: async (event) => {
			try {
				const turn = await host.resolveTurnTelemetry({
					warnLabel: "browser-login",
				});
				if (turn)
					await host.eventOutbox.publish(browserLoginRuntimeEvent(event, turn));
			} catch (error) {
				console.warn("[browser-login] runtime event failed", {
					exception: exceptionTopology(error),
				});
			}
		},
	});
}

export const runtimeBrowserAuthority = {
	browserAiTools(
		this: RuntimeToolAuthorityHost,
		scope: ComputerWorkspaceScope | null,
		binding: ActiveTurnBinding | null,
		guest = false,
		preview?: { scope: GuestTurnScope; viewer: GuestBrowserViewer },
	): ToolSet {
		const resultFiles = this.computerWorkspace(
			scope ?? OPERATOR_COMPUTER_SCOPE,
		).workspace;
		const limit = this.state.budgets?.browserBudgetDaily ?? 50;
		const approvalRequired =
			(this.state.toolPolicy?.browser ?? "always-allow") === "always-approve";
		const policy = this.state.toolPolicy?.browserSession;
		const observer =
			preview && policy?.mode !== "persistent"
				? observeChatBrowser(this.env.BROWSER, preview.viewer)
				: undefined;
		const session =
			observer && preview
				? createTediBrowserSession({
						ctx: this.ctx,
						browser: observer.binding,
						loader: this.env.LOADER,
						policy,
						dynamicSessionKey: JSON.stringify([
							"guest-chat",
							preview.scope.workspaceId,
							preview.scope.conversationId,
							preview.scope.senderUserId,
						]),
					})
				: this.getBrowserSession();
		const tools = createBrowserTools({
			resultFiles,
			session,
			getSession: () => this.getBrowserSession(),
			getSessionPolicy: () => this.state.toolPolicy?.browserSession,
			onClosed: async () => {
				await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
				await browserLogins(this).forget("tedi_request");
			},
			login: () => browserLogins(this).status(),
			gates: {
				approvalRequired,
				hostnamePolicies: this.browserHostnamePolicies(),
				executeEgress: session.executeEgress,
				enforceTakeover: async (name) => {
					if (
						guest &&
						(name === "browser_execute" || isBrowserInteractionTool(name))
					) {
						const privateState = await this.ctx.storage.get([
							BROWSER_TAKEOVER_GATE_KEY,
							BROWSER_LOGIN_SESSION_KEY,
						]);
						if (privateState.size)
							throw new Error(
								"This chat cannot use a browser session with a human sign-in or takeover.",
							);
					}
					await this.enforceBrowserTakeoverGate(name);
				},
				onEgressDenied: (name, egress) =>
					this.recordBrowserEgressDenial(name, egress, binding),
				consumeBudget: () => this.getBrowserBudgetStore().consume(limit),
				onBudgetExhausted: (name, usage) =>
					logBrowserBudgetExhausted(name, usage, this.state.tediId, binding),
			},
			budgetStatus: () => ({
				...this.getBrowserBudgetStore().status(limit),
				persistentMinutes: this.getBrowserBudgetStore().persistentMinutes(),
				approvalPolicy: approvalRequired ? "always-approve" : "always-allow",
				hostnamePolicy: {
					organization: this.state.organizationBrowserEgress ?? null,
					tedi: this.state.toolPolicy?.browserEgress ?? null,
				},
				timezone: "UTC",
			}),
			requestTakeover: (input) =>
				this.requestBrowserTakeover({ ...input, limit }, binding),
			takeoverStatus: (approvalRequestId) =>
				this.browserTakeoverStatus(approvalRequestId, limit),
		});
		const execute = tools[GUEST_BROWSER_TOOL]?.execute;
		if (observer && execute) {
			tools[GUEST_BROWSER_TOOL] = {
				...tools[GUEST_BROWSER_TOOL],
				execute: async (input, options) => {
					try {
						return await execute(input as never, options as never);
					} finally {
						await observer.stop();
					}
				},
			} as ToolSet[string];
		}
		return tools;
	},
	browserHostnamePolicies(this: RuntimeToolAuthorityHost) {
		return [
			this.state.organizationBrowserEgress,
			this.state.toolPolicy?.browserEgress,
		];
	},
	getBrowserSession(this: RuntimeToolAuthorityHost): TediBrowserSession {
		const policy = this.state.toolPolicy?.browserSession;
		const hostnamePolicies = this.browserHostnamePolicies();
		if (
			this.browserSession?.signature ===
			browserSessionSignature(policy, hostnamePolicies)
		) {
			return this.browserSession;
		}
		const loader = this.env.LOADER;
		this.browserSession = createTediBrowserSession({
			ctx: this.ctx,
			browser: this.env.BROWSER,
			namedBrowser: this.tediBrowser,
			loader: loader
				? withDynamicWorkerLoaderDiagnostics(loader, {
						surface: "tedi_browser_code",
						reason: "tedi_browser_authored_invocation",
					})
				: loader,
			policy,
			hostnamePolicies,
			onWindow: (event) => {
				const store = this.getBrowserBudgetStore();
				if (event.kind === "closed") {
					store.endPersistentWindow(event.sessionId, new Date(event.endedAt));
				} else {
					store.observePersistentWindow(
						{
							sessionId: event.sessionId,
							startedAt: event.startedAt,
							keepAliveMs: event.keepAliveMs,
						},
						new Date(event.lastSeenAt),
					);
				}
			},
			onLifecycle: async (event) => {
				const turn = await this.resolveTurnTelemetry({
					warnLabel: "browser-session",
				});
				if (turn) {
					await this.eventOutbox.publish(
						browserSessionRuntimeEvent(event, turn),
					);
				}
			},
		});
		return this.browserSession;
	},
	async requestBrowserTakeover(
		this: RuntimeToolAuthorityHost,
		input: {
			reason: "login" | "mfa" | "captcha" | "consent" | "operator_takeover";
			note: string;
			limit: number;
		},
		binding: ActiveTurnBinding | null,
	): Promise<unknown> {
		if (!binding) throw new Error("browser_takeover_owner_missing");
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		if (!tediId || !orgId) throw new Error("Tedi identity is unavailable");
		if (!this.env.API_SERVICE)
			throw new Error("Approval service is unavailable");
		const existingGate = await this.ctx.storage.get<BrowserTakeoverGate>(
			BROWSER_TAKEOVER_GATE_KEY,
		);
		const liveView = await this.getBrowserSession().liveView();
		if (!liveView || liveView.targets.length === 0) {
			throw new Error(
				"No browser session with an open tab is active. Use browser_open before requesting operator takeover.",
			);
		}
		const now = Date.now();
		const payload = {
			kind: "browser_live_view_takeover",
			sessionKey: binding.sessionKey,
			reason: input.reason,
			note: input.note,
			sessionId: liveView.sessionId,
			mode: "tab",
			targets: liveView.targets.map((target) => ({
				targetId: target.targetId,
				url: target.url,
				pageUrl: browserPageOrigin(target.pageUrl),
				title: null,
			})),
			urlExpiresAt: new Date(now + liveView.expiresInMs).toISOString(),
			...(binding?.conversationId
				? { conversationId: binding.conversationId }
				: {}),
			...(binding?.runId ? { runId: binding.runId } : {}),
			...(binding?.runId
				? { traceBundleId: traceBundleId(binding.runId) }
				: {}),
			...(binding?.workItemId ? { workItemId: binding.workItemId } : {}),
			budget: this.getBrowserBudgetStore().status(input.limit),
		};
		const approval = await callRpc<{
			expiresAt: string;
			id: string;
			status: string;
		}>(
			"tediApprovals/create",
			{
				tediId,
				orgId,
				actionType: "browser.live_view_takeover",
				description: `Human browser step required (${input.reason}): ${input.note}`,
				payload,
				...(existingGate
					? { replacesApprovalRequestId: existingGate.approvalRequestId }
					: {}),
				ttlHours: 1,
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(this.env.API_SERVICE),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": orgId,
				},
			},
		);
		await this.ctx.storage.put<BrowserTakeoverGate>(BROWSER_TAKEOVER_GATE_KEY, {
			approvalRequestId: approval.id,
			expiresAt: approval.expiresAt,
			sessionId: liveView.sessionId,
		});
		if (binding) {
			try {
				await binding.platform.recordRuntimeEvent({
					id: `${binding.runId}:browser-takeover:${approval.id}`,
					tediId,
					kind: "approval.requested",
					conversationId: binding.conversationId,
					runId: binding.runId,
					payload: {
						surface: "browser_live_view",
						approvalRequestId: approval.id,
						sessionId: liveView.sessionId,
						reason: input.reason,
						...(binding.workItemId ? { workItemId: binding.workItemId } : {}),
					},
					runtime: { backend: "cloudflare-agents" },
					createdAt: new Date(now).toISOString(),
				});
			} catch (error) {
				// The canonical API approval already exists. Evidence projection is
				// best-effort and must not invite a duplicate approval retry.
				console.warn("[browser-takeover] runtime event projection failed", {
					exception: exceptionTopology(error),
				});
			}
		}
		return {
			status: "approval_requested",
			approvalRequestId: approval.id,
			urlExpiresAt: payload.urlExpiresAt,
			targets: payload.targets.map(({ url: _liveViewUrl, ...tab }) => tab),
			budget: payload.budget,
			instruction:
				"Wait for the operator to complete the browser step and approve in Tedix OS, then call get_browser_takeover_status.",
		};
	},
	async browserTakeoverStatus(
		this: RuntimeToolAuthorityHost,
		approvalRequestId: string,
		limit: number,
	): Promise<unknown> {
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		if (!tediId) throw new Error("Tedi identity is unavailable");
		const row = await getTediRuntimeApproval(
			coreQueryDb(this.env),
			approvalRequestId,
		);
		if (!row || row.tediId !== tediId) {
			throw new Error("Browser takeover approval was not found for this tedi");
		}
		let payload: { kind?: unknown; sessionId?: unknown };
		try {
			payload = JSON.parse(row.payload) as typeof payload;
		} catch {
			throw new Error("Browser takeover approval payload is invalid");
		}
		if (payload.kind !== "browser_live_view_takeover") {
			throw new Error("Approval is not a browser takeover continuation");
		}
		const gate = await this.ctx.storage.get<BrowserTakeoverGate>(
			BROWSER_TAKEOVER_GATE_KEY,
		);
		if (
			!gate ||
			gate.approvalRequestId !== approvalRequestId ||
			gate.sessionId !== payload.sessionId
		) {
			throw new Error("Browser takeover continuation gate is unavailable");
		}
		const gateDecision = decideBrowserTakeoverGate({
			gate,
			row,
			tediId,
			orgId: identityValue(this.state.orgId),
		});
		if (gateDecision.action === "close") {
			await this.getBrowserSession().close("takeover_closed");
			await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
			await browserLogins(this).forget("session_lost");
			return {
				approvalRequestId,
				status: gateDecision.reason,
				resolution: row.resolution,
				continuationReady: false,
				sameSession: false,
				closed: true,
				budget: this.getBrowserBudgetStore().status(limit),
			};
		}
		const liveView = await this.getBrowserSession().liveView();
		const sameSession =
			liveView !== undefined && liveView.sessionId === payload.sessionId;
		return {
			approvalRequestId,
			status: row.status,
			resolution: row.resolution,
			continuationReady: gateDecision.action === "allow" && sameSession,
			sameSession,
			...(sameSession && liveView
				? {
						targets: liveView.targets.map((target) => ({
							targetId: target.targetId,
							pageUrl: browserPageOrigin(target.pageUrl),
							title: null,
						})),
						urlExpiresAt: new Date(
							Date.now() + liveView.expiresInMs,
						).toISOString(),
					}
				: {}),
			budget: this.getBrowserBudgetStore().status(limit),
		};
	},
	async enforceBrowserTakeoverGate(
		this: RuntimeToolAuthorityHost,
		toolName: string,
	): Promise<void> {
		if (toolName !== "browser_execute" && !isBrowserInteractionTool(toolName))
			return;
		const gate = await this.ctx.storage.get<BrowserTakeoverGate>(
			BROWSER_TAKEOVER_GATE_KEY,
		);
		const logins = browserLogins(this);
		if (!gate) return logins.ensure();
		const row = await getTediRuntimeApproval(
			coreQueryDb(this.env),
			gate.approvalRequestId,
		);
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		const decision = decideBrowserTakeoverGate({ gate, row, tediId, orgId });
		if (decision.action !== "allow") {
			if (decision.action === "close") {
				await this.getBrowserSession().close("takeover_closed");
				await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
				await logins.forget("session_lost");
			}
			throw new Error(
				decision.action === "wait"
					? `Browser session is paused for approval ${gate.approvalRequestId}.`
					: `Browser takeover continuation closed (${decision.reason}).`,
			);
		}
		const liveView = await this.getBrowserSession().liveView();
		// `allow` already implies a row and an identity; the guard narrows them.
		if (!row || !tediId || !orgId || liveView?.sessionId !== gate.sessionId) {
			await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
			throw new Error(
				"Approved browser takeover cannot resume because the original Browser Run session is no longer available.",
			);
		}
		// The person's sign-in now lives in this session; later turns reuse
		// it until it expires or someone ends it.
		await logins.record(
			browserLoginFromApproval({
				approvalRequestId: gate.approvalRequestId,
				sessionId: gate.sessionId,
				tediId,
				orgId,
				row,
				pageUrls: liveView.targets.map((target) => target.pageUrl),
			}),
		);
		await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
	},
	/** Operator read or end of the tedi's recorded human login. */
	async browserLoginSession(
		this: RuntimeToolAuthorityHost,
		action: "status" | "end",
	): Promise<unknown> {
		await this.ensureIdentity();
		const logins = browserLogins(this);
		if (action === "end") {
			await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
			return logins.end();
		}
		return { login: await logins.status() };
	},
	async recordBrowserEgressDenial(
		this: RuntimeToolAuthorityHost,
		toolName: string,
		decision: {
			hostname: string | null;
			reason: string;
		},
		binding: ActiveTurnBinding | null,
	): Promise<void> {
		console.warn(
			`[browser-egress] decision=deny tool=${toolName} host=${decision.hostname ?? "uninspectable"} reason=${decision.reason}`,
		);
		try {
			const ctx = await this.resolveTurnTelemetry({ binding });
			if (!ctx) return;
			await ctx.platform.recordRuntimeEvent({
				id: `${ctx.runId}:browser-egress:${crypto.randomUUID()}`,
				tediId: ctx.tediId,
				kind: "browser.egress.deny",
				conversationId: ctx.conversationId,
				runId: ctx.runId,
				payload: {
					toolName,
					hostname: decision.hostname,
					reason: decision.reason,
				},
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			logTediRuntimeFailure(
				"tedi.browser.egress_denial_audit_failed",
				error,
				"error",
			);
		}
	},
};
