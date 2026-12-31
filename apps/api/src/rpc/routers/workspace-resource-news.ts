import type {
	ReaderToday,
	ResourceNewsChoice,
	ResourceNewsTarget,
	WorkspaceUnreadItem,
} from "@tedix/api-contract/schemas/workspace-unread";
import {
	WebPushPreferencesSchema,
	workspaceMuteState,
} from "@tedix/api-contract/schemas/web-push";
import {
	getResourceNewsChoice,
	latestTaskNewsPosition,
	listDueTasks,
	listMovedTaskDates,
	listUnreadTaskHandoffs,
	listUnreadTaskNews,
	setResourceNewsChoice,
} from "@tedix/db/queries/resource-news";
import { listPushConfigs } from "@tedix/db/queries/web-push";
import {
	ensureWorkspaceReadMarker,
	getWorkspaceReadMarker,
	listWorkspaceFeedPositions,
} from "@tedix/db/queries/workspace-unread";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { assertWorkItemAccess } from "./work-items/access-guards";
import { verifiedActiveUserMembership } from "./work-items-user-membership";
import { requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";
import { canReadUnreadFile, reader } from "./workspace-unread-aggregation";

export function canReadTaskNews(context: BaseContext) {
	return (
		!context.browserAgentSeat && userHoldsPermission(context, "tedis:read")
	);
}

export const TASK_NEWS_LIMIT = 50;

function handoffKind(eventType: string, ownerChanged: boolean) {
	switch (eventType) {
		case "attempt.settled":
			return "task_failed" as const;
		case "work.hand_in_sent_back":
			return "task_sent_back" as const;
		case "work.completed":
			return "task_completed" as const;
		case "work.cancelled":
			return "task_cancelled" as const;
		case "work.specification_updated":
			return ownerChanged
				? ("task_assigned" as const)
				: ("task_changed" as const);
		default:
			return "task_assigned" as const;
	}
}

export async function taskNews(
	context: BaseContext,
	today?: ReaderToday,
): Promise<WorkspaceUnreadItem[]> {
	if (!canReadTaskNews(context)) return [];
	const { scope } = reader(context);
	const db = queryDb(context);
	const [events, handoffs, due, moved] = await Promise.all([
		listUnreadTaskNews(db, scope, TASK_NEWS_LIMIT + 1),
		listUnreadTaskHandoffs(db, scope, TASK_NEWS_LIMIT + 1),
		today ? listDueTasks(db, scope, today, TASK_NEWS_LIMIT + 1) : [],
		listMovedTaskDates(db, scope, TASK_NEWS_LIMIT + 1),
	]);
	const items: WorkspaceUnreadItem[] = [
		...moved.map((move) => ({
			...move,
			byAgent: false,
			kind: "task_dates_moved" as const,
		})),
		...due.map((task) => ({
			...task,
			actorId: "",
			byAgent: false,
			kind: "task_due" as const,
		})),
		...handoffs.map(({ actorType, eventType, ownerChanged, ...event }) => ({
			...event,
			byAgent: actorType !== "user",
			kind: handoffKind(eventType, ownerChanged),
		})),
		...events.map(({ actorType, eventType, ...event }) => ({
			...event,
			byAgent: actorType !== "user",
			kind:
				eventType === "comment"
					? ("task_comment" as const)
					: eventType === "work.completed"
						? ("task_completed" as const)
						: ("task_cancelled" as const),
		})),
	];
	return items
		.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
		.slice(0, TASK_NEWS_LIMIT + 1);
}

export async function resourceNewsSettings(
	context: BaseContext,
	target: ResourceNewsTarget,
	change?: ResourceNewsChoice,
) {
	const { scope } = reader(context);
	if (context.browserAgentSeat)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"News settings belong to the signed-in person.",
		);
	await verifiedActiveUserMembership(
		context,
		scope.organizationId,
		"active",
		"News settings",
	);
	const db = queryDb(context);
	if (target.type === "inbox_kind") {
		if (change) {
			const choice = change === "mute" ? "mute" : "default";
			// Restore new comments only. Repeating a save leaves the cutoff alone.
			const after = choice === "default" ? await latestTaskNewsPosition(db) : 0;
			await setResourceNewsChoice(db, scope, target, choice, after);
			return { choice, getsUpdates: choice !== "mute" } as const;
		}
		const choice = await getResourceNewsChoice(db, scope, target);
		return { choice, getsUpdates: choice !== "mute" };
	}
	let defaultUpdates = false;
	let position = 0;
	if (target.type === "task") {
		if (!canReadTaskNews(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"You do not have access to task updates.",
			);
		await assertWorkItemAccess(context, target.id);
		if (change === "follow") position = await latestTaskNewsPosition(db);
	} else {
		const workspace = await requireWorkspace(context, target.workspaceId);
		if (
			workspace.status !== "active" ||
			!(await canReadUnreadFile(context, {
				workspaceId: workspace.id,
				outputId: target.id,
			}))
		)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"File not found in this workspace.",
			);
		const [[saved], marker] = await Promise.all([
			listPushConfigs(db, scope, "preferences"),
			getWorkspaceReadMarker(db, scope, workspace.id),
		]);
		const prefs = WebPushPreferencesSchema.safeParse(saved?.value);
		defaultUpdates =
			marker !== null &&
			marker.defaultsAfter !== null &&
			(!prefs.success ||
				!workspaceMuteState(prefs.data, workspace.id, Date.now()).muted);
		if (change === "follow") {
			const positions = await listWorkspaceFeedPositions(
				db,
				scope.organizationId,
				[workspace.id],
			);
			position = positions.get(workspace.id) ?? 0;
			await ensureWorkspaceReadMarker(db, scope, workspace.id, position);
		}
	}
	if (change) await setResourceNewsChoice(db, scope, target, change, position);
	const choice = change ?? (await getResourceNewsChoice(db, scope, target));
	return {
		choice,
		getsUpdates:
			choice === "follow" || (choice === "default" && defaultUpdates),
	};
}
