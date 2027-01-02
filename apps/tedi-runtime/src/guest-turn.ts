/**
 * A tedi answering one workspace chat message as a guest: the workspace
 * service runs the turn, and calls back here for the tedi's own skills and
 * connected tools, and to hand over the finished turn so the tedi learns
 * from it. Same caller and trust rules as `guestProfile`.
 *
 * Included: the tedi's skills (read on demand) and the tools of its connected
 * services, searched, described and called one at a time through the same
 * runtime the tedi's own turns use. The checks of that path apply when a tool
 * acts: the gateway decides each call under the tedi's identity and policy,
 * and an approval it asks for is decided in Tedix's approval list.
 *
 * A private chat can also use the tedi's browser for signed-out browsing
 * and its scheduler for one-off reminders. The hosted Poppy identity uses
 * the same signed-out client as the tedi's own turns.
 */
import {
	GUEST_BROWSER_TOOL,
	GUEST_BROWSER_TOOLS,
	type GuestBrowserViewer,
	GUEST_BROWSER_SCRAPE_TOOL,
	GUEST_CRON_TOOL,
	GUEST_READ_SKILL_TOOL,
	GUEST_TURN_TEXT_CHARS,
	GuestToolRunInputSchema,
	GuestTurnLearnInputSchema,
	MEMORY_READS_BELONG_TO_CHAT,
	type PrivateDraftPreview,
	type GuestToolRunResult,
	type GuestTurnLearnResult,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { PERSONAL_ACCOUNT_OWN_CHAT_ONLY } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { reviewedPersonalAccountName } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_VIEWER_META_KEY } from "@tedix/auth/workspace-viewer-token";
import { CMS_DRAFT_PREVIEW_REQUEST_META_KEY } from "@tedix/mcp-shared/tool-result";
import { asSchema } from "ai";
import { BrowserActionRefused } from "./browser-tool-gates";
import { guestNativeTools } from "./guest-native-tools";
import type { GuestTurnHost } from "./guest-turn-host";
import {
	guestToolsRefusal,
	guestTurnLearnRefusal,
	NOT_A_PERSON,
	SHARED_WORKSPACE,
} from "./guest-turn-refusals";
import { errorText, guestLine } from "./guest-turn-text";
import type { ObserverToolExecutionEvidence } from "./observer-execution-evidence";
import {
	POPPY_AGENT_TOOL_CATALOG,
	POPPY_CALL_TOOL_NAME,
	POPPY_DISCOVER_TOOL_NAME,
} from "./poppy-agent-tools";
import { SignedInSiteRefused } from "./signed-in-site-tool";
import { createSkillReadTool } from "./skill-read";

const PERSONAL_ACCOUNT_IN_WORKSPACE =
	"This personal account was not read. A tedi reads a person's own account, such as Gmail, only for a message they sent themself in a chat nobody else can open. Say that plainly, and suggest asking in a private chat of their own if this one is shared.";
/** Work activity failures use a report-specific refusal. */
const WORK_ACTIVITY_CALLABLE = /\.list_activity$/;
/** One answer for a project that is missing and one the sender may not see. */
const REPORT_UNAVAILABLE =
	"This report is not available here. Say so without guessing why or what it holds.";
const CALLABLE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Who asked goes to the Worker log; a guest call writes no database row. */
function logGuestCall(
	scope: GuestTurnScope,
	tool: string,
	outcome: string,
): void {
	console.log(
		JSON.stringify({
			event: "tedi.guest_tool",
			tediId: scope.tediId,
			senderUserId: scope.senderUserId,
			workspaceId: scope.workspaceId,
			conversationId: scope.conversationId,
			tool,
			outcome,
		}),
	);
}

/**
 * The gateway parks a call that needs a person's decision and answers with
 * this sentence; approving the request in Tedix runs that exact call once.
 */
function approvalNeeded(
	text: string,
	tool: string,
): Extract<GuestToolRunResult, { status: "needsApproval" }> | null {
	const match =
		/Human approval required\. Request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) \(([a-z_]+)\)(?::\s*(\S+?))?(?:\.\s|\.$|$)/i.exec(
			text,
		);
	if (!match) return null;
	return {
		status: "needsApproval",
		approvalId: match[1]!,
		description: `Run ${tool} with this tedi's connected account. Approving it in Tedix runs this exact call once.`,
		url: match[3] ?? null,
		decidedIn: "tedix_approvals",
	};
}

