/**
 * Unread state for workspaces: what other people and agents did in a
 * workspace since the person last looked. The feed rows come from
 * `@tedix/db/queries/workspace-unread`; this module decides which of them
 * count and how a read marker moves.
 */

import type {
	WorkspaceUnreadItem,
	WorkspaceUnreadKind,
} from "@tedix/api-contract/schemas/workspace-unread";
import { unreadItemAsks } from "@tedix/api-contract/schemas/workspace-unread";
import { OutputReaderNoticeSchema } from "@tedix/api-contract/schemas/output-reader-notice";
import { WorkspaceChangeSummarySchema } from "@tedix/api-contract/schemas/workspace-feed";
import type { WorkspaceChatFollowState } from "@tedix/db/queries/workspace-chat-follow";
import type {
	WorkspaceReadMarker,
	WorkspaceUnreadFeedRow,
} from "@tedix/db/queries/workspace-unread";

export interface WorkspaceUnread {
	/** Chat messages and agent results, newest first. */
	chat: WorkspaceUnreadItem[];
	/** Ordinary saves group by file; each announced revision has its own entry. */
	files: WorkspaceUnreadItem[];
}

function chatKind(
	row: WorkspaceUnreadFeedRow,
	operation: string,
	outcome: string,
): WorkspaceUnreadKind | null {
	if (operation === "turn.started")
		return row.actorKind === "user" || row.actorKind === "tedi"
			? "message"
			: null;
	if (operation === "turn.finished")
		return outcome === "applied" ? "agent_reply" : "agent_stopped";
	if (operation === "approval.requested") return "needs_decision";
	// A run started in the chat, or a reminder, posted without anyone asking.
	if (
		operation === "agent_run.ended" ||
		operation === "agent_run.question" ||
		operation === "reminder.posted"
	)
		return "agent_reply";
	return null;
}

/** The chats a person has, by conversation id, and what each is set to. */
export type WorkspaceChatFollows = ReadonlyMap<
	string,
	WorkspaceChatFollowState
>;

/**
 * Whether a person gets notifications for a chat: they took part in it or
 * turned notifications on, and did not turn them off.
 */
export function chatNotificationsOn(
	follows: WorkspaceChatFollows,
	conversationId: string | undefined,
): boolean {
	const state = follows.get(conversationId ?? "");
	return state === "joined" || state === "on";
}

/**
 * Pick the unread rows out of a workspace's recent feed. `rows` are newest
 * first and already exclude the reader's own actions.
 *
 * Chat rows count only in the chats the reader gets notifications for. A
 * request for a decision counts in every chat, whatever the reader chose.
 */
