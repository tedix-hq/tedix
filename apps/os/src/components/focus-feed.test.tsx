import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	ActivityFeedConfigSchema,
	ActivityFeedItemSchema,
} from "@tedix/api-contract/schemas/os-activity-feed";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	projectDetailQueryOptions,
	projectListQueryOptions,
} from "@/lib/query-options/projects";
import { FocusFeed } from "./focus-feed";

const { getProject } = vi.hoisted(() => ({ getProject: vi.fn() }));
const laterProjectId = "00000000-0000-4000-8000-000000000101";

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "projects"
					? { get: getProject, list: actual.osApi.projects.list }
					: Reflect.get(target, key),
		}),
	};
});

vi.mock("./activity-feed-sources", async () => {
	const { useEffect } = await import("react");
	return {
		ActivityFeedSources: ({
			onUpdate,
		}: Parameters<
			typeof import("./activity-feed-sources").ActivityFeedSources
		>[0]) => {
			useEffect(() => {
				onUpdate("organization", {
					items: [
						ActivityFeedItemSchema.parse({
							id: "later-project-result",
							actor: "Cedar",
							sentence: "Reviewed the launch plan.",
							source: "/work",
							projectId: laterProjectId,
							workItemId: null,
							tediId: null,
							kind: "result",
							classId: "tedi:result:succeeded",
							importance: "normal",
							at: "2026-12-18T12:00:00Z",
							dueAt: null,
							needsAction: false,
							stalled: false,
							done: true,
							explanation: "",
							reactions: [],
						}),
					],
					loading: false,
					failed: false,
					more: false,
				});
			}, [onUpdate]);
			return null;
		},
	};
});

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows the project name on a Focus feed row outside the first 100 projects", async () => {
	const project = {
		id: laterProjectId,
		orgId: "test-org",
		key: "P101",
		name: "Project 101",
		description: null,
		status: "active" as const,
		leadTediId: null,
		ownerUserId: null,
		objectiveId: null,
		targetDate: null,
		metadata: null,
		createdAt: "2026-12-01T00:00:00Z",
		updatedAt: null,
		archivedAt: null,
		archivedFromStatus: null,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false, retry: false } },
	});
	client.setQueryDefaults(projectDetailQueryOptions(laterProjectId).queryKey, {
		enabled: true,
	});
	client.setQueryData(projectListQueryOptions(100).queryKey, {
		data: Array.from({ length: 100 }, (_, index) => ({
			...project,
			id: `project-${index + 1}`,
			key: `P${index + 1}`,
			name: `Project ${index + 1}`,
		})),
		pagination: { limit: 100, offset: 0, total: 101, hasMore: true },
	});
	getProject.mockResolvedValue({ ...project, objective: null });
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<FocusFeed
						config={ActivityFeedConfigSchema.parse({
							version: 1,
							scope: "organization",
							projects: [],
						})}
						navigation={{ filter: "history", showRunningNow: false }}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			const row = host.querySelector("article");
			expect(row?.textContent).toContain("Reviewed the launch plan.");
			expect(
				row?.querySelector(`a[href="/work/projects/${laterProjectId}"]`)
					?.textContent,
			).toBe("Project 101");
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});
