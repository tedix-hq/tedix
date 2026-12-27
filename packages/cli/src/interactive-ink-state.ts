import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { CommandContext } from "./command-types";
import { approvalScopeKey } from "./composer";
import type { TerminalOutput } from "./format";
import { DEFAULT_TEDIX_MCP_URL } from "./gateway-urls";
import {
	type HomeRunSummary,
	isSettledHomeStatus,
	summarizeHomePayload,
} from "./home-payload";
import type { InFlightRegistry } from "./inflight";
import type { InkReplBridge } from "./ink-bridge";
import {
	approvalReasonForDisplay,
	askHumanQuestion,
	backgroundSettleInk,
} from "./interactive-ink-settle";
import type { LiveActivityPanel } from "./live-panel";
import { parseQuestionPrompt } from "./question-prompt";
import { type CliOptions, defaultConversationId } from "./shared";
import { listThreads, setThread } from "./thread-store";

export interface SessionRow {
	id: string;
	title: string;
	lastMessageAt?: string;
}

/** Mutable state shared by the interactive Ink REPL's dispatch and session handlers. */
export interface InkReplState {
	ctx: CommandContext;
	options: CliOptions | undefined;
	registry: InFlightRegistry;
	panel: LiveActivityPanel;
	bridge: InkReplBridge;
	sink: TerminalOutput;
	muxAbort: AbortController;
	connectedWorkspace: string;
	// The most recent /sessions listing, so /resume <n> can pick by number.
	sessionListing: SessionRow[];
	// A /compact context brief awaiting attachment to the next outgoing message.
	pendingContextBrief: string | null;
	// Explicitly session-local approval memory. Never persisted and never shared
	// with another terminal or Home conversation.
	alwaysApproveScopes: Set<string>;
	// homeRunId → delegated tedi label ("CTO"), captured at dispatch/settle so
	// the conversation poller can attribute a run's later async-completion
	// message (the tedi's actual answer) to the tedi instead of "● Kernel".
	runTediLabels: Map<string, string>;
}

export function parseSessionRows(payload: unknown): SessionRow[] {
	const root = isRecord(payload) ? payload : {};
	const arr = Array.isArray(root.conversations)
		? root.conversations
		: Array.isArray(payload)
			? payload
			: [];
	const rows: SessionRow[] = [];
	for (const entry of arr) {
		if (!isRecord(entry)) continue;
		const id = typeof entry.id === "string" ? entry.id : "";
		if (!id) continue;
		rows.push({
			id,
			// The server falls back to the conversation id as the title; treat
			// that as "untitled" so aliases/placeholders can render instead.
			title:
				typeof entry.title === "string" && entry.title !== id
					? entry.title
					: "",
			...(typeof entry.lastMessageAt === "string"
				? { lastMessageAt: entry.lastMessageAt }
				: {}),
		});
	}
	return rows;
}

export function threadAliasFor(targetConversationId: string): string | null {
	return (
		listThreads().find((t) => t.conversationId === targetConversationId)
			?.name ?? null
	);
}

// Switch every conversation-scoped surface to another session: future
// dispatches (ctx), ops.send + one-shot helpers (options), and the proactive
// message poller (bridge). In-flight runs keep settling against their
// original conversation — registry entries carry their own conversationId.
export function switchSession(
	state: InkReplState,
	id: string,
	note?: string,
	announce = true,
): string {
	const { ctx, options, bridge, sink } = state;
	ctx.conversationId = id;
	if (options) options.conversationId = id;
	bridge.setPollerConversation(id);
	// Prefer the local thread alias, then the server-side title from the
	// last /sessions listing — landing on a raw conversation id reads like
	// an error even when the switch worked.
	const alias =
		threadAliasFor(id) ??
		(state.sessionListing.find((row) => row.id === id)?.title || null);
	const announcement = `✓ Now in session ${alias ? `“${alias}” · ` : ""}${id}${note ? ` — ${note}` : ""}`;
	if (announce) sink.log(announcement);
	return announcement;
}

// Fresh session id. A named session reuses the --thread alias convention so
// `tedix --thread <name> chat` reopens it from any directory.
export function freshSessionId(name?: string): string {
	if (name) {
		const id = `home:cli:thread:${name.replace(/[^a-zA-Z0-9_.:-]+/g, "-").slice(-80)}`;
		setThread(name, id);
		return id;
	}
	return `${defaultConversationId()}:${Date.now().toString(36)}`;
}

// Full CliOptions literal for inline settlement waits (/compact). Mirrors the
// backgroundSettleInk options in the plain-text dispatch.
export function inlineSettleOptions(state: InkReplState): CliOptions {
	const { ctx } = state;
	return {
		conversationId: ctx.conversationId,
		follow: true,
		includeArchived: false,
		json: ctx.json,
		noColor: !ctx.color.enabled,
		poll: true,
		pollIntervalMs: ctx.pollIntervalMs,
		pollTimeoutMs: 90_000,
		repoContext: false,
		requireCodeProof: false,
		requireWorkstation: false,
		url: ctx.client
			? ((ctx.client as unknown as { url?: string }).url ??
				DEFAULT_TEDIX_MCP_URL)
			: DEFAULT_TEDIX_MCP_URL,
	};
}

