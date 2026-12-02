import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { WorkspaceWorkPanel } from "../src/components/workspace-work-panel";
import {
	workspaceWorkProjectsQueryOptions,
	projectListQueryOptions,
	workspaceWorkItemsQueryOptions,
	workCaseListQueryOptions,
	projectActiveAttemptsQueryOptions,
} from "../src/lib/os-query-options";
import "../src/styles.css";

const params = new URLSearchParams(location.search);
const dark = params.get("theme") === "dark";
document.documentElement.dataset.mode = dark ? "dark" : "light";
document.documentElement.style.colorScheme = dark ? "dark" : "light";
const client = new QueryClient({
	defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});
client.setQueryData(workspaceWorkProjectsQueryOptions("workspace").queryKey, {
	items: [{ id: "link", projectId: "project" }],
	truncated: false,
});
client.setQueryData(projectListQueryOptions(100).queryKey, {
	data: [{ id: "project", name: "Supplier review", key: "SUP" }],
	pagination: { total: 1, limit: 100, offset: 0, hasMore: false },
});
if (params.has("large")) {
	const items = Array.from({ length: 151 }, (_, index) => ({
		id: `item-${index}`,
		title: `Project work ${index}`,
		projectId: "project",
		disposition: "accepted",
		priority: "normal",
		startAt: null,
		epics:
			index === 150
				? [{ id: "launch", title: "Supplier launch" }]
				: index === 0
					? [{ id: "review", title: "Supplier review" }]
					: [],
		blockers:
			index === 150
				? [{ id: "external-blocker", title: "Approve supplier agreement" }]
				: [],
	}));
	for (const offset of [0, 100]) {
		client.setQueryData(
			workspaceWorkItemsQueryOptions("project", offset).queryKey,
			{
				data: items.slice(offset, offset + 100),
				pagination: {
					total: items.length,
					limit: 100,
					offset,
					hasMore: offset === 0,
				},
			},
		);
	}
} else {
	const workPage = {
		data: [
			{
				id: "scheduled",
				title:
					"Review the quarterly supplier onboarding and contract renewal documents",
				disposition: "proposed" as const,
				startAt: "2026-10-24T00:00:00Z",
				durationDays: 3,
			},
			{
				id: "completed",
				title: "Archive the supplier report",
				disposition: "completed" as const,
				startAt: "2026-10-25T00:00:00Z",
				durationDays: 1,
				completedAt: "2026-11-25T00:00:00Z",
			},
			{
				id: "unscheduled",
				title: "Plan the next review",
				disposition: "accepted" as const,
				startAt: null,
				durationDays: null,
				acceptedAt: "2026-11-07T00:00:00Z",
				firstAttemptStartedAt: "2026-11-12T00:00:00Z",
			},
		].map((item) => ({
			...item,
			projectId: "project",
			priority: "normal" as const,
			latestAttempt: null,
			version: 1,
		})),
		pagination: { total: 3, limit: 100, offset: 0, hasMore: false },
	};
	for (const cutoff of [undefined, "2026-11-01T00:00:00.000Z"]) {
		client.setQueryData(
			workspaceWorkItemsQueryOptions("project", 0, cutoff).queryKey,
			workPage,
		);
	}
}
client.setQueryData(
	workCaseListQueryOptions({ projectId: "project", limit: 50 }).queryKey,
	{ data: [], nextCursor: null },
);
client.setQueryData(projectActiveAttemptsQueryOptions("project").queryKey, {
	data: [],
	nextCursor: null,
	hasMore: false,
});
createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<main className="mx-auto max-w-6xl p-4">
			<WorkspaceWorkPanel workspaceId="workspace" />
		</main>
	</QueryClientProvider>,
);
