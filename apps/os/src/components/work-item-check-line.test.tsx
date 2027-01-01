import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { WorkItemCheckLine } from "./work-item-status";

const workItems = vi.hoisted(() => ({
	getById: vi.fn(),
	listAttempts: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osApi: { workItems, dispatcherHealth: { list: vi.fn() } },
}));

const CHECK_ID = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
	document.body.replaceChildren();
	vi.clearAllMocks();
});

async function renderLine(
	item: Partial<WorkItem>,
	check: { disposition: string; verdict?: "pass" | "fail" },
) {
	workItems.getById.mockResolvedValue({
		workItem: {
			id: CHECK_ID,
			title: "Check: Send the brief",
			disposition: check.disposition,
			dispatchState: "ready",
			executorType: "external_agent",
			executorId: "any-local",
			metadata: { reviewStep: "check" },
		},
	});
	workItems.listAttempts.mockResolvedValue({
		data: check.verdict
			? [
					{
						runtimeState: "terminal",
						outcome: "succeeded",
						expiresAt: null,
						metadata: {
							laneResult: { outcome: "review_verdict", verdict: check.verdict },
						},
					},
				]
			: [],
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
		reportedAt: new Date().toISOString(),
		data: [],
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkItemCheckLine item={{ id: "work", ...item } as WorkItem} />
			</QueryClientProvider>,
		),
	);
	await vi.waitFor(() =>
		expect(host.textContent).toMatch(/Send the brief · ./),
	);
	const line = {
		...(!check.verdict && {
			setupHref: host.querySelector('a[href="/install"]')?.getAttribute("href"),
		}),
		text: host.textContent,
		href: host.querySelector("a")?.getAttribute("href"),
	};
	await act(async () => root.unmount());
	return line;
}

it("keeps an open Check pending after its run returned a verdict", async () => {
	for (const verdict of ["pass", "fail"] as const)
		expect(
			await renderLine(
				{ reviewWorkItemId: CHECK_ID },
				{ disposition: "accepted", verdict },
			),
		).toEqual({
			text: "Check: Send the brief · Pending",
			href: `/work/items/${CHECK_ID}`,
		});
});

it("shows the final verdict of a settled Check", async () => {
	for (const [verdict, label] of [
		["pass", "Passed"],
		["fail", "Failed"],
	] as const) {
		const line = {
			text: `Check: Send the brief · ${label}`,
			href: `/work/items/${CHECK_ID}`,
		};
		const check = { disposition: "completed", verdict };
		// The Work still points to the Check that just completed.
		expect(await renderLine({ reviewWorkItemId: CHECK_ID }, check)).toEqual(
			line,
		);
		// Settlement cleared the pointer and saved the verdict on the Work.
		expect(
			await renderLine(
				{
					reviewWorkItemId: null,
					metadata: {
						reviewLastVerdict: { verdict, checkWorkItemId: CHECK_ID },
					},
				},
				check,
			),
		).toEqual(line);
	}
});

it("points the owner to computer setup from a delivered task when its Check has no runner", async () => {
	expect(
		await renderLine(
			{ reviewWorkItemId: CHECK_ID },
			{ disposition: "accepted" },
		),
	).toEqual({
		text: "Check: Send the brief · PendingConnect a computer so a separate agent can check the result.",
		href: `/work/items/${CHECK_ID}`,
		setupHref: "/install",
	});
});
