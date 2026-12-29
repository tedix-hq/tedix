import { ORPCError } from "@orpc/server";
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
import { requireWorkspace } from "./workspace-guards";
import { workspaceRuntime } from "../../services/workspace-runtime";

const log = createLogger<{ workspaceId: string }>({
	component: "workspace-unread",
});
const UNREAD_BATCH_SIZE = 10;
/** Most nonempty groups returned by either cross-workspace read. */
const UNREAD_GROUP_LIMIT = 20;
/** Most file candidates checked in one cross-workspace read. */
const UNREAD_FILE_LIMIT = 30;

/**
 * A chat that was deleted, or moved away, leaves its activity in the feed,
 * where nobody can open it to mark it read. Count only the chats the workspace
 * still has. If the workspace cannot say, everything keeps counting.
 */
async function withoutGoneChats(
	organizationId: string,
	workspaceId: string,
	unread: WorkspaceUnread,
): Promise<WorkspaceUnread> {
	const ids = [
		...new Set(unread.chat.flatMap((item) => item.conversationId ?? [])),
	];
	const runtime = workspaceRuntime(env);
	if (ids.length === 0 || !runtime) return unread;
	let existing: Set<string>;
	try {
		existing = new Set(
			await runtime.existingConversations({ organizationId, workspaceId }, ids),
		);
	} catch (error) {
		log.warn("Unread chats could not be checked against the workspace", {
			event: "workspace.unread_chat_check_failed",
			workspaceId,
			error,
		});
		return unread;
	}
	return {
		...unread,
		chat: unread.chat.filter(
			(item) => !item.conversationId || existing.has(item.conversationId),
		),
	};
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
		const unreadInBatch = await Promise.all(
			batch.map(async ([workspaceId, marker], index) => {
				const all = unreadFromFeed(
					results[index] ?? [],
					marker,
					follows.get(workspaceId) ?? new Map(),
				);
				const unread = await withoutGoneChats(
					scope.organizationId,
					workspaceId,
					all,
				);
				return {
					chat: muted.has(workspaceId)
						? unread.chat.filter((item) => item.kind === "needs_decision")
						: unread.chat,
					files: await filesWithNewsOn(
						context,
						workspaceId,
						unread.files,
						marker.defaultsAfter,
						muted.has(workspaceId),
					),
				};
			}),
		);
		const reachedRowLimit = batch.map(
			(_, index) => results[index]?.length === WORKSPACE_UNREAD_ROW_LIMIT,
		);
		// Access is checked now, not when the marker was written: a workspace
		// made private or archived since then drops out.
		const workspaces = await Promise.all(
			batch.map(([workspaceId], index) => {
				const found = unreadInBatch[index];
				return reachedRowLimit[index] ||
					(found && found.chat.length + found.files.length > 0)
					? visibleWorkspace(context, workspaceId)
					: null;
			}),
		);
		for (const [index, [workspaceId]] of batch.entries()) {
			const found = unreadInBatch[index] ?? { chat: [], files: [] };
			const workspace = workspaces[index];
			if (workspace?.status !== "active") continue;
			partial ||= reachedRowLimit[index] ?? false;
			if (found.files.length) {
				const candidates = found.files.slice(0, fileBudget);
				partial ||= candidates.length < found.files.length;
				fileBudget -= candidates.length;
				found.files = await readableFiles(context, workspaceId, candidates);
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
	const visible = await withoutGoneChats(
		scope.organizationId,
		workspaceId,
		unread,
	);
	const files = await filesWithNewsOn(
		context,
		workspaceId,
		visible.files,
		marker.defaultsAfter,
		false,
	);
	return state(
		workspaceId,
		{
			...visible,
			files: files.length
				? await readableFiles(context, workspaceId, files)
				: [],
		},
		follows,
	);
}

async function filesWithNewsOn(
	context: BaseContext,
	workspaceId: string,
	items: WorkspaceUnreadItem[],
	defaultsAfter: number | null | undefined,
	workspaceMuted: boolean,
) {
	const choices = await listFileNewsChoices(
		queryDb(context),
		reader(context).scope,
		items.flatMap((item) => item.outputId ?? []),
	);
	const visible = [];
	for (const item of items) {
		const choice = choices.get(item.outputId ?? "");
		if (!choice || choice.choice === "default") {
			if (
				!workspaceMuted &&
				defaultsAfter !== null &&
				Number(item.id) > (defaultsAfter ?? 0)
			)
				visible.push(item);
		} else if (
			choice.choice === "follow" &&
			(choice.workspaceId !== workspaceId || Number(item.id) > choice.after)
		) {
			visible.push(item);
		}
	}
	return visible;
}

/** Both the count and the list may only use files the reader can open now. */
async function readableFiles(
	context: BaseContext,
	workspaceId: string,
	items: WorkspaceUnreadItem[],
) {
	const outputs = await readableUnreadFiles(
		context,
		workspaceId,
		items.flatMap((item) => item.outputId ?? []),
	);
	return items.flatMap((item) => {
		const output = outputs.get(item.outputId ?? "");
		return output ? [{ ...item, title: output.title }] : [];
	});
}

/** Use the same source access check for unread titles and follow controls. */
export async function readableUnreadFiles(
	context: BaseContext,
	workspaceId: string,
	outputIds: string[],
) {
	const organizationId = requireOrgId(context);
	const rows = await listWorkspaceOutputIndexCurrentAccess(queryDb(context), {
		organizationId,
		outputIds,
	});
	const readable = new Map<string, (typeof rows)[number]>();
	for (const current of rows) {
		if (current.workspaceId !== workspaceId || current.status !== "active")
			continue;
		const accessEnvelope = parseDerivedAccessEnvelope(current.accessEnvelope);
		if (
			accessEnvelope &&
			(await authorizeDerivedOutputSources(context, {
				organizationId,
				accessEnvelope,
			}))
		)
			readable.set(current.outputId, current);
	}
	return readable;
}
