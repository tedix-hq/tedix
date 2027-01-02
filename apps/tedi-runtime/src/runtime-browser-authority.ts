import {
	GUEST_BROWSER_TOOL,
	GUEST_SIGNED_IN_SITE_TOOL,
	type SignedInSiteInput,
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { automationSignInRevoked } from "./automation-browser-sign-in";
import type { BrowserBudgetUsage } from "./browser-budget-store-do";
import { observeChatBrowser } from "./browser-chat-view";
import { isBrowserInteractionTool } from "./browser-interaction-program";
import { BrowserActionRefused } from "./browser-tool-gates";
import { browserOpenInput } from "./browser-interaction-tools";
import {
	BROWSER_TAKEOVER_GATE_KEY,
	type BrowserTakeoverGate,
} from "./browser-takeover-gate";
import { createBrowserTools } from "./browser-tools";
import {
	type ComputerWorkspaceScope,
	OPERATOR_COMPUTER_SCOPE,
} from "./computer-workspace-scope";
import {
	browserLogins,
	workspaceBrowserSession,
} from "./runtime-browser-session";
import {
	browserTakeoverGateKey,
	runtimeBrowserTakeover,
} from "./runtime-browser-takeover";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import {
	activeWorkspaceCloudBrowser,
	presentWorkspaceBrowser,
} from "./runtime-workspace-cloud-browser";
import {
	changeWorkspaceBrowserOwner,
	cloudBrowserStateKey,
	workspaceCloudBrowserKey,
} from "./workspace-cloud-browser-state";
import type { ActiveTurnBinding } from "./runtime-state";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import { guestSignInPerson, signedInSiteTool } from "./signed-in-site-tool";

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

/** Name the site in the run's own history. A chat records its own step. */
async function recordSignInUse(
	host: RuntimeToolAuthorityHost,
	site: string,
	binding: ActiveTurnBinding | null,
	action: SignedInSiteInput["action"],
): Promise<void> {
	const automation = binding?.automationSignIn;
	const turn = binding && (await host.resolveTurnTelemetry({ binding }));
	if (!turn) {
		if (automation)
			throw new Error("The run's browser history is unavailable.");
		return;
	}
	await host.eventOutbox.publish({
		id: `${turn.runId}:browser-sign-in:${crypto.randomUUID()}`,
		tediId: turn.tediId,
		kind: "browser.sign_in.used",
		conversationId: turn.conversationId,
		runId: turn.runId,
		payload: automation
			? {
					site,
					action,
					...(automation.workflowRunId
						? { skillRunId: automation.workflowRunId }
						: {}),
				}
			: { site },
		runtime: { backend: "cloudflare-agents" },
		createdAt: new Date().toISOString(),
	});
}

export const runtimeBrowserAuthority = {
	browserAiTools(
		this: RuntimeToolAuthorityHost,
		scope: ComputerWorkspaceScope | null,
		binding: ActiveTurnBinding | null,
		chat?: {
			scope: GuestTurnScope;
			viewer?: GuestBrowserViewer;
			personStarted?: boolean;
			presentBrowser?: boolean;
		},
	): ToolSet {
		const resultFiles = this.computerWorkspace(
			scope ?? OPERATOR_COMPUTER_SCOPE,
		).workspace;
		const limit = this.state.budgets?.browserBudgetDaily ?? 50;
		const approvalRequired =
			(this.state.toolPolicy?.browser ?? "always-allow") === "always-approve";
		const automation = chat ? undefined : binding?.automationSignIn;
		const userId = automation?.userId ?? binding?.signInUserId;
		const person = chat
			? guestSignInPerson(chat.scope)
			: binding && userId
				? {
						userId,
						conversation: automation
							? JSON.stringify(["automation", binding.runId])
							: (binding.sessionKey ?? binding.conversationId),
					}
				: null;
		const signedInSite = (chatTakeover: () => Promise<void>): ToolSet =>
			person
				? signedInSiteTool(this, person, {
						limit,
						enforceTakeover: () =>
							chat
								? chatTakeover()
								: this.enforceBrowserTakeoverGate(GUEST_SIGNED_IN_SITE_TOOL),
						onBudgetExhausted: (usage) =>
							logBrowserBudgetExhausted(
								GUEST_SIGNED_IN_SITE_TOOL,
								usage,
								this.state.tediId,
								binding,
							),
						recheckAutomation:
							automation && binding
								? async () =>
										(await automation.recheck()) &&
										!automationSignInRevoked(this.ctx.storage, binding.runId)
								: undefined,
						onUsed: async (site, action) => {
							if (automation || action === "open")
								await recordSignInUse(this, site, binding, action);
						},
					})
				: {};
		// In a chat other people can open, a tedi browses only in the browser the
		// sender opened beside it, never in its own, which may hold its logins.
		if (chat?.scope.othersCanOpen && !chat.personStarted)
			return signedInSite(async () => {});
		const policy = this.state.toolPolicy?.browserSession;
		const observer =
			chat?.viewer &&
			!chat.personStarted &&
			!chat.presentBrowser &&
			policy?.mode !== "persistent"
				? observeChatBrowser(this.env.BROWSER, chat.viewer)
				: undefined;
		const chatKey =
			chat && (chat.personStarted || chat.presentBrowser)
				? workspaceCloudBrowserKey(chat.scope)
				: chat
					? JSON.stringify([
							"guest-chat",
							chat.scope.workspaceId,
							chat.scope.conversationId,
							chat.scope.senderUserId,
						])
					: undefined;
		const session = chatKey
			? workspaceBrowserSession(
					this,
					chatKey,
					observer?.binding,
					chat?.presentBrowser,
				)
			: this.getBrowserSession();
		const checkChatTakeover = async () => {
			const gate = await this.ctx.storage.get<BrowserTakeoverGate>(
				browserTakeoverGateKey(chatKey),
			);
			if (!gate) return;
			const result = await runtimeBrowserTakeover.browserTakeoverStatus.call(
				this,
				gate.approvalRequestId,
				limit,
				undefined,
				chatKey,
			);
			if (result.status === "pending")
				throw new BrowserActionRefused(
					`The browser is paused. Use the handoff panel for approval ${gate.approvalRequestId}.`,
				);
		};
		let reusingSharedBrowser = Boolean(chat?.personStarted);
		const checkChatControl = async () => {
			const stored =
				chat?.personStarted && chatKey
					? await activeWorkspaceCloudBrowser(this, chatKey, session)
					: undefined;
			reusingSharedBrowser = Boolean(stored);
			if (chat?.personStarted && !stored && !chat.presentBrowser)
				throw new BrowserActionRefused(
					"The shared browser closed. Ask the person to open it again in the Browser tab.",
				);
			if (stored?.signedInSite)
				throw new BrowserActionRefused(
					`Nothing was opened or changed. The Browser panel holds the person's sign-in to ${stored.signedInSite}. Use use_signed_in_site for that site. To use the panel for another site, ask the person to close this browser first.`,
				);
			await checkChatTakeover();
			return stored;
		};
		const tools = createBrowserTools({
			resultFiles,
			session,
			getSession: () => session,
			workspaceHandoff: chat?.personStarted ? "shared" : Boolean(chat),
			getSessionPolicy: () => this.state.toolPolicy?.browserSession,
			onClosed: async () => {
				await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
				await browserLogins(this).forget("tedi_request");
			},
			login: () => browserLogins(this).status(),
			gates: {
				// The person's scoped browser actions can carry out their request.
				// Arbitrary browser scripts still follow the tedi's tool policy.
				requiresApproval: (name) =>
					approvalRequired && (!person || !isBrowserInteractionTool(name)),
				hostnamePolicies: this.browserHostnamePolicies(),
				executeEgress: session.executeEgress,
				enforceTakeover: async (name) => {
					if (!chatKey) return this.enforceBrowserTakeoverGate(name);
					if (name !== GUEST_BROWSER_TOOL && !isBrowserInteractionTool(name))
						return;
					const stored = await checkChatControl();
					if (stored?.owner === "person")
						return () =>
							this.ctx.storage.put(
								cloudBrowserStateKey(chatKey),
								changeWorkspaceBrowserOwner(stored, "tedi"),
							);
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
			requestTakeover: async (input) => {
				if (!chat || !chatKey)
					return this.requestBrowserTakeover({ ...input, limit }, binding);
				const stored = await checkChatControl();
				if (stored?.owner === "person")
					throw new BrowserActionRefused(
						"The person already controls the browser beside this chat.",
					);
				return runtimeBrowserTakeover.requestBrowserTakeover.call(
					this,
					{ ...input, limit },
					null,
					{
						key: chatKey,
						workspaceId: chat.scope.workspaceId,
						conversationId: chat.scope.conversationId,
						session,
					},
				);
			},
			takeoverStatus: (approvalRequestId) =>
				chatKey
					? runtimeBrowserTakeover.browserTakeoverStatus.call(
							this,
							approvalRequestId,
							limit,
							undefined,
							chatKey,
						)
					: this.browserTakeoverStatus(approvalRequestId, limit),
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
		const open = tools.browser_open;
		if (chat && chatKey && open?.execute) {
			const execute = open.execute;
			const canPresent = chat.presentBrowser;
			tools.browser_open = tool({
				description: `${open.description} When the person asks to see the page beside this chat, pass showInChat: true. It replaces the page you showed there before, whose tab closes. A Browser panel request does not confirm that the page rendered on the person's screen. Never claim it is visible. Without showInChat, opening a tab does not bring the panel forward.`,
				inputSchema: browserOpenInput.extend({
					showInChat: z.boolean().optional(),
				}),
				needsApproval: open.needsApproval,
				execute: async ({ url }, options) => {
					if (!canPresent) return execute({ url } as never, options);
					let revision: string | undefined;
					try {
						const result = await execute({ url } as never, options);
						if (
							!result ||
							typeof result !== "object" ||
							!("tabId" in result) ||
							typeof result.tabId !== "string"
						)
							return result;
						revision = await presentWorkspaceBrowser(
							this,
							chatKey,
							session,
							result.tabId,
						).catch(() => undefined);
						const notified = revision
							? await chat.viewer?.present?.(revision).catch(() => false)
							: false;
						return {
							...result,
							...(!reusingSharedBrowser &&
								!revision && {
									notice:
										"The page opened, but a read-only view could not be prepared.",
								}),
							chatPanel: notified
								? "requested"
								: revision
									? "available"
									: "unavailable",
						};
					} finally {
						if (!reusingSharedBrowser && !revision)
							await session.close("tedi_request").catch(() => undefined);
					}
				},
			});
		}
		return { ...tools, ...signedInSite(checkChatTakeover) };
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