export async function guestToolRun(
	this: GuestTurnHost,
	raw: unknown,
	viewer?: GuestBrowserViewer,
): Promise<GuestToolRunResult> {
	const parsed = GuestToolRunInputSchema.safeParse(raw);
	if (!parsed.success) return { status: "refused", reason: NOT_A_PERSON };
	const input = parsed.data;
	const done = (result: GuestToolRunResult): GuestToolRunResult => {
		logGuestCall(input, input.tool, result.status);
		return result;
	};
	const refusal = guestToolsRefusal(input);
	if (refusal) return done({ status: "refused", reason: refusal });
	try {
		await this.ensureIdentity({
			tediId: input.tediId,
			orgId: input.organizationId,
		});
		if (
			GUEST_BROWSER_TOOLS.includes(input.tool) ||
			input.tool === GUEST_CRON_TOOL
		) {
			// Reminders and signed-out reads use what is the tedi's own.
			if (
				input.othersCanOpen &&
				(input.tool === GUEST_CRON_TOOL ||
					input.tool === GUEST_BROWSER_SCRAPE_TOOL)
			)
				return done({
					status: "refused",
					reason: "This tedi tool requires a private chat.",
				});
			const definition = guestNativeTools(
				this,
				input,
				input.tool === GUEST_BROWSER_TOOL || input.tool === "browser_open"
					? viewer
					: undefined,
			)[input.tool];
			if (!definition?.execute)
				return done({
					status: "refused",
					reason: input.othersCanOpen
						? 'Other people can open this chat, so this tedi browses here only in the browser the person opened themself. Ask them to open the Browser tab beside this chat, go to the page and press "Let Tedi continue".'
						: "This tedi tool is unavailable.",
				});
			const schema = asSchema(definition.inputSchema);
			const args = await schema.validate?.(input.args);
			if (args?.success === false)
				return done({
					status: "refused",
					reason: `${input.tool} arguments do not match its input schema.`,
				});
			if (definition.needsApproval && !input.browserApprovalId)
				return done({ status: "browserApprovalRequired" });
			const result = await definition.execute(args?.value ?? input.args, {
				context: {},
				messages: [],
				toolCallId: `guest:${input.conversationId}:${input.tool}`,
			});
			if (isRecord(result) && result.ok === false)
				return done({
					status: "error",
					message: guestLine(result.error, 600) || "The tedi tool failed.",
					// Only the scheduler's own answer counts: a browser result can
					// carry anything the page or the script returned.
					...(input.tool === GUEST_CRON_TOOL && result.notApplied === true
						? { notApplied: true as const }
						: {}),
				});
			return done({ status: "ok", result });
		}
		if (input.tool === GUEST_READ_SKILL_TOOL) {
			const result = await createSkillReadTool(() => this.getPlatformClient())
				.execute!(input.args, {
				context: {},
				messages: [],
				toolCallId: `guest:${input.conversationId}`,
			});
			return done({ status: "ok", result });
		}
		if (
			input.tool === POPPY_DISCOVER_TOOL_NAME ||
			input.tool === POPPY_CALL_TOOL_NAME
		) {
			const entry = POPPY_AGENT_TOOL_CATALOG.find(
				(candidate) => candidate.name === input.tool,
			);
			const execute = this.getPoppyAgentTools()[input.tool]?.execute;
			if (!entry || !execute)
				return done({
					status: "refused",
					reason: "This tedi's Poppy identity is not available.",
				});
			const args = entry.inputSchema.safeParse(input.args);
			if (!args.success)
				return done({
					status: "refused",
					reason: `${input.tool} arguments do not match its input schema.`,
				});
			const result = await execute(args.data as never, {
				context: {},
				messages: [],
				toolCallId: `guest:${input.conversationId}:${input.tool}`,
			});
			return done({ status: "ok", result });
		}
		if (!CALLABLE.test(input.tool))
			return done({
				status: "refused",
				reason: "This is not one of this tedi's skills or connected tools.",
			});
		if (input.othersCanOpen)
			return done({ status: "refused", reason: SHARED_WORKSPACE });
		const mcp = await this.getMcpRuntime();
		if (!mcp)
			return done({
				status: "error",
				message: "This tedi's connected tools are unavailable.",
			});
		let personalAccounts: string[] = [];
		let draftPreview: PrivateDraftPreview | undefined;
		const result = await mcp.executeTool(
			"tedix_mcp_call_tool",
			{ callable: input.tool, args: input.args },
			// Workspace Code Mode consumes the result before presenting it to the model.
			{
				binding: null,
				resultAudience: "machine",
				onPersonalAccounts: (providerIds) => {
					personalAccounts = providerIds;
				},
				onDraftPreview: (preview) => {
					draftPreview = preview;
				},
				...(input.senderUserId
					? {
							privateMeta: {
								[WORKSPACE_VIEWER_META_KEY]: await this.signWorkspaceViewer({
									organizationId: input.organizationId,
									tediId: input.tediId,
									viewerSubject: input.senderUserId,
									workspaceId: input.workspaceId,
									conversationId: input.conversationId,
								}),
								...(input.privateDraftPreview
									? { [CMS_DRAFT_PREVIEW_REQUEST_META_KEY]: "browser" }
									: {}),
							},
						}
					: {}),
			},
		);
		const text =
			typeof result === "string" ? result : (JSON.stringify(result) ?? "");
		if (text.includes(PERSONAL_ACCOUNT_OWN_CHAT_ONLY))
			return done({ status: "refused", reason: PERSONAL_ACCOUNT_IN_WORKSPACE });
		// Turned away before it ran, so it is no "may have happened".
		if (text.includes(MEMORY_READS_BELONG_TO_CHAT))
			return done({ status: "refused", reason: MEMORY_READS_BELONG_TO_CHAT });
		return done(
			approvalNeeded(text, input.tool) ?? {
				status: "ok",
				result,
				...(personalAccounts.length
					? {
							personalRead: `Read your ${personalAccounts
								.map((id) => reviewedPersonalAccountName(id) ?? id)
								.join(" and ")} for this request`,
						}
					: {}),
				...(draftPreview ? { draftPreview } : {}),
			},
		);
	} catch (error) {
		if (
			error instanceof SignedInSiteRefused ||
			error instanceof BrowserActionRefused
		)
			return done({ status: "refused", reason: error.message });
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes(PERSONAL_ACCOUNT_OWN_CHAT_ONLY))
			return done({ status: "refused", reason: PERSONAL_ACCOUNT_IN_WORKSPACE });
		if (message.includes(MEMORY_READS_BELONG_TO_CHAT))
			return done({ status: "refused", reason: MEMORY_READS_BELONG_TO_CHAT });
		const approval = approvalNeeded(message, input.tool);
		if (approval) return done(approval);
		// Reading activity changes nothing, so a failed read reports its reason,
		// such as a name that matched nobody, instead of an unknown result.
		if (WORK_ACTIVITY_CALLABLE.test(input.tool))
			return done({
				status: "error",
				message: /\b(FORBIDDEN|NOT_FOUND)\b/.test(message)
					? REPORT_UNAVAILABLE
					: errorText(error),
				notApplied: true,
			});
		return done({ status: "error", message: errorText(error) });
	}
}