export function unreadFromFeed(
	rows: readonly WorkspaceUnreadFeedRow[],
	marker: WorkspaceReadMarker,
	follows: WorkspaceChatFollows,
): WorkspaceUnread {
	const chat: WorkspaceUnreadItem[] = [];
	const files = new Map<string, WorkspaceUnreadItem>();
	for (const row of rows) {
		if (row.seq <= marker.floor) continue;
		const byAgent = row.actorKind !== "user";
		if (row.kind === "output") {
			if (row.seq <= (marker.files[row.entityId] ?? marker.floor)) continue;
			const readerNotice = row.readerNotice
				? OutputReaderNoticeSchema.safeParse(row.readerNotice).data
				: undefined;
			const key = readerNotice ? String(row.seq) : `file:${row.entityId}`;
			if (row.seq <= (marker.inboxReads?.[key] ?? 0)) continue;
			if (files.has(key)) continue;
			files.set(key, {
				id: String(row.seq),
				kind: "file",
				byAgent,
				actorId: row.actorId,
				occurredAt: row.occurredAt,
				outputId: row.entityId,
				title: row.title,
				...(readerNotice && { readerNotice }),
			});
			continue;
		}
		if (
			marker.defaultsAfter === null ||
			row.seq <= Math.max(marker.chat, marker.defaultsAfter ?? 0) ||
			!row.runSummary
		)
			continue;
		let summary;
		try {
			summary = WorkspaceChangeSummarySchema.safeParse(
				JSON.parse(row.runSummary),
			);
		} catch {
			continue;
		}
		const action = summary.success ? summary.data.action : undefined;
		if (!summary.success || action?.resource !== "conversation") continue;
		if (summary.data.quiet) continue;
		const conversationId = summary.data.conversationId;
		if (row.seq <= (marker.chats[conversationId ?? ""] ?? 0)) continue;
		const chatScheduleId =
			action.operation === "reminder.posted"
				? summary.data.chatScheduleId
				: undefined;
		const kind = chatScheduleId
			? "scheduled_reminder"
			: chatKind(row, action.operation, action.outcome);
		if (!kind) continue;
		if (!unreadItemAsks({ kind }) && marker.inboxReads?.[String(row.seq)])
			continue;
		if (
			kind !== "needs_decision" &&
			!chatNotificationsOn(follows, conversationId)
		)
			continue;
		chat.push({
			id: String(row.seq),
			kind,
			byAgent: byAgent || kind !== "message",
			actorId: row.actorId,
			occurredAt: row.occurredAt,
			...(conversationId ? { conversationId } : {}),
			...(chatScheduleId ? { chatScheduleId } : {}),
			...(action.traceId ? { turnId: action.traceId } : {}),
		});
	}
	return { chat, files: [...files.values()] };
}

/** The chats the person acted in, read from their own feed rows. */
export function chatsTakenPartIn(
	ownRows: readonly WorkspaceUnreadFeedRow[],
): string[] {
	const chats = new Set<string>();
	for (const row of ownRows) {
		if (row.kind !== "run" || row.actorKind !== "user" || !row.runSummary)
			continue;
		try {
			const summary = WorkspaceChangeSummarySchema.safeParse(
				JSON.parse(row.runSummary),
			);
			if (
				summary.success &&
				summary.data.action?.resource === "conversation" &&
				summary.data.conversationId
			)
				chats.add(summary.data.conversationId);
		} catch {
			// A row that cannot be read names no chat.
		}
	}
	return [...chats];
}

export type WorkspaceReadTarget =
	| { type: "chat"; conversationId?: string; position?: number }
	| { type: "file"; outputId: string }
	| { type: "all" }
	| { type: "visit" };

/**
 * Move a marker after the person looked at something. `position` is the
 * workspace's newest feed sequence number. A first visit starts the marker at
 * that position, so history from before the person ever opened the workspace
 * is never unread. A chat mark that names the position the person saw moves
 * no further than it, and never past the workspace's newest position, so a
 * reply that arrived while the mark was on its way stays unread.
 */
export function advanceReadMarker(
	marker: WorkspaceReadMarker | null,
	target: WorkspaceReadTarget,
	position: number,
): WorkspaceReadMarker {
	if (!marker || target.type === "all")
		return {
			floor: position,
			chat: position,
			chats: {},
			files: {},
			...(marker?.defaultsAfter === null && { defaultsAfter: null }),
		};
	if (target.type === "visit")
		return marker.defaultsAfter === null
			? { ...marker, defaultsAfter: position }
			: marker;
	if (target.type === "chat") {
		const seen = Math.min(target.position ?? position, position);
		if (!target.conversationId) {
			const chat = Math.max(marker.chat, seen);
			// A conversation already read further than this keeps its marker.
			const chats = Object.fromEntries(
				Object.entries(marker.chats).filter(([, seq]) => seq > chat),
			);
			return { ...marker, chat, chats };
		}
		const chats = { ...marker.chats };
		// Rows written before conversations were recorded have no id; seeing
		// any conversation clears them too.
		for (const id of [target.conversationId, ""])
			chats[id] = Math.max(chats[id] ?? 0, seen);
		return { ...marker, chats };
	}
	return {
		...marker,
		files: {
			...marker.files,
			[target.outputId]: Math.max(marker.files[target.outputId] ?? 0, position),
		},
	};
}
