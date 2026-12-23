import {
	GUEST_BROWSER_TOOL,
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { type ToolSet } from "ai";
import type { BrowserBudgetUsage } from "./browser-budget-store-do";
import { observeChatBrowser } from "./browser-chat-view";
import { isBrowserInteractionTool } from "./browser-interaction-program";
import { BROWSER_LOGIN_SESSION_KEY } from "./browser-login-session";
import { createTediBrowserSession } from "./browser-session";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";
import { createBrowserTools } from "./browser-tools";
import {
	type ComputerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
} from "./computer-workspace-scope";
import { browserLogins } from "./runtime-browser-session";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import type { ActiveTurnBinding } from "./runtime-state";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";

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
