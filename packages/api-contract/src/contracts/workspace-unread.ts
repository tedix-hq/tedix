import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	ChatGroupsChangeSchema,
	ChatGroupsSchema,
} from "../schemas/chat-groups";
import {
	MarkInboxUpdatesReadInputSchema,
	ReaderTodaySchema,
	ResourceNewsChoiceSchema,
	ResourceNewsSettingsSchema,
	ResourceNewsTargetSchema,
	WorkspaceChatApprovalsSchema,
	WorkspaceChatNotificationsInputSchema,
	WorkspaceMarkReadInputSchema,
	WorkspaceRecentChatsSchema,
	WorkspaceUnreadListSchema,
	WorkspaceUnreadStateSchema,
	WorkspaceUnreadSummarySchema,
} from "../schemas/workspace-unread";

export const workspaceUnreadContract = oc

	.errors(baseErrors)
	.router({
		/** Counts per workspace and the total, for badges and the app icon. */
		summary: oc
			.route({
				description:
					"Return unread counts by workspace and a total for badges.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_workspace_unread_summary",
					renameFrom: "summary_workspace_unread",
					scope: "mcp:apps.read",
				},
			})
			/** With `today`, tasks due by the reader's day count too. */
			.input(z.object({ today: ReaderTodaySchema.optional() }))
			.output(WorkspaceUnreadSummarySchema),
		/** One workspace: unread chat count and the files with unread changes. */
		workspace: oc
			.route({
				description:
					"Return the unread chat count and files with unread changes in one workspace.",
				mcp: {
					tool: "get_workspace_unread_state",
					renameFrom: "workspace_workspace_unread",
					scope: "mcp:apps.read",
				},
			})
			.input(z.object({ workspaceId: z.string().uuid() }))
			.output(WorkspaceUnreadStateSchema),
		/** Everything unread, newest first, grouped by workspace. */
		list: oc
			.route({
				description: "List unread items grouped by workspace, newest first.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.read" },
			})
			.input(z.strictObject({ today: ReaderTodaySchema.optional() }))
			.output(WorkspaceUnreadListSchema),
		markRead: oc
			.route({
				description:
					"Mark selected workspace items as read and return the updated unread state.",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(WorkspaceMarkReadInputSchema)
			.output(WorkspaceUnreadStateSchema),
		/**
		 * The caller just posted in a workspace chat: notify people who are
		 * mentioned or took part in that conversation and do not have the
		 * workspace open. The server checks the post itself; `pending` means it
		 * has not arrived in the activity feed yet and the call can be repeated.
		 */
		notifyChat: oc
			.route({
				description:
					"Notify people mentioned in a workspace chat or who took part and have it closed. A pending result means the post has not reached the activity feed yet.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				z.object({
					workspaceId: z.string().uuid(),
					conversationId: z.string().min(1).max(200),
					mentionedUserIds: z.array(z.string().min(1).max(200)).max(10),
				}),
			)
			.output(
				z.object({
					status: z.enum(["sent", "pending", "none"]),
					notified: z.number().int().nonnegative(),
				}),
			),
		/**
		 * Turn notifications for one conversation on or off for the caller. The
		 * choice stays until they change it; requests for a decision notify
		 * either way.
		 */
		setChatNotifications: oc
			.route({
				description:
					"Change notifications for one workspace conversation. Requests for a decision still notify.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(WorkspaceChatNotificationsInputSchema)
			.output(WorkspaceUnreadStateSchema),
		/**
		 * The caller's recent workspace chats, newest first, from every
		 * workspace they can still open. Home lists them next to its own.
		 */
		recentChats: oc
			.route({
				description:
					"List the signed-in person’s recent chats across the workspaces they can still open.",
				mcp: {
					tool: "list_recent_workspace_chats",
					renameFrom: "recent_chats",
					scope: "mcp:apps.read",
				},
			})
			.input(
				z.strictObject({
					limit: z.number().int().min(1).max(100).optional(),
					/** The oldest chat already held; older ones are read from the workspaces. */
					before: z
						.strictObject({
							at: z.string().max(40),
							id: z.string().max(48),
						})
						.optional(),
					/** A workspace the caller already lists itself. */
					exceptWorkspaceId: z.string().max(64).optional(),
				}),
			)
			.output(WorkspaceRecentChatsSchema),
		/** The caller's own named groups in their chat list; agents use env.chat. */
		chatGroups: oc
			.route({ mcp: { hidden: true } })
			.input(z.strictObject({}))
			.output(ChatGroupsSchema),
		changeChatGroups: oc
			.route({ mcp: { hidden: true } })
			.input(ChatGroupsChangeSchema)
			.output(ChatGroupsSchema),
		/**
		 * Which of the linked chats' workspaces only the caller can open while
		 * the destination can be opened by others. The composer warns first.
		 */
		chatReferenceAudience: oc
			.route({ mcp: { hidden: true } })
			.input(
				z.strictObject({
					workspaceId: z.string().max(64),
					sourceWorkspaceIds: z.array(z.string().max(64)).min(1).max(20),
				}),
			)
			.output(z.object({ privateWorkspaceIds: z.array(z.string()) })),
		/** Whether the caller has any chat they can still open, archived or not. */
		hasChats: oc
			.route({ mcp: { hidden: true } })
			.input(z.strictObject({}))
			.output(z.object({ hasChats: z.boolean() })),
		chatApprovals: oc
			.route({ mcp: { hidden: true } })
			.input(z.strictObject({}))
			.output(WorkspaceChatApprovalsSchema),
		markWorkMentionRead: oc
			.route({ mcp: { hidden: true } })
			.input(z.strictObject({ commentId: z.string().min(1).max(200) }))
			.output(z.object({ ok: z.literal(true) })),
		resourceNews: oc
			.route({ mcp: { hidden: true } })
			.input(ResourceNewsTargetSchema)
			.output(ResourceNewsSettingsSchema),
		setResourceNews: oc
			.route({ mcp: { hidden: true } })
			.input(
				z.strictObject({
					target: ResourceNewsTargetSchema,
					choice: ResourceNewsChoiceSchema,
				}),
			)
			.output(ResourceNewsSettingsSchema),
		markTaskNewsRead: oc
			.route({ mcp: { hidden: true } })
			.input(
				z.union([
					z.strictObject({
						workItemId: z.string().uuid(),
						eventId: z.string().min(1).max(200),
					}),
					z.strictObject({
						workItemId: z.string().uuid(),
						commentIds: z.array(z.string().min(1).max(200)).min(1).max(100),
					}),
				]),
			)
			.output(z.object({ ok: z.literal(true) })),
		markInboxUpdatesRead: oc
			.route({
				description:
					"Mark the signed-in person's selected routine Inbox updates as read.",
				mcp: { hidden: true, scope: "mcp:apps.write" },
			})
			.input(MarkInboxUpdatesReadInputSchema)
			.output(z.object({ ok: z.literal(true) })),
		markAllRead: oc
			.route({
				description:
					"Mark all workspace items as read for the signed-in person.",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			/**
			 * `tasks` clears only task mentions and task news, `shares` only
			 * what was shared with the person.
			 */
			.input(z.object({ only: z.enum(["tasks", "shares", "team"]).optional() }))
			.output(z.object({ ok: z.literal(true) })),
	});
