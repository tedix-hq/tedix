import { env } from "cloudflare:workers";
import type {
	WorkspaceUnreadAnchor,
	WorkspaceUnreadItem,
	WorkspaceUnreadState,
} from "@tedix/api-contract/schemas/workspace-unread";
import {
	activeWorkspaceMutes,
	WebPushPreferencesSchema,
} from "@tedix/api-contract/schemas/web-push";
import { listPushConfigs } from "@tedix/db/queries/web-push";
import { createLogger } from "@tedix/worker-kit/logger";
import { listWorkspaceOutputIndexCurrentAccess } from "@tedix/db/queries/workspace-feed/read";
import { listFileNewsChoices } from "@tedix/db/queries/resource-news";
import {
	listWorkspaceFeedPositions,
	listWorkspaceReadMarkers,
	listWorkspaceUnreadFeed,
	listWorkspaceUnreadFeeds,
	WORKSPACE_READ_MARKER_LIMIT,
	WORKSPACE_UNREAD_ROW_LIMIT,
	type WorkspaceReadMarker,
} from "@tedix/db/queries/workspace-unread";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import { listOsWorkspacesVisibleToPerson } from "../../services/os-workspace-visibility";
import { chatFollowsByWorkspace } from "../../services/workspace-chat-follow";
import {
	chatNotificationsOn,
	unreadFromFeed,
	type WorkspaceChatFollows,
	type WorkspaceUnread,
} from "../../services/workspace-unread";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";
import { queryDb } from "./workspace-request-context";
import { workspaceRuntime } from "../../services/workspace-runtime";

const log = createLogger<{ workspaceId: string }>({
	component: "workspace-unread",
});
/** Workspaces read together; most people have news in fewer. */
const UNREAD_BATCH_SIZE = 50;
/** Most nonempty groups returned by either cross-workspace read. */
const UNREAD_GROUP_LIMIT = 20;
/** Most file candidates checked in one cross-workspace read. */
const UNREAD_FILE_LIMIT = 30;

/**
 * A chat that was deleted, or moved away, leaves its activity in the feed,
 * where nobody can open it to mark it read. Count only the chats the workspace
 * still has, and name them. If the workspace cannot say, everything keeps
 * counting.
 */
async function existingChats(
	organizationId: string,
	workspaceId: string,
	chat: WorkspaceUnreadItem[],
): Promise<WorkspaceUnreadItem[]> {
	const ids = [...new Set(chat.flatMap((item) => item.conversationId ?? []))];
	const runtime = workspaceRuntime(env);
	if (ids.length === 0 || !runtime) return chat;
	let conversations;
	try {
		const chats = await runtime.conversationTitles(
			{ organizationId, workspaceId },
			ids,
		);
		conversations = new Map(chats.map((row) => [row.id, row]));
	} catch (error) {
		log.warn("Unread chats could not be checked against the workspace", {
			event: "workspace.unread_chat_check_failed",
			workspaceId,
			error,
		});
		return chat;
	}
	return chat.flatMap((item) => {
		if (!item.conversationId) return [item];
		const conversation = conversations.get(item.conversationId);
		if (!conversation) return [];
		// The task launch writes a synthetic turn to give the run a chat link.
		// Its start and receipt are not messages. Later chat turns still notify.
		if (
			conversation.taskLaunchTurnId &&
			item.turnId === conversation.taskLaunchTurnId &&
			item.kind !== "needs_decision"
		)
			return [];
		return [{ ...item, title: conversation.title }];
	});
}

/** Unread state belongs to a person signed in to Tedix OS, never to an agent or key. */
export function reader(context: BaseContext) {
	if (
		context.authType !== "user" ||
		!context.userId ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Unread state requires a person signed in to Tedix OS",
		);
	return {
		scope: { organizationId: requireOrgId(context), userId: context.userId },
		readerIds: [context.userId, context.user?.sub].filter(
			(id): id is string => !!id,
		),
	};
}

export function counts(workspaceId: string, unread: WorkspaceUnread) {
	return {
		workspaceId,
		chat: unread.chat.length,
		files: unread.files.length,
		total: unread.chat.length + unread.files.length,
	};
}

