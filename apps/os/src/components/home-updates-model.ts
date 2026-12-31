import type {
	WorkspaceUnreadKind,
	WorkspaceUnreadList,
} from "@tedix/api-contract/schemas/workspace-unread";
import { unreadItemHref } from "./unread-item-href";
import type { useNeedsYouList } from "./use-needs-you-list";

export const HOME_UPDATES_ENTRY = "tedix:app/home-updates";

const LABELS = {
	request: ["new request", "new requests"],
	finished: ["task finished", "tasks finished"],
	failed: ["task run failed", "task runs failed"],
	comment: ["new comment", "new comments"],
	reply: ["new chat reply", "new chat replies"],
} as const;
type Category = keyof typeof LABELS;

const UNREAD_CATEGORIES: Partial<Record<WorkspaceUnreadKind, Category>> = {
	task_completed: "finished",
	task_failed: "failed",
	task_comment: "comment",
	work_mention: "comment",
	file_comment: "comment",
	file_mention: "comment",
	message: "reply",
	agent_reply: "reply",
};

type Update = { id: string; title: string; href: string; at: number };
export type HomeUpdateGroup = {
	category: Category;
	labels: (typeof LABELS)[Category];
	items: Update[];
};
export type HomeRequests = ReturnType<typeof useNeedsYouList>["rows"];

export function homeUpdateGroups(
	requests: HomeRequests,
	news: WorkspaceUnreadList | undefined,
	since: number,
	through: number,
): HomeUpdateGroup[] {
	const groups = new Map<Category, Map<string, Update>>();
	function add(
		category: Category,
		id: string,
		title: string,
		href: string,
		date: string | null,
	) {
		const at = Date.parse(date ?? "");
		if (!(at > since && at <= through)) return;
		const items = groups.get(category) ?? new Map<string, Update>();
		if (!items.has(id)) items.set(id, { id, title, href, at });
		groups.set(category, items);
	}

	for (const row of requests) {
		if (row.type !== "proposed")
			add("request", row.key, row.title, row.href, row.at);
	}
	for (const request of news?.accessRequests ?? [])
		add(
			"request",
			request.id,
			`Access to ${request.title}`,
			`/inbox#access-request-${request.id}`,
			request.askedAt,
		);

	for (const { workspaceId, items } of [
		{
			workspaceId: "work",
			items: [...(news?.taskNews ?? []), ...(news?.workMentions ?? [])],
		},
		...(news?.groups ?? []),
	]) {
		for (const item of items) {
			const category = UNREAD_CATEGORIES[item.kind];
			if (!category) continue;
			add(
				category,
				`${workspaceId}:${item.workItemId ?? item.outputId ?? item.conversationId}:${item.id}`,
				item.title || (category === "reply" ? "Untitled chat" : "Open update"),
				unreadItemHref(workspaceId, item),
				item.occurredAt,
			);
		}
	}

	return (Object.keys(LABELS) as Category[]).flatMap((category) => {
		const items = groups.get(category);
		return items?.size
			? [
					{
						category,
						labels: LABELS[category],
						items: [...items.values()].sort((a, b) => b.at - a.at),
					},
				]
			: [];
	});
}
