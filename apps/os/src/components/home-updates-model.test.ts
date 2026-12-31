import type {
	WorkspaceUnreadItem,
	WorkspaceUnreadList,
} from "@tedix/api-contract/schemas/workspace-unread";
import { expect, it } from "vite-plus/test";
import { homeUpdateGroups, type HomeRequests } from "./home-updates-model";

const previous = "2026-12-23T12:00:00Z";
const current = "2026-12-30T12:00:00Z";
const between = "2026-12-28T12:00:00Z";

function notice(
	id: string,
	kind: WorkspaceUnreadItem["kind"],
	fields: Partial<WorkspaceUnreadItem> = {},
): WorkspaceUnreadItem {
	return {
		id,
		kind,
		title: id,
		actorId: "tedi",
		byAgent: true,
		occurredAt: between,
		...fields,
	};
}

it("links all five kinds of new updates and counts a mentioned comment once", () => {
	const request: HomeRequests[number] = {
		key: "request:q1",
		type: "questions",
		title: "Choose dates",
		detail: null,
		href: "/work/interactions/q1",
		at: between,
	};
	const news: WorkspaceUnreadList = {
		total: 6,
		taskNews: [
			notice("c1", "task_comment", { workItemId: "w1" }),
			notice("f1", "task_completed", { workItemId: "w1" }),
			notice("f2", "task_failed", { workItemId: "w2" }),
		],
		workMentions: [notice("c1", "work_mention", { workItemId: "w1" })],
		groups: [
			{
				workspaceId: "space",
				workspaceName: "Space",
				latestAt: between,
				items: [notice("m1", "agent_reply", { conversationId: "chat1" })],
			},
		],
	};
	const result = homeUpdateGroups(
		[request],
		news,
		Date.parse(previous),
		Date.parse(current),
	);
	expect(
		result.map(({ category, items }) => [
			category,
			items.map(({ href }) => href),
		]),
	).toEqual([
		["request", ["/work/interactions/q1"]],
		["finished", ["/work/items/w1?news=f1"]],
		["failed", ["/work/items/w2?tab=activity&news=f2"]],
		["comment", ["/work/items/w1?tab=activity&comment=c1&news=c1"]],
		["reply", ["/workspace/space?conversation=chat1&pane=chat"]],
	]);
});

it("omits items at the last visit and leaves arrivals after this visit for next time", () => {
	const news = {
		total: 2,
		groups: [],
		taskNews: [
			notice("old", "task_completed", { occurredAt: previous }),
			notice("late", "task_failed", { occurredAt: "2026-12-30T12:00:01Z" }),
		],
	};
	expect(
		homeUpdateGroups([], news, Date.parse(previous), Date.parse(current)),
	).toEqual([]);
});