function state(
	workspaceId: string,
	unread: WorkspaceUnread,
	follows: WorkspaceChatFollows,
): WorkspaceUnreadState {
	const conversations = new Map<
		string,
		{ count: number; position: number; firstUnread?: WorkspaceUnreadAnchor }
	>();
	// The feed is newest first, so each mapped turn replaces a newer anchor.
	for (const item of unread.chat) {
		const id = item.conversationId ?? "";
		const entry = conversations.get(id);
		conversations.set(id, {
			count: (entry?.count ?? 0) + 1,
			position: Math.max(entry?.position ?? 0, Number(item.id)),
			firstUnread:
				item.conversationId && item.turnId
					? {
							turnId: item.turnId,
							part: item.kind === "message" ? "message" : "reply",
						}
					: entry?.firstUnread,
		});
	}
	return {
		...counts(workspaceId, unread),
		fileIds: unread.files.flatMap((item) => item.outputId ?? []),
		conversations: [...conversations].map(([conversationId, entry]) => ({
			conversationId,
			...entry,
		})),
		notifyingConversationIds: [...follows.keys()].filter((id) =>
			chatNotificationsOn(follows, id),
		),
	};
}

export async function unreadByWorkspace(context: BaseContext) {
	const { scope, readerIds } = reader(context);
	const db = queryDb(context);
	const [markers, [saved]] = await Promise.all([
		listWorkspaceReadMarkers(db, scope),
		listPushConfigs(db, scope, "preferences"),
	]);
	const entries: Array<{ workspace: OsWorkspaceRow; unread: WorkspaceUnread }> =
		[];
	let partial = markers.size === WORKSPACE_READ_MARKER_LIMIT;
	const positions = await listWorkspaceFeedPositions(db, scope.organizationId, [
		...markers.keys(),
	]);
	const moved = [...markers].filter(
		([id, marker]) => (positions.get(id) ?? 0) > marker.floor,
	);
	if (moved.length === 0) return { entries, partial };
	const preferences = WebPushPreferencesSchema.safeParse(saved?.value);
	// Read markers do not move while a workspace is muted, so what arrived in
	// the meantime is counted again as soon as the mute ends.
	const muted = new Set(
		preferences.success
			? activeWorkspaceMutes(preferences.data, Date.now()).mutedWorkspaceIds
			: [],
	);
	let fileBudget = UNREAD_FILE_LIMIT;
	for (let offset = 0; offset < moved.length; offset += UNREAD_BATCH_SIZE) {
		const batch = moved.slice(offset, offset + UNREAD_BATCH_SIZE);
		const ids = batch.map(([id]) => id);
		const [results, follows] = await Promise.all([
			listWorkspaceUnreadFeeds(db, {
				organizationId: scope.organizationId,
				readerIds,
				workspaces: batch.map(([workspaceId, marker]) => ({
					workspaceId,
					afterSeq: marker.floor,
				})),
			}),
			chatFollowsByWorkspace(db, { scope, readerIds }, ids),
		]);
		const feeds = batch.map(([workspaceId, marker], index) => {
			const rows = results[index] ?? [];
			const unread = unreadFromFeed(
				rows,
				marker,
				follows.get(workspaceId) ?? new Map(),
			);
			return {
				workspaceId,
				marker,
				reachedRowLimit: rows.length === WORKSPACE_UNREAD_ROW_LIMIT,
				files: unread.files,
				chat: muted.has(workspaceId)
					? unread.chat.filter((item) => item.kind === "needs_decision")
					: unread.chat,
			};
		});
		// Access is checked now, not when the marker was written: a workspace
		// made private or archived since then drops out.
		const [workspaces, choices, chats] = await Promise.all([
			listOsWorkspacesVisibleToPerson(
				context,
				scope.organizationId,
				feeds.flatMap((feed) =>
					feed.chat.length + feed.files.length > 0 ? [feed.workspaceId] : [],
				),
			),
			listFileNewsChoices(
				db,
				scope,
				feeds.flatMap((feed) =>
					feed.files.flatMap((item) => item.outputId ?? []),
				),
			),
			Promise.all(
				feeds.map((feed) =>
					existingChats(scope.organizationId, feed.workspaceId, feed.chat),
				),
			),
		]);
		const found = feeds.flatMap((feed, index) => {
			const workspace = workspaces.get(feed.workspaceId);
			if (workspace?.status !== "active") return [];
			const files = filesWithNewsOn(
				choices,
				feed.workspaceId,
				feed.files,
				feed.marker.defaultsAfter,
				muted.has(feed.workspaceId),
			);
			const candidates = files.slice(0, fileBudget);
			fileBudget -= candidates.length;
			return [
				{
					workspace,
					chat: chats[index] ?? [],
					candidates,
					// Hundreds of rows with nothing for this person among them are
					// no reason to call the count incomplete.
					partial:
						(feed.reachedRowLimit &&
							candidates.length + (chats[index]?.length ?? 0) > 0) ||
						candidates.length < files.length,
					scanned: offset + index + 1,
				},
			];
		});
		const outputs = await readableUnreadFiles(
			context,
			found.flatMap((entry) => fileRefs(entry.workspace.id, entry.candidates)),
		);
		for (const entry of found) {
			partial ||= entry.partial;
			const unread = {
				chat: entry.chat,
				files: withTitles(outputs, entry.workspace.id, entry.candidates),
			};
			if (unread.chat.length + unread.files.length === 0) continue;
			entries.push({ workspace: entry.workspace, unread });
			if (entries.length === UNREAD_GROUP_LIMIT)
				return { entries, partial: partial || entry.scanned < moved.length };
		}
	}
	return { entries, partial };
}

