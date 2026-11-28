import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osQuery, userProfileQueryOptions } from "@/lib/os-query-options";
import { OverviewSections, WorkHomeOverview } from "./work-home-overview";
import { workHomeMattersThrough } from "@/lib/work-home-overview";

afterEach(() => vi.useRealTimers());

it("shows stuck reasons and this week's work with record links", () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-15T12:00:00.000Z"));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData<unknown>(
		osQuery.workItems.listReadinessProjection.queryOptions({
			input: { limit: 50 },
		}).queryKey,
		{
			data: [
				{
					workItem: { id: "stuck-work", title: "Parked task" },
					readiness: {
						ready: false,
						state: "dependencies_blocked",
						reasons: [
							{
								code: "dependencies_blocked",
								detail: "Blocked by prerequisite task",
							},
						],
					},
				},
			],
			hasMore: false,
			nextCursor: null,
			observedAt: "2026-11-15T12:00:00.000Z",
		},
	);
	client.setQueryData<unknown>(
		osQuery.workItems.listRecoveryProjection.queryOptions({
			input: { limit: 100 },
		}).queryKey,
		{
			data: [
				{
					id: "failed-work",
					title: "Retry task",
					signals: ["latest_attempt_failed"],
				},
				{
					id: "held-work",
					title: "Held task",
					signals: ["latest_attempt_failed", "dispatch_held"],
					dispatchHoldReason: "3 runs failed on this version of the task.",
				},
			],
			hasMore: false,
			nextCursor: null,
			observedAt: "2026-11-15T12:00:00.000Z",
		},
	);
	client.setQueryData<unknown>(
		osQuery.workItems.list.queryOptions({
			input: {
				disposition: "accepted",
				mattersThrough: workHomeMattersThrough(
					new Date("2026-11-15T12:00:00.000Z"),
				),
				limit: 50,
			},
		}).queryKey,
		{
			data: [
				{
					id: "priority-work",
					title: "Ship important fix",
					priority: "high",
					deadline: null,
					dueDate: null,
				},
				{
					id: "due-work",
					title: "Send the renewal notice",
					priority: "normal",
					deadline: null,
					dueDate: "2026-11-18T12:00:00.000Z",
				},
			],
			pagination: { limit: 50, offset: 0, total: 2, hasMore: false },
		},
	);

	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<OverviewSections />
		</QueryClientProvider>,
	);
	const page = new DOMParser().parseFromString(html, "text/html");
	for (const name of ["Stuck", "This week"])
		expect(page.querySelector(`[aria-label="${name}"]`)).not.toBeNull();
	expect(page.body.textContent).toContain("Blocked by prerequisite task");
	expect(page.body.textContent).toContain("The last run failed");
	expect(page.body.textContent).toContain(
		"The last run failed · The runner stopped: 3 runs failed on this version of the task.",
	);
	expect(page.body.textContent).toContain("High priority");
	expect(page.body.textContent).toMatch(/Due .*18/);
	expect(page.body.textContent).not.toMatch(/milestone|sprint/i);
	expect(page.querySelector('a[href="/work/items/stuck-work"]')).not.toBeNull();
	expect(
		page.querySelector('a[href="/work/items/failed-work"]'),
	).not.toBeNull();

	expect(
		page.querySelector('a[href="/work/items/priority-work"]'),
	).not.toBeNull();
});

it("renders Your discussions links as truncatable record links instead of raw inline links", () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	client.setQueryData<unknown>(userProfileQueryOptions().queryKey, {
		id: "user-1",
		name: "Aaron",
	});
	client.setQueryData<unknown>(
		osQuery.workItems.listActivity.queryOptions({
			input: { eventTypes: ["comment"], limit: 150 },
		}).queryKey,
		{
			events: [
				{
					id: "ev-1",
					workItemId: "item-1",
					workItemTitle:
						"Roadmap wave 1A: move old log rows from Postgres to archive storage",
					authorType: "user",
					authorId: "user-1",
				},
			],
		},
	);
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<WorkHomeOverview />
		</QueryClientProvider>,
	);
	const page = new DOMParser().parseFromString(html, "text/html");
	const link = page.querySelector(
		'nav[aria-label="Your discussions"] a[href="/work/items/item-1"]',
	);
	expect(link).not.toBeNull();
	expect(link?.getAttribute("data-link-role")).toBe("record");
	expect(link?.className).toContain("block");
	expect(link?.className).toContain("truncate");
});
