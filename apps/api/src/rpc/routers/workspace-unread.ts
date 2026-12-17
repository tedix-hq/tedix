import { implement, ORPCError } from "@orpc/server";
import { env } from "cloudflare:workers";
import { workspaceUnreadContract } from "@tedix/api-contract/contracts/workspace-unread";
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
import { getWorkspaceOutputIndexCurrent } from "@tedix/db/queries/workspace-feed/read";
import {
	joinWorkspaceChats,
	listWorkspaceChatFollowSyncs,
	setWorkspaceChatFollow,
} from "@tedix/db/queries/workspace-chat-follow";
import {
	getWorkspaceReadMarker,
	listWorkspaceFeedPositions,
	listWorkspaceReadMarkers,
	listWorkspaceUnreadFeed,
	listWorkspaceUnreadFeeds,
	saveWorkspaceReadMarker,
	saveWorkspaceReadMarkers,
	WORKSPACE_READ_MARKER_LIMIT,
	WORKSPACE_UNREAD_ROW_LIMIT,
	type WorkspaceReadMarker,
} from "@tedix/db/queries/workspace-unread";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import {
	authorizeDerivedOutputSources,
	parseDerivedAccessEnvelope,
} from "../../services/os-derived-resource-access";
import {
	chatFollowsByWorkspace,
	recordChatsTakenPartIn,
} from "../../services/workspace-chat-follow";
import { notifyWorkspaceChat } from "../../services/workspace-chat-push";
import {
	listRecentWorkspaceChats,
	type PersonChatsRuntime,
} from "../../services/workspace-recent-chats";
import {
	advanceReadMarker,
	chatNotificationsOn,
	unreadFromFeed,
	unreadWhileMuted,
	type WorkspaceChatFollows,
	type WorkspaceUnread,
} from "../../services/workspace-unread";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";
import { queryDb } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";

