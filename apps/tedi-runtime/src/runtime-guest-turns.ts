import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { issueWorkspaceViewerToken } from "@tedix/auth/workspace-viewer-token";
import { guestToolCatalog } from "./guest-tool-catalog";
import { guestToolRun, guestTurnLearn } from "./guest-turn";
import type { GuestTurnHost } from "./guest-turn-host";
import {
	GUEST_BROWSER_SCRAPE_TOOL,
	GUEST_BROWSER_TOOLS,
	GUEST_SIGNED_IN_SITE_TOOL,
	GuestToolRunInputSchema,
	type GuestTurnScope,
	type GuestToolRunResult,
	type GuestBrowserTakeoverInput,
	type GuestBrowserViewer,
	type GuestToolCatalogInput,
	type GuestToolRunInput,
	type GuestTurnLearnInput,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { guestReminderCron } from "./cron-tool";
import { runtimeBrowserAuthority } from "./runtime-browser-authority";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { coreMemoryPromptBlock } from "./core-memory-prompt";
import { type SurfaceTrust } from "./turn-trust";
import type { WorkspaceCloudBrowserCommand } from "@tedix/api-contract/schemas/workspace-chat-actions";
import { workspaceCloudBrowser } from "./runtime-workspace-cloud-browser";
import {
	cloudBrowserStateKey,
	workspaceCloudBrowserKey,
	withWorkspaceCloudBrowser,
} from "./workspace-cloud-browser-state";
import type { AgentTediDO } from "./do";

/** How long a tedi's browser action waits for the one before it. */
const BROWSER_TURN_WAIT_MS = 10_000;

interface RuntimeGuestHost extends GuestTurnHost {
	env: AgentTediDO["env"];
	ctx: AgentTediDO["ctx"];
	getPlatformClient: AgentTediDO["getPlatformClient"];
	getSystemPrompt: AgentTediDO["getSystemPrompt"];
	getGuestSystemPrompt?: () => string | undefined;
	cognitiveAddenda: AgentTediDO["cognitiveAddenda"];
	/** Carries control links: for the person's panel, never for the model. */
	operatorTakeoverStatus(approvalRequestId: string): Promise<unknown>;
}

/**
 * Guest turns on the workspace chat loop: the tedi's own skills and
 * connected tools, and learning from the finished turn. See `guest-turn.ts`.
 */
export function guestTurnHost(
	parent: AgentTediDO,
	personStarted = false,
	presentBrowser = false,
): RuntimeGuestHost {
	return {
		get env() {
			return parent["env"];
		},
		get ctx() {
			return parent["ctx"];
		},
		getSystemPrompt: () => parent.getSystemPrompt(),
		getGuestSystemPrompt: () => parent.state.guestSystemPrompt,
		cognitiveAddenda: (...args) => parent["cognitiveAddenda"](...args),
		ensureIdentity: (hints) => parent["ensureIdentity"](hints),
		getPlatformClient: () => parent["getPlatformClient"](),
		getMcpRuntime: () => parent["getMcpRuntime"](),
		signWorkspaceViewer: (viewer) =>
			issueWorkspaceViewerToken(parent["env"].SECRETS_MASTER_KEY, viewer),
		getGuestBrowserTools: (chat) =>
			runtimeBrowserAuthority.browserAiTools.call(
				parent["toolAuthorityHost"](),
				null,
				null,
				{ ...chat, personStarted, presentBrowser },
			),
		operatorTakeoverStatus: (approvalRequestId) =>
			parent["browserTakeoverStatus"](
				approvalRequestId,
				parent.state.budgets?.browserBudgetDaily ?? 50,
				"operator",
			),
		scheduleGuestReminder: (input, sessionKey, reminder) =>
			guestReminderCron(parent["cronHost"](), input, sessionKey, reminder),
		getPoppyAgentTools: () =>
			createPoppyAgentAiTools({
				enabled: parent.state.poppyAgentEnabled,
				db: coreQueryDb(parent["env"]),
				masterKey: parent["env"].SECRETS_MASTER_KEY,
				apiBaseUrl: parent["env"].API_URL,
				tediId: parent.state.tediId,
				slug: parent.state.slug,
			}),
		dispatchTurnMemoryEffects: (input) =>
			parent["dispatchTurnMemoryEffects"](input),
	};
}

export function runWorkspaceGuestTool(
	parent: AgentTediDO,
	input: GuestToolRunInput,
	viewer?: GuestBrowserViewer,
): Promise<GuestToolRunResult> {
	const parsed = GuestToolRunInputSchema.safeParse(input);
	if (
		!parsed.success ||
		!GUEST_BROWSER_TOOLS.includes(parsed.data.tool) ||
		parsed.data.tool === GUEST_BROWSER_SCRAPE_TOOL ||
		// It has its own browser, and its own one-at-a-time rule.
		parsed.data.tool === GUEST_SIGNED_IN_SITE_TOOL
	)
		return runtimeGuestTurns.guestToolRun.call(
			guestTurnHost(parent),
			input,
			viewer,
		);
	const key = workspaceCloudBrowserKey(parsed.data);
	const storage = parent["ctx"].storage;
	const presentBrowser =
		parsed.data.tool === "browser_open" && parsed.data.args.showInChat === true;
	return withWorkspaceCloudBrowser<GuestToolRunResult>(
		storage,
		key,
		{
			status: "refused",
			reason:
				"The browser is in use. Try again when the current browser action finishes.",
		},
		async () => {
			const personStarted =
				(await storage.get(cloudBrowserStateKey(key))) !== undefined;
			return runtimeGuestTurns.guestToolRun.call(
				guestTurnHost(parent, personStarted, presentBrowser),
				input,
				viewer,
			);
		},
		BROWSER_TURN_WAIT_MS,
	);
}

export async function catalogWorkspaceGuestTools(
	parent: AgentTediDO,
	input: GuestToolCatalogInput,
) {
	const personStarted =
		!input.othersCanOpen &&
		!!input.senderUserId &&
		(await parent["ctx"].storage.get(
			cloudBrowserStateKey(workspaceCloudBrowserKey(input)),
		)) !== undefined;
	return runtimeGuestTurns.guestToolCatalog.call(
		guestTurnHost(parent, personStarted),
		input,
	);
}

export function manageWorkspaceCloudBrowser(
	parent: AgentTediDO,
	scope: GuestTurnScope,
	command: WorkspaceCloudBrowserCommand,
) {
	return withCoreStore(
		parent["env"],
		() => workspaceCloudBrowser(parent["toolAuthorityHost"](), scope, command),
		(promise) => parent["ctx"].waitUntil(promise),
	);
}

export const runtimeGuestTurns = {
	/**
	 * What a workspace object needs to run a turn as this tedi: its composed
	 * persona and per-turn context, including core memory on trusted turns.
	 */
	async guestProfile(
		this: RuntimeGuestHost,
		input: {
			tediId: string;
			organizationId: string;
			sessionKey: string;
			userText: string;
			trust: SurfaceTrust;
			personaOnly?: true;
			compact?: true;
			turnId?: string;
		},
	): Promise<{ systemPrompt: string; addenda: string }> {
		return withCoreStore(
			this.env,
			async () => {
				await this.ensureIdentity({
					tediId: input.tediId,
					orgId: input.organizationId,
				});
				// Local replies must not use hosted model calls for memory recall.
				if (input.personaOnly)
					return { systemPrompt: await this.getSystemPrompt(), addenda: "" };
				const systemPrompt =
					(input.compact && this.getGuestSystemPrompt?.()) ||
					this.getSystemPrompt();
				const [addenda, coreMemory] = await Promise.all([
					this.cognitiveAddenda(
						input.sessionKey,
						input.userText,
						null,
						false,
						false,
						false,
						input.compact ? "workspace_guest" : "conversation",
					),
					coreMemoryPromptBlock({
						trust: input.trust,
						sessionKey: input.sessionKey,
						tediId: input.tediId,
						getPlatform: () => this.getPlatformClient(),
						...(input.compact ? { query: input.userText } : {}),
					}),
				]);
				if (input.compact) {
					const bytes = (text: string) => new TextEncoder().encode(text).length;
					console.log({
						event: "tedi.context.workspace_guest",
						turnId: input.turnId,
						identityBytes: bytes(systemPrompt),
						cognitiveBytes: bytes(addenda),
						coreMemoryBytes: bytes(coreMemory),
					});
				}
				return {
					systemPrompt,
					addenda: [addenda, coreMemory].filter(Boolean).join("\n\n"),
				};
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	},

	async guestToolCatalog(this: RuntimeGuestHost, input: GuestToolCatalogInput) {
		return withCoreStore(
			this.env,
			() => guestToolCatalog.call(this, input),
			(promise) => this.ctx.waitUntil(promise),
		);
	},

	async guestToolRun(
		this: RuntimeGuestHost,
		input: GuestToolRunInput,
		viewer?: GuestBrowserViewer,
	) {
		return withCoreStore(
			this.env,
			() => guestToolRun.call(this, input, viewer),
			(promise) => this.ctx.waitUntil(promise),
		);
	},

	/** Read here because the handoff lives in the object that ran the turn. */
	async guestBrowserTakeover(
		this: RuntimeGuestHost,
		input: GuestBrowserTakeoverInput,
	) {
		return withCoreStore(
			this.env,
			async () => {
				await this.ensureIdentity({
					tediId: input.tediId,
					orgId: input.organizationId,
				});
				return this.operatorTakeoverStatus(input.approvalRequestId);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	},

	async guestTurnLearn(this: RuntimeGuestHost, input: GuestTurnLearnInput) {
		return withCoreStore(
			this.env,
			() => guestTurnLearn.call(this, input),
			(promise) => this.ctx.waitUntil(promise),
		);
	},
};
