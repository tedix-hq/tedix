import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import type { WorkActivityEvent } from "@tedix/api-contract/schemas/work-activity";
import { FOCUS_HISTORY_SURFACES } from "@tedix/api-contract/utils/focus-feed";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	projectNameQueryOptions,
	projectListQueryOptions,
} from "@/lib/query-options/projects";
import {
	activityResultPagesQueryOptions,
	activityWorkPagesQueryOptions,
} from "@/lib/activity-feed-query-options";
import { osQuery } from "@/lib/os-query-options";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import {
	decisionWorkApprovalsOptions,
	firstDecisionPageOptions,
} from "@/lib/query-options/work-operations";
import { FocusFeed } from "./focus-feed";

const { listProjects, listActivity } = vi.hoisted(() => ({
	listProjects: vi.fn(),
	listActivity: vi.fn(),
}));
const laterProjectId = "00000000-0000-4000-8000-000000000101";

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) => {
				if (key === "projects") return { list: listProjects };
				if (key === "workItems")
					return new Proxy(target.workItems, {
						get: (work, method) =>
							method === "listActivity"
								? listActivity
								: Reflect.get(work, method),
					});
				return Reflect.get(target, key);
			},
		}),
	};
});

const config = ActivityFeedConfigSchema.parse({
	version: 1,
	scope: "organization",
	projects: [],
});
const workHistory = activityWorkPagesQueryOptions(undefined, config.pageSize);
const resultHistory = activityResultPagesQueryOptions(
	undefined,
	config.pageSize,
);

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
	client.setQueryData(resultHistory.queryKey, {
		pages: [
			{
				data: [
					{
						workItem: {
							id: "launch",
							title: "Launch",
							projectId: laterProjectId,
							disposition: "completed",
							workKind: "coding",
							riskLevel: "low",
							priority: "normal",
							accountableOwnerType: null,
							accountableOwnerId: null,
						},
						attempt: {
							id: "later-project-result",
							orgId: "test-org",
							workItemId: "launch",
							executorType: "tedi",
							executorId: "cedar",
							executorSessionId: null,
							externalSessionKey: null,
							runtimeState: "finished",
							outcome: "succeeded",
							runId: null,
							admissionId: null,
							attemptNumber: 1,
							summary: "Reviewed the launch plan.",
							startedAt: "2026-12-18T12:00:00Z",
							heartbeatAt: "2026-12-18T12:00:00Z",
							finishedAt: "2026-12-18T12:00:00Z",
							expiresAt: null,
							metadata: {},
						},
					},
				],
				nextCursor: null,
				hasMore: false,
			},
		],
		pageParams: [undefined],
	});
	client.setQueryDefaults(projectNameQueryOptions(laterProjectId).queryKey, {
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
	listProjects.mockResolvedValue({ data: [project] });
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<FocusFeed
						config={config}
						navigation={{ filter: "history", showRunningNow: false }}
					/>
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(async () => {
			await act(async () => {});
			const row = host.querySelector("article");
			expect(
				row?.querySelector(`a[href="/work/projects/${laterProjectId}"]`)
					?.textContent,
			).toBe(project.name);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it.each([
	{ label: "Tedis", author: "tedi", feedActor: "tedis" },
	{ label: "People", author: "user", feedActor: undefined },
] as const)(
	"pages $label to the Work history boundary",
	async ({ label, author, feedActor }) => {
		const client = new QueryClient({
			defaultOptions: {
				queries: { enabled: false, retry: false, staleTime: Infinity },
			},
		});
		const sunday = { id: "sunday", at: "2026-12-27T14:00:00Z" };
		const saturday = { id: "saturday", at: "2026-12-26T14:00:00Z" };
		const event = (
			id: string,
			at: string,
			authorType: "tedi" | "user",
			body: string,
		): WorkActivityEvent => ({
			id,
			createdAt: at,
			authorType,
			body,
			authorId: authorType,
			agentSession: null,
			agentHarness: null,
			settlement: null,
			eventType: "comment",
			workItemDisposition: "completed",
			workItemId: id,
			workItemTitle: "Launch plan",
		});

		const workPages = activityWorkPagesQueryOptions(
			undefined,
			config.pageSize,
			feedActor,
		);
		const resultPages = activityResultPagesQueryOptions(
			undefined,
			config.pageSize,
			feedActor,
		);
		const firstPage = {
			events: [
				event(sunday.id, sunday.at, author, "Reviewed the Sunday plan."),
			],
			nextCursor: sunday,
			truncated: true,
		};
		client.setQueryData(workPages.queryKey, {
			pages: [firstPage],
			pageParams: [undefined],
		});
		client.setQueryData(resultPages.queryKey, {
			pages: [{ data: [], nextCursor: null, hasMore: false }],
			pageParams: [undefined],
		});
		client.setQueryData(userPreferencesQueryOptions().queryKey, {
			preferences: DEFAULT_OS_USER_PREFERENCES,
			revision: 0,
			source: "default",
			updatedAt: null,
		});
		client.setQueryData(
			osQuery.learningFeedback.model.queryOptions({ input: {} }).queryKey,
			{
				config: DecisionLearningConfigSchema.parse({ enabled: false }),
				asOf: sunday.at,
				weights: {
					personal: [],
					organization: [],
					time: [],
					urgency: [],
					priority: [],
					usefulness: [],
				},
				preferences: [],
				readiness: [],
				lessons: [],
				eventCount: 0,
				receipts: [],
			},
		);
		client.setQueryData(
			osQuery.learningFeedback.listInteractions.queryOptions({
				input: {
					scopeKind: "personal",
					limit: 200,
					surfaces: FOCUS_HISTORY_SURFACES,
				},
			}).queryKey,
			{ events: [] },
		);
		const emptyInbox = {
			data: [],
			nextCursor: null,
			hasMore: false,
			observedAt: sunday.at,
		};
		client.setQueryData(firstDecisionPageOptions().queryKey, emptyInbox);
		client.setQueryData(decisionWorkApprovalsOptions().queryKey, emptyInbox);
		client.setQueryData(pendingApprovalsQueryOptions().queryKey, {
			data: [],
			pagination: { hasMore: true, limit: 100, offset: 0, total: 101 },
		});
		const refresh = Promise.withResolvers<typeof firstPage>();
		listActivity.mockReset().mockReturnValueOnce(refresh.promise);
		if (!feedActor)
			listActivity.mockResolvedValueOnce({
				events: [
					event(
						saturday.id,
						saturday.at,
						"tedi",
						"Reviewed the Saturday plan.",
					),
				],
				nextCursor: saturday,
			});
		listActivity.mockResolvedValueOnce({
			events: [
				event(
					"friday",
					"2026-12-25T14:00:00Z",
					author,
					"Reviewed the Friday plan.",
				),
			],
			nextCursor: null,
		});

		const host = document.createElement("div");
		const root = createRoot(host);
		const render = (day?: string) =>
			root.render(
				<QueryClientProvider client={client}>
					<FocusFeed
						config={config}
						navigation={{ day, showRunningNow: false }}
					/>
				</QueryClientProvider>,
			);
		const button = (label: string) =>
			[...host.querySelectorAll("button")].find(
				(node) => node.textContent === label,
			);
		try {
			await act(async () => render());
			await act(async () => button("Feed options")!.click());
			await act(async () => button(label)!.click());
			expect(host.textContent).toContain("Reviewed the Sunday plan.");
			await act(async () => {
				void client.fetchInfiniteQuery({ ...workPages, staleTime: 0 });
			});
			const earlier = button("Load earlier activity")!;
			expect(earlier.disabled).toBe(false);
			await act(async () => earlier.click());
			expect(earlier.disabled).toBe(true);
			expect(host.textContent).toContain("Looking for earlier activity");
			expect(listActivity).toHaveBeenCalledTimes(1);
			await act(async () => refresh.resolve(firstPage));
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(host.textContent).toContain("Reviewed the Friday plan.");
				expect(host.textContent).toContain(
					"You’ve reached the start of Work activity.",
				);
				expect(button("Load earlier activity")).toBeUndefined();
			});
			expect(host.textContent).not.toContain("Reviewed the Saturday plan.");
			expect(listActivity.mock.calls.map(([input]) => input)).toEqual(
				[undefined, sunday, ...(!feedActor ? [saturday] : [])].map(
					(cursor) => ({
						projectId: undefined,
						limit: feedActor ? 100 : config.pageSize,
						cursor,
						feedActor,
					}),
				),
			);
			await act(async () => render("2026-12-26"));
			expect(host.textContent).toContain("No updates match");
			expect(host.textContent).not.toContain("Reviewed the Friday plan.");
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	},
);
