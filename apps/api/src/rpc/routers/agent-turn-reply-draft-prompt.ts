import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import type { AgentTurnAttentionKind } from "@tedix/api-contract/schemas/agent-turn-triage";
import type { AgentTurnTriagePolicy } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import { getSkillEntryForMcp } from "@tedix/db/queries/cognitive/skill-lookups";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItems } from "@tedix/db/queries/work-items/work-item-lists";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { oneLine } from "@tedix/worker-kit/text";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { buildReplyDraftExamplesBlock } from "../../services/reply-draft-examples";
import type { BaseContext } from "../orpc";
import { type InteractionRow, PROMPT_TEXT_LIMIT } from "./agent-turn-attention";

const PEER_SESSION_LIMIT = 10;
const BOARD_ITEM_LIMIT = 10;
const SKILL_TEXT_LIMIT = 6_000;

type BoardItem = Pick<
	WorkItem,
	"id" | "title" | "description" | "disposition" | "priority" | "projectId"
>;

/**
 * The board context a drafting turn needs, read server-side so the tedi makes
 * no reads of its own: the linked Work Item and up to
 * {@link BOARD_ITEM_LIMIT} accepted Work Items of the question's project.
 */
function renderReplyDraftBoard(params: {
	linked: BoardItem | null;
	projectId: string | null;
	accepted: readonly BoardItem[];
}): string {
	const lines: string[] = [];
	const { linked } = params;
	if (linked) {
		lines.push(
			`Linked Work Item ${linked.id} [${linked.disposition}, ${linked.priority}]: ${oneLine(linked.title, 200)}`,
		);
		if (linked.description?.trim()) {
			lines.push(`  ${oneLine(linked.description, 600)}`);
		}
	} else {
		lines.push("Linked Work Item: none");
	}
	if (!params.projectId) {
		lines.push("Accepted project Work Items: no project");
		return lines.join("\n");
	}
	const accepted = params.accepted
		.filter((item) => item.id !== linked?.id)
		.slice(0, BOARD_ITEM_LIMIT);
	lines.push(`Accepted Work Items of project ${params.projectId}:`);
	if (accepted.length === 0) lines.push("- none");
	for (const item of accepted) {
		lines.push(`- ${item.id} [${item.priority}]: ${oneLine(item.title, 160)}`);
	}
	return lines.join("\n");
}

/** Render one immutable published drafting-prompt snapshot. */
export function renderReplyDraftPrompt(
	defaults: AgentTurnDefaults,
	params: {
		request: Pick<
			InteractionRow,
			"id" | "subject" | "prompt" | "workItemId" | "projectId"
		>;
		sessions: ReadonlyArray<{ label: string; state: string; summary: string }>;
		skillSlug?: string;
		/** The drafting skill's body, read server-side; absent when unavailable. */
		skillContent?: string | null;
		/** The rendered board block ({@link renderReplyDraftBoard}). */
		board?: string;
		turnTypeChoices?: readonly string[];
		/** The user's past replies block; placed at `{{examples}}`, else after the sessions. */
		examples?: string;
		/** Whether the turn asks the user for something; omitted when not judged. */
		attention?: AgentTurnAttentionKind | null;
		/** The steering instruction of an off-track turn; replaces the turn kind. */
		steer?: string | null;
	},
): string {
	const prompt =
		params.request.prompt.length > PROMPT_TEXT_LIMIT
			? `${params.request.prompt.slice(0, PROMPT_TEXT_LIMIT)}\n[truncated]`
			: params.request.prompt;
	const sessions =
		params.sessions.length > 0
			? params.sessions
					.slice(0, PEER_SESSION_LIMIT)
					.map(
						(session) =>
							`- ${oneLine(session.label || "(unlabelled)", 80)} [${session.state}]: ${oneLine(session.summary, 240)}`,
					)
					.join("\n")
			: "- none reported";
	const values: Record<string, string> = {
		requestId: params.request.id,
		subject: oneLine(params.request.subject, 300),
		workItemId: params.request.workItemId ?? "none",
		projectId: params.request.projectId ?? "none",
		prompt,
		sessions,
		board: params.board?.trim() || "unavailable; draft from the question alone",
		skill: renderSkillBlock(params.skillSlug, params.skillContent),
		turnKind:
			params.steer ??
			(params.attention ? defaults.attention.turnKind[params.attention] : ""),
		turnTypeChoices: params.turnTypeChoices?.length
			? params.turnTypeChoices.join(", ")
			: "a short label you choose, such as approval, continue, status, correction",
	};
	const examples = params.examples ?? "";
	const lines = defaults.replyDraft.lines;
	const placed = lines.some((line) => line.includes("{{examples}}"));
	const anchor = placed
		? -1
		: lines.findIndex((line) => line.includes("{{sessions}}"));
	return lines
		.flatMap((line, index) => {
			const rendered = line.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
				key === "examples"
					? examples
					: key in values
						? (values[key] as string)
						: match,
			);
			return index === anchor && examples
				? [rendered, "", examples]
				: [rendered];
		})
		.concat(anchor === -1 && !placed && examples ? ["", examples] : [])
		.join("\n");
}