// Attach any active Home run to the same non-blocking settlement path used
// by a freshly submitted message. Approval commands are a second dispatch
// surface: a proposed multi-tedi plan is initially settled while it waits for
// consent, then /approve transitions that existing parent run back to active.
// Without registering that transition, the work ran correctly server-side
// but the TUI stayed visually idle and never rendered its child rows.
export function trackBackgroundRun(
	state: InkReplState,
	summary: HomeRunSummary,
	label: string,
	conversationId: string,
): void {
	const { ctx, registry, panel, bridge, muxAbort, runTediLabels } = state;
	if (isSettledHomeStatus(summary.status)) return;
	if (registry.list().some((entry) => entry.homeRunId === summary.homeRunId)) {
		return;
	}

	const inflightEntry = registry.add({
		homeRunId: summary.homeRunId,
		label,
		conversationId,
	});
	panel.add(inflightEntry);

	void backgroundSettleInk({
		client: ctx.client,
		homeRunId: summary.homeRunId,
		initialSummary: summary,
		onPendingApproval: (pending) => presentInkApproval(state, pending),
		onPendingQuestion: (pending) => presentInkQuestion(state, pending),
		onTediLabel: (homeRunId, tediLabel) =>
			runTediLabels.set(homeRunId, tediLabel),
		options: {
			...inlineSettleOptions(state),
			conversationId,
			pollTimeoutMs: 120_000,
		},
		color: ctx.color,
		registry,
		panel,
		bridge,
		signal: muxAbort.signal,
	});
}

export async function resolveInkApproval(
	state: InkReplState,
	input: {
		homeRunId: string;
		decision: "approve" | "reject";
		rememberForSession: boolean;
		scope: string;
		targetLabel: string;
	},
): Promise<void> {
	const { ctx, bridge, alwaysApproveScopes, runTediLabels } = state;
	const response = await ctx.client.respondHomeApproval({
		homeRunId: input.homeRunId,
		decision: input.decision,
		note: `${input.decision}${input.rememberForSession ? ` (always:${input.scope})` : ""} from tedix-cli TUI`,
	});
	if (input.decision === "reject") return;
	if (input.rememberForSession) {
		// Remember consent only after Home accepts it. A transient RPC failure must
		// leave the next matching delegation actionable instead of silently
		// auto-approving it.
		alwaysApproveScopes.add(input.scope);
	}

	let approved = summarizeHomePayload(response);
	try {
		approved =
			summarizeHomePayload(await ctx.client.readHomeRun(input.homeRunId)) ??
			approved;
	} catch {
		// The approval response is authoritative enough to acknowledge consent;
		// the conversation poller remains the fail-soft completion path.
	}
	if (!approved) return;
	bridge.markMessageSeen(`${approved.homeRunId}:assistant`);
	if (approved.targetTediLabel?.trim()) {
		runTediLabels.set(approved.homeRunId, approved.targetTediLabel.trim());
	}
	trackBackgroundRun(
		state,
		approved,
		approved.targetTediLabel?.trim() || input.targetLabel,
		approved.conversationId ?? ctx.conversationId,
	);
}

export async function presentInkApproval(
	state: InkReplState,
	summary: HomeRunSummary,
): Promise<void> {
	const { bridge, alwaysApproveScopes } = state;
	const scope = approvalScopeKey(summary);
	const targetLabel =
		summary.targetTediLabel?.trim() || summary.progressLabel?.trim() || "Home";
	const detail =
		summary.delegationObjective?.trim() ||
		summary.assistantText?.trim() ||
		"Review and resolve this requested action.";
	if (alwaysApproveScopes.has(scope)) {
		await resolveInkApproval(state, {
			homeRunId: summary.homeRunId,
			decision: "approve",
			rememberForSession: true,
			scope,
			targetLabel,
		});
		bridge.commitLines("system", [
			`${targetLabel} auto-approved for this session. Dispatching…`,
		]);
		return;
	}
	bridge.showApproval({
		homeRunId: summary.homeRunId,
		targetLabel,
		detail: detail.length > 280 ? `${detail.slice(0, 277)}…` : detail,
		reason: approvalReasonForDisplay(summary, targetLabel),
		scope,
		scopeLabel:
			summary.targetTediId || summary.targetTediLabel
				? `${targetLabel} delegations`
				: scope,
	});
}

export function presentInkQuestion(
	state: InkReplState,
	summary: HomeRunSummary,
): void {
	const raw = askHumanQuestion(summary);
	if (!raw) return;
	const parsed = parseQuestionPrompt(raw);
	state.bridge.showQuestion({
		homeRunId: summary.homeRunId,
		prompt: parsed.prompt,
		options: parsed.options,
	});
}
