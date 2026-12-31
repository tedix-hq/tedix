import { createRouterClient } from "@orpc/server";
import {
	WorkspaceChatAttentionInputSchema,
	type WorkspaceChatAttentionInput,
} from "@tedix/api-contract/schemas/workspace-chat-attention";
import { routineInboxUpdates } from "@tedix/api-contract/schemas/workspace-unread";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { activeWorkspaceMutes } from "@tedix/api-contract/schemas/web-push";
import { coreDb } from "@tedix/db/core-store/scope";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { webPushKeys } from "../../services/web-push";
import { createContext } from "../context";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { webPushRouter } from "./web-push";
import { requireWorkspace } from "./workspace-guards";
import { workspaceUnreadRouter } from "./workspace-unread";

/**
 * Read state and notification controls for a private workspace chat, run as
 * the person who sent the turn through the same routes Tedix OS uses, so
 * their permissions, workspace access and audit apply.
 */
export async function workspaceChatAttention(
	env: CloudflareEnv,
	input: WorkspaceChatAttentionInput,
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const { organizationId, senderSubject, action, ...current } =
		WorkspaceChatAttentionInputSchema.parse(input);
	const db = coreDb(env);
	const [workspace, permissions, member] = await Promise.all([
		getOsWorkspace(db, { organizationId, workspaceId: current.workspaceId }),
		loadOsWorkspacePermissionRows(db, {
			organizationId,
			workspaceId: current.workspaceId,
			collaborators: false,
		}),
		getMemberByUserId(db, organizationId, senderSubject),
	]);
	if (
		workspace?.status !== "active" ||
		!workspaceOnlyOpenableBy({
			userId: senderSubject,
			workspace,
			edges: permissions.edges,
			links: permissions.links,
		}) ||
		member?.status !== "active" ||
		member.kind !== "human" ||
		!member.userId ||
		!member.descopeUserId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Read state and notifications are available from your own private workspace.",
		);

	const context: BaseContext = {
		...createContext(
			new Request("https://workspace.internal/chat-attention"),
			env,
			waitUntil,
		),
		db,
		organizationId,
		authType: "user",
		user: { sub: member.descopeUserId } as NonNullable<BaseContext["user"]>,
		userId: member.userId,
		userRole: member.role,
		userPermissionOverrides: member.customPermissions ?? [],
		organizationMembership: { ...member, subject: member.descopeUserId },
	};
	const unread = createRouterClient(workspaceUnreadRouter, { context });
	const push = createRouterClient(webPushRouter, { context });

	switch (action.type) {
		case "unread":
			return action.workspaceId
				? unread.workspace({ workspaceId: action.workspaceId })
				: unread.summary({});
		case "mark_read": {
			if (action.everywhere) return unread.markAllRead({});
			return unread.markRead({
				workspaceId: action.workspaceId ?? current.workspaceId,
				target: action.chatId
					? { type: "chat", conversationId: action.chatId }
					: { type: "all" },
			});
		}
		case "mark_updates_read":
			return unread.markInboxUpdatesRead({ updates: action.updates });
		case "chat_notifications":
			return unread.setChatNotifications({
				workspaceId: current.workspaceId,
				conversationId: action.chatId,
				on: action.on,
			});
		case "resource_news":
			return unread.resourceNews(action.target);
		case "set_resource_news":
			return unread.setResourceNews({
				target: action.target,
				choice: action.choice,
			});
		case "notifications": {
			const list = await unread.list({ today: action.today });
			// The same set the Inbox button clears, so chat never has to judge it.
			return { ...list, routineUpdates: routineInboxUpdates(list) };
		}
		case "settings": {
			const status = await push.getStatus({});
			const active = activeWorkspaceMutes(status.preferences, Date.now());
			return {
				...status,
				currentWorkspaceMuted: active.mutedWorkspaceIds.includes(
					current.workspaceId,
				),
			};
		}
		case "test_notification":
			if (!webPushKeys(env)) return { status: "push_disabled" as const };
			return push.sendTest({});
		case "mute": {
			const { preferences } = await push.getStatus({});
			if (action.projectId) {
				const projects = preferences.mutedProjectIds.filter(
					(id) => id !== action.projectId,
				);
				return push.setPreferences({
					mutedProjectIds: action.muted
						? [...projects, action.projectId]
						: projects,
				});
			}
			const target = action.workspaceId ?? current.workspaceId;
			// The settings route only checks the workspace exists.
			await requireWorkspace(context, target);
			const saved = activeWorkspaceMutes(preferences, Date.now());
			const ids = saved.mutedWorkspaceIds.filter((id) => id !== target);
			const until = { ...saved.mutedWorkspaceUntil };
			delete until[target];
			if (action.muted && action.hours)
				until[target] = new Date(
					Date.now() + action.hours * 3_600_000,
				).toISOString();
			return push.setPreferences({
				mutedProjectIds: preferences.mutedProjectIds,
				mutedWorkspaceIds: action.muted ? [...ids, target] : ids,
				mutedWorkspaceUntil: until,
			});
		}
	}
}