/** One workspace's unread counts and the chats the person is notified about. */
export async function workspaceState(
	context: BaseContext,
	workspaceId: string,
	marker: WorkspaceReadMarker | null,
): Promise<WorkspaceUnreadState> {
	const { scope, readerIds } = reader(context);
	const db = queryDb(context);
	const follows =
		(await chatFollowsByWorkspace(db, { scope, readerIds }, [workspaceId])).get(
			workspaceId,
		) ?? new Map();
	if (!marker) return state(workspaceId, { chat: [], files: [] }, follows);
	const unread = unreadFromFeed(
		await listWorkspaceUnreadFeed(db, {
			organizationId: scope.organizationId,
			workspaceId,
			afterSeq: marker.floor,
			readerIds,
		}),
		marker,
		follows,
	);
	const [chat, choices] = await Promise.all([
		existingChats(scope.organizationId, workspaceId, unread.chat),
		listFileNewsChoices(
			db,
			scope,
			unread.files.flatMap((item) => item.outputId ?? []),
		),
	]);
	const files = filesWithNewsOn(
		choices,
		workspaceId,
		unread.files,
		marker.defaultsAfter,
		false,
	);
	const outputs = await readableUnreadFiles(
		context,
		fileRefs(workspaceId, files),
	);
	return state(
		workspaceId,
		{ chat, files: withTitles(outputs, workspaceId, files) },
		follows,
	);
}

function filesWithNewsOn(
	choices: Awaited<ReturnType<typeof listFileNewsChoices>>,
	workspaceId: string,
	items: WorkspaceUnreadItem[],
	defaultsAfter: number | null | undefined,
	workspaceMuted: boolean,
) {
	return items.filter((item) => {
		const choice = choices.get(item.outputId ?? "");
		if (!choice || choice.choice === "default")
			return (
				!workspaceMuted &&
				defaultsAfter !== null &&
				Number(item.id) > (defaultsAfter ?? 0)
			);
		return (
			choice.choice === "follow" &&
			(choice.workspaceId !== workspaceId || Number(item.id) > choice.after)
		);
	});
}

type FileRef = { workspaceId: string; outputId: string };
const fileKey = (file: FileRef) => `${file.workspaceId}:${file.outputId}`;

function fileRefs(workspaceId: string, items: WorkspaceUnreadItem[]) {
	return items.flatMap(({ outputId }) =>
		outputId ? [{ workspaceId, outputId }] : [],
	);
}

function withTitles(
	outputs: Awaited<ReturnType<typeof readableUnreadFiles>>,
	workspaceId: string,
	items: WorkspaceUnreadItem[],
) {
	return items.flatMap((item) => {
		const output = outputs.get(
			fileKey({ workspaceId, outputId: item.outputId ?? "" }),
		);
		return output ? [{ ...item, title: output.title }] : [];
	});
}

/** Whether the person may open this one file now. */
export async function canReadUnreadFile(context: BaseContext, file: FileRef) {
	return (await readableUnreadFiles(context, [file])).size > 0;
}

/**
 * The files the reader can open now, by workspace and file. Counts, titles and
 * follow controls all use this one check.
 */
async function readableUnreadFiles(
	context: BaseContext,
	files: readonly FileRef[],
) {
	const organizationId = requireOrgId(context);
	const asked = new Set(files.map(fileKey));
	const rows = await listWorkspaceOutputIndexCurrentAccess(queryDb(context), {
		organizationId,
		outputIds: [...new Set(files.map((file) => file.outputId))],
	});
	// Files made from the same sources share one check.
	const allowed = new Map<string, Promise<boolean>>();
	const checked = await Promise.all(
		rows.map(async (row) => {
			if (row.status !== "active" || !asked.has(fileKey(row))) return [];
			const accessEnvelope = parseDerivedAccessEnvelope(row.accessEnvelope);
			if (!accessEnvelope) return [];
			const sources = JSON.stringify(accessEnvelope);
			let access = allowed.get(sources);
			if (!access) {
				access = authorizeDerivedOutputSources(context, {
					organizationId,
					accessEnvelope,
				});
				allowed.set(sources, access);
			}
			return (await access) ? [[fileKey(row), row] as const] : [];
		}),
	);
	return new Map(checked.flat());
}
