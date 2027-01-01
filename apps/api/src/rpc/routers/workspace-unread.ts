import { implement, ORPCError } from "@orpc/server";
import {
	listMemberJoinNotices,
	markMemberJoinsRead,
} from "@tedix/db/queries/member-join-notices";
import { workspaceIdOfFeedScope } from "@tedix/api-contract/schemas/workspace-feed";
import {
	listUnreadChatCorrections,
	markChatCorrectionsRead,
} from "@tedix/db/queries/workspace-chat-corrections";
import {
	inboxUpdateKey,
	unreadItemAsks,
	type ReaderToday,
	type WorkspaceUnreadItem,
	type WorkspaceUnreadList,
} from "@tedix/api-contract/schemas/workspace-unread";
import {
	listUnreadOutputCommentNotices,
	markOutputCommentNoticesRead,
} from "@tedix/db/queries/output-comments";
import {
	listUnreadAccessAnswers,
	markAccessAnswersRead,
} from "@tedix/db/queries/access-requests";
import {
	listSharesReceived,
	listUnreadSharedWorkspaces,
	markSharesReceivedRead,
} from "@tedix/db/queries/shares-received";
import { env } from "cloudflare:workers";
import { workspaceUnreadContract } from "@tedix/api-contract/contracts/workspace-unread";
import {
	joinWorkspaceChats,
	listWorkspaceChatFollowSyncs,
	setWorkspaceChatFollow,
} from "@tedix/db/queries/workspace-chat-follow";
import {
	getWorkspaceReadMarker,
	listWorkspaceFeedPositions,
	listWorkspaceReadMarkers,
	saveWorkspaceInboxReads,
	saveWorkspaceReadMarker,
	saveWorkspaceReadMarkers,
	type WorkspaceReadMarker,
} from "@tedix/db/queries/workspace-unread";
import type { PersonChatsRuntime } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import { privateChatSources } from "../../services/workspace-chat-audience";
import { recordChatsTakenPartIn } from "../../services/workspace-chat-follow";
import { notifyWorkspaceChat } from "../../services/workspace-chat-push";
import {
	hasWorkspaceChats,
	listOlderWorkspaceChats,
	listRecentWorkspaceChats,
	listWorkspaceChatApprovals,
} from "../../services/workspace-recent-chats";
import {
	accessRequestTarget,
	listAccessRequests,
} from "../../services/access-requests";
import { sharedWorkspaceOpens } from "../../services/workspace-sharing";
import { shareLinkPath } from "../../services/share-senders";
import { authorNames } from "../../services/author-names";
import { advanceReadMarker } from "../../services/workspace-unread";
import { AUTHZ } from "../orpc-authorization";
import {
	markTaskCommentsRead,
	markTaskInboxUpdatesRead,
	markTaskNewsRead,
} from "@tedix/db/queries/resource-news";
import {
	listUnreadWorkMentions,
	markWorkMentionsRead,
} from "@tedix/db/queries/work-items/comments";
import type { BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { queryDb } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";
import {
	counts,
	reader,
	unreadByWorkspace,
	workspaceState,
} from "./workspace-unread-aggregation";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";
import { workspaceRuntime } from "../../services/workspace-runtime";
import {
	canReadTaskNews,
	resourceNewsSettings,
	taskNews,
	TASK_NEWS_LIMIT,
} from "./workspace-resource-news";

const os = implement(workspaceUnreadContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(AUTHZ.osRead);

const WORK_MENTION_LIMIT = 50;
const FILE_COMMENT_LIMIT = 50;
const SHARE_LIMIT = 50;
const MEMBER_JOIN_LIMIT = 50;
const CHAT_CORRECTION_LIMIT = 50;

/** One comment on a file as an Inbox row. */
function commentItem(
	comment: Awaited<ReturnType<typeof listUnreadOutputCommentNotices>>[number],
): WorkspaceUnreadItem {
	const { decision, resolution, outputId } = comment;
	return {
		id: comment.id,
		kind: decision
			? `file_suggestion_${decision}`
			: resolution
				? "file_thread_resolved"
				: comment.mentioned
					? "file_mention"
					: comment.suggestion
						? "file_suggestion"
						: "file_comment",
		byAgent: comment.actorType !== "user",
		actorId: comment.actorId,
		occurredAt: comment.occurredAt,
		outputId,
		...(resolution
			? { passage: `comment:${comment.threadId}` }
			: decision
				? {
						passage: `${outputId}:${comment.anchorRevision}:${comment.decisionIndex}`,
					}
				: {}),
		title: comment.title,
	};
}

/** Comments on files that name the reader or answer them, by workspace. */
async function unreadFileComments(context: BaseContext) {
	const { scope, readerIds } = reader(context);
	const rows = await listUnreadOutputCommentNotices(
		queryDb(context),
		scope,
		FILE_COMMENT_LIMIT + 1,
	);
	const commentsWithNotices = rows.flatMap(({ actorType, ...notice }) =>
		actorType === "imported_word" || actorType === "imported_excel"
			? []
			: [{ ...notice, actorType }],
	);
	const byWorkspace = Map.groupBy(
		commentsWithNotices.slice(0, FILE_COMMENT_LIMIT),
		(row) => workspaceIdOfFeedScope(row.workspaceId),
	);
	const outside: typeof commentsWithNotices = [];
	// The reader may have lost the workspace since they wrote there, or may
	// have only the file.
	const groups = await Promise.all(
		[...byWorkspace].map(async ([workspaceId, comments]) => {
			if (!workspaceId) return null;
			const workspace = await requireWorkspace(context, workspaceId).catch(
				(error: unknown) => {
					if (error instanceof ORPCError) return null;
					throw error;
				},
			);
			if (!workspace) outside.push(...comments);
			return workspace && { workspace, comments };
		}),
	);
	const shared = outside.length
		? await listSharesReceived(
				queryDb(context),
				{ ...scope, readerIds },
				{ limit: SHARE_LIMIT },
			)
		: [];
	const onSharedFiles = outside.flatMap((comment): WorkspaceUnreadItem[] => {
		const file = shared.find(
			({ resourceId }) => resourceId === comment.outputId,
		);
		if (!file) return [];
		const item = commentItem(comment);
		return [
			{
				...item,
				path: `${shareLinkPath(file.publicId, file.title)}?${new URLSearchParams({ passage: item.passage ?? `comment:${item.id}` })}`,
			},
		];
	});
	return {
		groups: groups.filter((group) => group !== null),
		onSharedFiles,
		partial: commentsWithNotices.length > FILE_COMMENT_LIMIT,
	};
}

/** Files, apps and workspaces shared with the reader and not opened yet. */
async function unreadShares(context: BaseContext) {
	const { scope, readerIds } = reader(context);
	const db = queryDb(context);
	const person = { ...scope, readerIds };
	const [links, workspaces, answers] = await Promise.all([
		listSharesReceived(db, person, {
			limit: SHARE_LIMIT + 1,
			unreadOnly: true,
		}),
		listUnreadSharedWorkspaces(db, person, SHARE_LIMIT),
		listUnreadAccessAnswers(db, person, SHARE_LIMIT),
	]);
	// A workspace taken back before the person looked leaves no name behind.
	const open = await Promise.all(
		workspaces.map((shared) => sharedWorkspaceOpens(db, shared)),
	);
	const items: WorkspaceUnreadItem[] = [
		...answers.map((answer) => {
			const { title, path } = accessRequestTarget(answer);
			const given = answer.status === "given";
			return {
				id: answer.id,
				kind: given ? ("access_given" as const) : ("access_declined" as const),
				byAgent: false,
				actorId: "",
				occurredAt: answer.answeredAt ?? answer.askedAt,
				// Declined may mean no access at all, so it names nothing.
				...(given ? { title, path } : {}),
			};
		}),
		...links.slice(0, SHARE_LIMIT).map((share) => ({
			id: share.id,
			kind: "shared" as const,
			byAgent: share.sharedByKind !== "user",
			actorId: share.sharedById,
			occurredAt: share.sharedAt,
			title: share.title,
			...(share.note && { note: share.note }),
			path: shareLinkPath(share.publicId, share.title),
		})),
		...workspaces.flatMap(({ workspaceId, title, sharedAt }, index) =>
			open[index]
				? [
						{
							id: workspaceId,
							kind: "shared" as const,
							byAgent: false,
							actorId: "",
							occurredAt: sharedAt,
							title: title && osWorkspaceDisplayName(title),
							path: `/shared/workspace/${workspaceId}`,
						},
					]
				: [],
		),
	];
	return {
		items: items.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
		partial: links.length > SHARE_LIMIT || workspaces.length === SHARE_LIMIT,
	};
}

async function readUnreadNotices(context: BaseContext, today?: ReaderToday) {
	const { scope, readerIds } = reader(context);
	const [
		{ entries, partial },
		mentions,
		news,
		comments,
		shares,
		accessRequests,
		joins,
		corrections,
	] = await Promise.all([
		unreadByWorkspace(context),
		canReadTaskNews(context)
			? listUnreadWorkMentions(queryDb(context), scope, WORK_MENTION_LIMIT + 1)
			: [],
		taskNews(context, today),
		unreadFileComments(context),
		unreadShares(context),
		listAccessRequests(context, {
			organizationId: scope.organizationId,
			readerIds,
		}),
		listMemberJoinNotices(
			queryDb(context),
			{ ...scope, readerIds },
			MEMBER_JOIN_LIMIT + 1,
		),
		listUnreadChatCorrections(
			queryDb(context),
			scope,
			CHAT_CORRECTION_LIMIT + 1,
		),
	]);
	const chatCorrections = corrections
		.slice(0, CHAT_CORRECTION_LIMIT)
		.map(({ id, occurredAt }) => ({
			id,
			kind: "chat_correction" as const,
			byAgent: false,
			actorId: "",
			occurredAt: occurredAt ?? "",
			path: `/chat?correction=${id}`,
		}));
	const memberJoins = joins.slice(0, MEMBER_JOIN_LIMIT).map((join) => ({
		id: join.id,
		kind: "member_joined" as const,
		byAgent: false,
		actorId: "",
		title: join.memberName,
		occurredAt: join.joinedAt,
		path: "/team?tab=members",
	}));
	const workMentions = mentions.slice(0, WORK_MENTION_LIMIT);
	const taskUpdates = news.slice(0, TASK_NEWS_LIMIT);
	const total = entries.reduce(
		(sum, { unread }) =>
			sum +
			unread.files.length +
			unread.chat.filter((item) => item.kind !== "needs_decision").length,
		workMentions.length +
			taskUpdates.length +
			shares.items.length +
			comments.onSharedFiles.length +
			accessRequests.length +
			memberJoins.length +
			chatCorrections.length +
			comments.groups.reduce((sum, group) => sum + group.comments.length, 0),
	);
	return {
		entries,
		total,
		workMentions,
		taskUpdates,
		fileComments: comments.groups,
		shares: [...comments.onSharedFiles, ...shares.items],
		accessRequests,
		memberJoins,
		chatCorrections,
		partial:
			partial ||
			comments.partial ||
			shares.partial ||
			joins.length > MEMBER_JOIN_LIMIT ||
			corrections.length > CHAT_CORRECTION_LIMIT ||
			mentions.length > WORK_MENTION_LIMIT ||
			news.length > TASK_NEWS_LIMIT,
	};
}

export const workspaceUnreadRouter = os.router({
	summary: os.summary.handler(async ({ context, input }) => {
		const { entries, partial, total } = await readUnreadNotices(
			context,
			input.today,
		);
		const workspaces = entries.map((entry) =>
			counts(entry.workspace.id, entry.unread),
		);
		return {
			total,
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
	list: os.list.handler(async ({ context, input }) => {
		const {
			entries,
			partial,
			total,
			workMentions,
			taskUpdates,
			fileComments,
			shares,
			accessRequests,
			memberJoins,
			chatCorrections,
		} = await readUnreadNotices(context, input.today);
		const groups: WorkspaceUnreadList["groups"] = [];
		for (const entry of entries) {
			const items = [...entry.unread.chat, ...entry.unread.files].sort(
				(a, b) => Number(b.id) - Number(a.id),
			);
			const newest = items[0];
			if (!newest) continue;
			groups.push({
				workspaceId: entry.workspace.id,
				workspaceName: osWorkspaceDisplayName(entry.workspace.name),
				latestAt: newest.occurredAt,
				items,
			});
		}
		for (const { workspace, comments } of fileComments) {
			const items = comments.map(commentItem);
			const group = groups.find((row) => row.workspaceId === workspace.id);
			const latestAt = items[0]!.occurredAt;
			if (group) {
				group.items.unshift(...items);
				if (latestAt > group.latestAt) group.latestAt = latestAt;
			} else
				groups.push({
					workspaceId: workspace.id,
					workspaceName: osWorkspaceDisplayName(workspace.name),
					latestAt,
					items,
				});
		}
		groups.sort((a, b) => b.latestAt.localeCompare(a.latestAt));
		const mentions = workMentions.map((mention) => ({
			...mention,
			actorId: mention.actorId ?? "",
			kind: "work_mention" as const,
			byAgent: false,
		}));
		const names = await authorNames(
			context,
			reader(context).scope.organizationId,
			[
				...groups.flatMap((group) => group.items),
				...mentions,
				...taskUpdates,
				...shares,
			].map((item) => ({
				authorType: item.byAgent ? ("tedi" as const) : ("user" as const),
				authorId: item.actorId,
			})),
		);
		const named = <T extends { actorId: string }>(item: T) => ({
			...item,
			actorName: names.get(item.actorId) ?? undefined,
		});
		return {
			total,
			groups: groups.map((group) => ({
				...group,
				items: group.items.map(named),
			})),
			...(mentions.length && { workMentions: mentions.map(named) }),
			...(taskUpdates.length && { taskNews: taskUpdates.map(named) }),
			...(shares.length && { shares: shares.map(named) }),
			...(accessRequests.length && { accessRequests }),
			...(memberJoins.length && { memberJoins }),
			...(chatCorrections.length && { chatCorrections }),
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
		if (input.target.type === "all") {
			const { groups } = await unreadFileComments(context);
			await markOutputCommentNoticesRead(db, scope, {
				commentIds: groups
					.filter(({ workspace }) => workspace.id === input.workspaceId)
					.flatMap(({ comments }) => comments.map(({ id }) => id)),
			});
		}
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
		const runtime = workspaceRuntime(env);
		if (!userId || !runtime) return { chats: [] };
		if (input.before)
			return listOlderWorkspaceChats(
				queryDb(context),
				runtime,
				{ organizationId: scope.organizationId, userId },
				{
					before: input.before,
					limit: input.limit ?? 50,
					exceptWorkspaceId: input.exceptWorkspaceId,
				},
			);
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
	chatGroups: os.chatGroups.handler(async ({ context }) => {
		const { scope } = reader(context);
		const userId = context.user?.sub;
		const runtime = workspaceRuntime(env);
		if (!userId || !runtime) return { groups: [] };
		return runtime.personChatGroups({
			organizationId: scope.organizationId,
			userId,
		});
	}),
	changeChatGroups: os.changeChatGroups.handler(async ({ context, input }) => {
		const { scope } = reader(context);
		const userId = context.user?.sub;
		const runtime = workspaceRuntime(env);
		if (!userId || !runtime)
			return { groups: [], refused: "Chat folders are not available here." };
		return runtime.changePersonChatGroups(
			{ organizationId: scope.organizationId, userId },
			input,
		);
	}),
	chatReferenceAudience: os.chatReferenceAudience.handler(
		async ({ context, input }) => {
			const { scope } = reader(context);
			const userId = context.user?.sub;
			await requireWorkspace(context, input.workspaceId);
			return {
				privateWorkspaceIds: userId
					? await privateChatSources(
							queryDb(context),
							{ organizationId: scope.organizationId, userId },
							input.workspaceId,
							input.sourceWorkspaceIds,
						)
					: input.sourceWorkspaceIds,
			};
		},
	),
	hasChats: os.hasChats.handler(async ({ context }) => {
		const { scope } = reader(context);
		const userId = context.user?.sub;
		const runtime = workspaceRuntime(env);
		if (!userId || !runtime) return { hasChats: false };
		return {
			hasChats: await hasWorkspaceChats(
				queryDb(context),
				runtime,
				{ organizationId: scope.organizationId, userId },
				(work) => context.waitUntil?.(work),
			),
		};
	}),
	chatApprovals: os.chatApprovals.handler(async ({ context }) => {
		const { scope } = reader(context);
		const userId = context.user?.sub;
		const runtime = workspaceRuntime(env);
		if (!userId || !runtime) return { chats: [], partial: false };
		return listWorkspaceChatApprovals(queryDb(context), runtime, {
			organizationId: scope.organizationId,
			userId,
		});
	}),
	markWorkMentionRead: os.markWorkMentionRead.handler(
		async ({ context, input }) => {
			const { scope } = reader(context);
			await Promise.all([
				canReadTaskNews(context) &&
					markWorkMentionsRead(queryDb(context), scope, input.commentId),
				markOutputCommentNoticesRead(queryDb(context), scope, {
					threadOf: input.commentId,
				}),
			]);
			return { ok: true as const };
		},
	),
	resourceNews: os.resourceNews.handler(({ context, input }) =>
		resourceNewsSettings(context, input),
	),
	setResourceNews: os.setResourceNews.handler(({ context, input }) =>
		resourceNewsSettings(context, input.target, input.choice),
	),
	markTaskNewsRead: os.markTaskNewsRead.handler(async ({ context, input }) => {
		const { scope } = reader(context);
		if (canReadTaskNews(context)) {
			const db = queryDb(context);
			if ("commentIds" in input)
				await Promise.all([
					markTaskCommentsRead(db, scope, input),
					markWorkMentionsRead(db, scope, input),
				]);
			else await markTaskNewsRead(db, scope, input);
		}
		return { ok: true as const };
	}),
	markInboxUpdatesRead: os.markInboxUpdatesRead.handler(
		async ({ context, input }) => {
			const { scope, readerIds } = reader(context);
			const db = queryDb(context);
			const person = { ...scope, readerIds };
			// Recheck ownership, visibility and notice kind using the same projection
			// as Inbox. Only keys from the click can match, even if the list has grown.
			const selected = new Set(input.updates.map(inboxUpdateKey));
			const seen = (item: WorkspaceUnreadItem, workspaceId?: string) =>
				!unreadItemAsks(item) &&
				selected.has(inboxUpdateKey({ ...item, workspaceId }));
			const {
				entries,
				taskUpdates,
				fileComments,
				shares,
				memberJoins,
				chatCorrections,
			} = await readUnreadNotices(context);
			const feedReads = new Map<string, Record<string, number>>();
			for (const { workspace, unread } of entries) {
				const positions = Object.fromEntries(
					[...unread.chat, ...unread.files]
						.filter((item) => seen(item, workspace.id))
						.map((item) => [
							item.outputId && !item.readerNotice
								? `file:${item.outputId}`
								: item.id,
							Number(item.id),
						]),
				);
				if (Object.keys(positions).length)
					feedReads.set(workspace.id, positions);
			}
			const seenShares = shares.filter((item) => seen(item));
			const isWorkspaceShare = (item: WorkspaceUnreadItem) =>
				item.path?.startsWith("/shared/workspace/");
			const shared = seenShares.filter(({ kind }) => kind === "shared");
			const commentIds = [
				...fileComments.flatMap(({ workspace, comments }) =>
					comments
						.map(commentItem)
						.filter((item) => seen(item, workspace.id))
						.map(({ id }) => id),
				),
				...seenShares
					.filter(({ kind }) => kind.startsWith("file_"))
					.map(({ id }) => id),
			];
			const taskEvents = taskUpdates.flatMap((item) => {
				const { id, kind } = item;
				return (kind === "task_comment" ||
					kind === "task_completed" ||
					kind === "task_cancelled" ||
					kind === "task_dates_moved") &&
					seen(item)
					? [{ id, kind }]
					: [];
			});
			await Promise.all([
				saveWorkspaceInboxReads(db, scope, feedReads),
				markTaskInboxUpdatesRead(db, scope, taskEvents),
				markOutputCommentNoticesRead(db, scope, { commentIds }),
				markSharesReceivedRead(db, person, {
					links: shared.filter((item) => !isWorkspaceShare(item)),
					workspaces: shared.filter(isWorkspaceShare),
				}),
				markAccessAnswersRead(
					db,
					person,
					seenShares.filter(
						({ kind }) => kind === "access_given" || kind === "access_declined",
					),
				),
				markMemberJoinsRead(
					db,
					person,
					memberJoins.filter((item) => seen(item)).map(({ id }) => id),
				),
				markChatCorrectionsRead(
					db,
					scope,
					chatCorrections.filter((item) => seen(item)).map(({ id }) => id),
				),
			]);
			return { ok: true as const };
		},
	),
	markAllRead: os.markAllRead.handler(async ({ context, input }) => {
		const { scope, readerIds } = reader(context);
		const db = queryDb(context);
		const shares = () =>
			Promise.all([
				markSharesReceivedRead(db, { ...scope, readerIds }),
				markAccessAnswersRead(db, { ...scope, readerIds }),
			]);
		const tasks = () =>
			canReadTaskNews(context)
				? Promise.all([
						markWorkMentionsRead(db, scope),
						markTaskNewsRead(db, scope),
					])
				: undefined;
		const team = () => markMemberJoinsRead(db, { ...scope, readerIds });
		if (input.only === "team") {
			await team();
			return { ok: true as const };
		}
		if (input.only === "tasks") {
			await tasks();
			return { ok: true as const };
		}
		if (input.only === "shares") {
			await shares();
			return { ok: true as const };
		}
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
		await Promise.all([
			saveWorkspaceReadMarkers(db, scope, movedMarkers),
			tasks(),
			shares(),
			team(),
			markOutputCommentNoticesRead(db, scope),
			markChatCorrectionsRead(db, scope),
		]);
		return { ok: true as const };
	}),
});