function renderSkillBlock(
	slug: string | undefined,
	content: string | null | undefined,
): string {
	if (!slug) return "(No drafting skill is configured.)";
	const body = content?.trim();
	if (!body) {
		return `(The drafting skill "${slug}" is unavailable; use the style below.)`;
	}
	const bounded =
		body.length > SKILL_TEXT_LIMIT
			? `${body.slice(0, SKILL_TEXT_LIMIT)}\n[truncated]`
			: body;
	return `Drafting skill "${slug}"; follow it where it differs from the style below:\n<<<\n${bounded}\n>>>`;
}

/** The board block for a drafting prompt; a read failure drafts without it. */
export async function replyDraftBoard(
	context: BaseContext,
	orgId: string,
	request: InteractionRow,
): Promise<string> {
	try {
		const listAccepted = (projectId: string | null) =>
			projectId
				? listWorkItems(context.db, {
						orgId,
						projectId,
						disposition: "accepted",
						limit: BOARD_ITEM_LIMIT + 1,
					})
				: Promise.resolve([]);
		const readLinked = request.workItemId
			? getWorkItemById(context.db, request.workItemId, orgId)
			: Promise.resolve(null);
		// The question's own project lets both reads run at once; otherwise the
		// project comes from the linked Work Item.
		const [linked, known] = await Promise.all([
			readLinked,
			listAccepted(request.projectId),
		]);
		const projectId = request.projectId ?? linked?.projectId ?? null;
		const accepted = request.projectId ? known : await listAccepted(projectId);
		return renderReplyDraftBoard({ linked, projectId, accepted });
	} catch (error) {
		console.warn("reply-draft board unavailable", {
			requestId: request.id,
			exception: safeExceptionTopology(error),
		});
		return "";
	}
}

/** The drafting skill's body as the drafting tedi may read it, else null. */
export async function replyDraftSkill(
	context: BaseContext,
	orgId: string,
	params: { slug: string | undefined; tediId: string },
): Promise<string | null> {
	if (!params.slug) return null;
	try {
		const entry = await getSkillEntryForMcp(context.db, orgId, {
			slug: params.slug,
			tediId: params.tediId,
		});
		return entry && entry.lifecycleState !== "archived" ? entry.content : null;
	} catch (error) {
		console.warn("reply-draft skill unavailable", {
			slug: params.slug,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}

/** The examples block for a drafting prompt; a read failure drafts without it. */
export async function replyDraftExamples(
	context: BaseContext,
	policy: AgentTurnTriagePolicy,
	params: { orgId: string; targetUserId: string; request: InteractionRow },
): Promise<string> {
	const { examples } = policy.drafting;
	if (!examples.enabled) return "";
	try {
		return await buildReplyDraftExamplesBlock(context.db, {
			...params,
			count: examples.count,
		});
	} catch (error) {
		console.warn("reply-draft examples unavailable", {
			requestId: params.request.id,
			exception: safeExceptionTopology(error),
		});
		return "";
	}
}