/**
 * Hand the finished guest turn to the tedi's normal after-turn learning. It
 * is queued in this object and runs after this call returned.
 */
export async function guestTurnLearn(
	this: GuestTurnHost,
	raw: unknown,
): Promise<GuestTurnLearnResult> {
	const parsed = GuestTurnLearnInputSchema.safeParse(raw);
	if (!parsed.success)
		return { accepted: false, reason: "The finished turn could not be read." };
	const input = parsed.data;
	const refusal = guestTurnLearnRefusal(input);
	if (refusal) return { accepted: false, reason: refusal };
	if (!input.userText.trim() || !input.replyText.trim())
		return { accepted: false, reason: "The turn has no message or no reply." };
	try {
		await this.ensureIdentity({
			tediId: input.tediId,
			orgId: input.organizationId,
		});
		const sessionKey = `workspace:${input.workspaceId}`;
		const runId = `${input.tediId}:guest:${input.turnId}`;
		const ts = Date.now();
		// As on the tedi's own turns, learning sees which tools ran and how they
		// ended, never their arguments or results.
		const executionEvidence = input.steps.map(
			(step, index): ObserverToolExecutionEvidence => ({
				ref: `${runId}:step:${index}:0:${step.tool}`,
				tool: step.tool,
				outcome: step.ok ? "succeeded" : "failed",
			}),
		);
		await this.dispatchTurnMemoryEffects({
			user: {
				role: "user",
				content: input.userText.slice(0, GUEST_TURN_TEXT_CHARS),
				sessionKey,
				ts,
			},
			assistant: {
				role: "assistant",
				content: input.replyText.slice(0, GUEST_TURN_TEXT_CHARS),
				sessionKey,
				ts,
			},
			runId,
			sessionKey,
			origin: "chat",
			...(input.tediOwnerUserId ? {} : { staysInChat: true, dailyLog: false }),
			...(executionEvidence.length > 0 ? { executionEvidence } : {}),
		});
		return { accepted: true };
	} catch (error) {
		return { accepted: false, reason: errorText(error) };
	}
}