const os = implement(workspaceUnreadContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(AUTHZ.osRead);

const UNREAD_BATCH_SIZE = 10;
/** Most nonempty groups returned by either cross-workspace read. */
const UNREAD_GROUP_LIMIT = 20;
/** Most file titles one Unread list checks access for. */
const LIST_FILE_LIMIT = 30;

/** Unread state belongs to a person signed in to Tedix OS, never to an agent or key. */
function reader(context: BaseContext) {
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

function counts(workspaceId: string, unread: WorkspaceUnread) {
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

async function visibleWorkspace(
	context: BaseContext,
	workspaceId: string,
): Promise<OsWorkspaceRow | null> {
	try {
		return await requireWorkspace(context, workspaceId);
	} catch (error) {
		if (
			error instanceof ORPCError &&
			(error.code === ErrorCodes.NOT_FOUND ||
				error.code === ErrorCodes.FORBIDDEN)
		) {
			return null;
		}
		throw error;
	}
}

async function unreadByWorkspace(
	context: BaseContext,
	view: "summary" | "list",
) {
	const { scope, readerIds } = reader(context);
	const db = queryDb(context);
	const markers = await listWorkspaceReadMarkers(db, scope);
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
	const [saved] = await listPushConfigs(db, scope, "preferences");
	const preferences = WebPushPreferencesSchema.safeParse(saved?.value);
	// Read markers do not move while a workspace is muted, so what arrived in
	// the meantime is counted again as soon as the mute ends.
	const muted = new Set(
		preferences.success
			? activeWorkspaceMutes(preferences.data, Date.now()).mutedWorkspaceIds
			: [],
	);
	let fileBudget = LIST_FILE_LIMIT;
	for (let offset = 0; offset < moved.length; offset += UNREAD_BATCH_SIZE) {
		const batch = moved.slice(offset, offset + UNREAD_BATCH_SIZE);
		const [results, follows] = await Promise.all([
			listWorkspaceUnreadFeeds(
				db,
				batch.map(([workspaceId, marker]) => ({
					organizationId: scope.organizationId,
					workspaceId,
					afterSeq: marker.floor,
					readerIds,
				})),
			),
			chatFollowsByWorkspace(
				db,
				{ scope, readerIds },
				batch.map(([id]) => id),
			),
		]);
		for (const [index, [workspaceId, marker]] of batch.entries()) {
			const rows = results[index] ?? [];
			const all = unreadFromFeed(
				rows,
				marker,
				follows.get(workspaceId) ?? new Map(),
			);
			const found = muted.has(workspaceId) ? unreadWhileMuted(all) : all;
			const rowLimitReached = rows.length === WORKSPACE_UNREAD_ROW_LIMIT;
			if (!rowLimitReached && found.chat.length + found.files.length === 0)
				continue;
			// Access is checked now, not when the marker was written: a workspace
			// made private or archived since then drops out.
			const workspace = await visibleWorkspace(context, workspaceId);
			if (workspace?.status !== "active") continue;
			partial ||= rowLimitReached;
			if (view === "list") {
				const files: WorkspaceUnreadItem[] = [];
				for (const item of found.files) {
					if (fileBudget === 0) {
						partial = true;
						break;
					}
					fileBudget--;
					const file = await readableFile(context, workspaceId, item);
					if (file) files.push(file);
				}
				found.files = files;
			}
			if (found.chat.length + found.files.length === 0) continue;
			entries.push({ workspace, unread: found });
			if (entries.length === UNREAD_GROUP_LIMIT)
				return {
					entries,
					partial: partial || offset + index + 1 < moved.length,
				};
		}
	}
	return { entries, partial };
}

/** One workspace's unread counts and the chats the person is notified about. */
async function workspaceState(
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
	return state(
		workspaceId,
		unreadFromFeed(
			await listWorkspaceUnreadFeed(db, {
				organizationId: scope.organizationId,
				workspaceId,
				afterSeq: marker.floor,
				readerIds,
			}),
			marker,
			follows,
		),
		follows,
	);
}

/** A file's title is shown only to someone who may open the file. */
async function readableFile(
	context: BaseContext,
	workspaceId: string,
	item: WorkspaceUnreadItem,
): Promise<WorkspaceUnreadItem | null> {
	if (!item.outputId) return null;
	const organizationId = requireOrgId(context);
	const current = await getWorkspaceOutputIndexCurrent(queryDb(context), {
		organizationId,
		outputId: item.outputId,
	});
	if (
		!current ||
		current.workspaceId !== workspaceId ||
		current.status !== "active"
	)
		return null;
	const envelope = parseDerivedAccessEnvelope(current.accessEnvelope);
	if (
		!envelope ||
		!(await authorizeDerivedOutputSources(context, {
			organizationId,
			accessEnvelope: envelope,
		}))
	)
		return null;
	return { ...item, title: current.title };
}

export const workspaceUnreadRouter = os.router({
	summary: os.summary.handler(async ({ context }) => {
		const { entries, partial } = await unreadByWorkspace(context, "summary");
		const workspaces = entries.map((entry) =>
			counts(entry.workspace.id, entry.unread),
		);
		return {
			total: workspaces.reduce((sum, entry) => sum + entry.total, 0),
			workspaces,
			...(partial && { partial: true as const }),
		};
	}),
	workspace: os.workspace.handler(async ({ context, input }) => {
		const { scope } = reader(context);
		await requireWorkspace(context, input.workspaceId);
		const marker = await getWorkspaceReadMarker(
			queryDb(context),
			scope,
			input.workspaceId,
		);
		return workspaceState(context, input.workspaceId, marker);
	}),
	list: os.list.handler(async ({ context }) => {
		const { entries, partial } = await unreadByWorkspace(context, "list");
		const groups = [];
		for (const entry of entries) {
			const items = [...entry.unread.chat, ...entry.unread.files].sort(
				(a, b) => Number(b.id) - Number(a.id),
			);
			const newest = items[0];
			if (!newest) continue;
			groups.push({
				workspaceId: entry.workspace.id,
				workspaceName: entry.workspace.name,
				latestAt: newest.occurredAt,
				items,
			});
		}
		groups.sort((a, b) => b.latestAt.localeCompare(a.latestAt));
		return {
			total: groups.reduce((sum, group) => sum + group.items.length, 0),
			groups,
			...(partial && { partial: true as const }),
		};
	}),
	markRead: os.markRead.handler(async ({ context, input }) => {
		const { scope, readerIds } = reader(context);
		await requireWorkspace(context, input.workspaceId);
		const db = queryDb(context);
		const [current, positions] = await Promise.all([
			getWorkspaceReadMarker(db, scope, input.workspaceId),
			listWorkspaceFeedPositions(db, scope.organizationId, [input.workspaceId]),
		]);
		const marker = advanceReadMarker(
			current,
			input.target,
			positions.get(input.workspaceId) ?? 0,
		);
		if (marker !== current)
			await saveWorkspaceReadMarker(db, scope, input.workspaceId, marker);
		// Opening the workspace picks up the chats the person posted in since
		// the last time, so those notify them from here on.
		if (input.target.type === "visit") {
			const synced = await listWorkspaceChatFollowSyncs(db, scope, [
				input.workspaceId,
			]);
			await recordChatsTakenPartIn(
				db,
				{ scope, readerIds },
				input.workspaceId,
				{
					position: positions.get(input.workspaceId) ?? 0,
					syncedSeq: synced.get(input.workspaceId) ?? null,
				},
			);
		}
		return workspaceState(context, input.workspaceId, marker);
	}),
	setChatNotifications: os.setChatNotifications.handler(
		async ({ context, input }) => {
			const { scope } = reader(context);
			await requireWorkspace(context, input.workspaceId);
			const db = queryDb(context);
			await setWorkspaceChatFollow(
				db,
				scope,
				input.workspaceId,
				input.conversationId,
				input.on ? "on" : "off",
			);
			return workspaceState(
				context,
				input.workspaceId,
				await getWorkspaceReadMarker(db, scope, input.workspaceId),
			);
		},
	),
	notifyChat: os.notifyChat.handler(async ({ context, input }) => {
		const { scope, readerIds } = reader(context);
		const workspace = await requireWorkspace(context, input.workspaceId);
		// Posting is taking part: replies in this chat notify the poster from
		// now on, unless they chose otherwise for it.
		await joinWorkspaceChats(queryDb(context), scope, workspace.id, [
			input.conversationId,
		]);
		return notifyWorkspaceChat(context, queryDb(context), {
			caller: scope,
			callerIds: readerIds,
			workspace,
			conversationId: input.conversationId,
			mentionedUserIds: input.mentionedUserIds,
		});
	}),
	recentChats: os.recentChats.handler(async ({ context, input }) => {
		const { scope } = reader(context);
		// Workspaces record a person's turns under their sign-in id.
		const userId = context.user?.sub;
		const runtime = (
			env as unknown as { WORKSPACE_RUNTIME?: PersonChatsRuntime }
		).WORKSPACE_RUNTIME;
		if (!userId || !runtime) return { chats: [] };
		return {
			chats: await listRecentWorkspaceChats(
				queryDb(context),
				runtime,
				{ organizationId: scope.organizationId, userId },
				input.limit ?? 50,
				(work) => context.waitUntil?.(work),
			),
		};
	}),
	markAllRead: os.markAllRead.handler(async ({ context }) => {
		const { scope } = reader(context);
		const db = queryDb(context);
		const markers = await listWorkspaceReadMarkers(db, scope);
		const positions = await listWorkspaceFeedPositions(
			db,
			scope.organizationId,
			[...markers.keys()],
		);
		const movedMarkers = new Map<string, WorkspaceReadMarker>();
		for (const [workspaceId, marker] of markers) {
			const position = positions.get(workspaceId) ?? 0;
			if (position <= marker.floor) continue;
			movedMarkers.set(
				workspaceId,
				advanceReadMarker(marker, { type: "all" }, position),
			);
		}
		await saveWorkspaceReadMarkers(db, scope, movedMarkers);
		return { ok: true as const };
	}),
});
