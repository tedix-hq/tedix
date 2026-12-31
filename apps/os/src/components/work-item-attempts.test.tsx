import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { workResult } from "@/lib/work-result";
import { WorkItemRoutingMode, WorkRecordedOutcome } from "./work-item-attempts";

const readRoutingMode = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/work", async (original) => {
	const actual = await original<typeof import("@/lib/query-options/work")>();
	return {
		...actual,
		workItemRoutingModeQueryOptions: (itemId: string) => ({
			...actual.workItemRoutingModeQueryOptions(itemId),
			queryFn: () => readRoutingMode(itemId),
		}),
	};
});

it("retries a routing failure and hides the mode if access is later denied", async () => {
	const itemId = "00000001-0000-4000-8000-000000000001";
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	const firstRead = Promise.withResolvers<never>();
	readRoutingMode.mockReturnValueOnce(firstRead.promise).mockResolvedValueOnce({
		mode: "economy",
		source: "default",
		economySuccessFloor: 0.8,
	});

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemRoutingMode itemId={itemId} workKind="coding" />
				</QueryClientProvider>,
			),
		);
		expect(
			container.querySelector(
				'[role="status"][aria-label="Loading routing mode"]',
			),
		).not.toBeNull();

		await act(async () => firstRead.reject(new Error("Service unavailable")));
		const retry = await vi.waitFor(async () => {
			await act(async () => {});
			const button = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(button).toBeDefined();
			return button;
		});
		await act(async () => retry?.click());

		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.textContent).toContain("Routing mode: Economy");
		});
		expect(readRoutingMode.mock.calls).toEqual([[itemId], [itemId]]);
		expect(container.textContent).not.toContain("could not be loaded");

		readRoutingMode.mockRejectedValueOnce({ code: "FORBIDDEN" });
		await act(async () => {
			await client.invalidateQueries();
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.childElementCount).toBe(0);
		});
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("does not load routing mode for a non-coding task", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	readRoutingMode.mockClear();

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemRoutingMode
						itemId="00000001-0000-4000-8000-000000000001"
						workKind="other"
					/>
				</QueryClientProvider>,
			),
		);
		expect(container.textContent).toBe("");
		expect(readRoutingMode).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("keeps run details and recorded commits out of a plain task result", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	try {
		await act(async () =>
			root.render(
				<WorkRecordedOutcome
					showRunDetails={false}
					attempt={{
						runtimeState: "completed",
						outcome: "succeeded",
						summary: "The task is complete.",
						metadata: {
							settlement: {
								mode: "existing_commits",
								commitShas: ["a".repeat(40)],
								repository: "example/project",
							},
						},
					}}
				/>,
			),
		);
		expect(container.textContent).toContain("The task is complete.");
		expect(container.textContent).not.toContain("Run details and commits");
		expect(container.textContent).not.toContain("Recorded commits");
		expect(container.textContent).not.toContain("aaaaaaa");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("shows loading for a stale retry and then renders its terminal result", async () => {
	const container = document.createElement("div");
	const root = createRoot(container);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

	try {
		await act(async () =>
			root.render(
				<WorkRecordedOutcome
					showRunDetails={false}
					attempt={{ runtimeState: "running", outcome: null }}
				/>,
			),
		);
		expect(
			container.querySelector('[aria-label="Loading recorded outcome"]'),
		).not.toBeNull();
		expect(container.textContent).not.toContain("In progress");
		expect(container.textContent).not.toContain("What the agent reported");

		await act(async () =>
			root.render(
				<WorkRecordedOutcome
					showRunDetails={false}
					attempt={{
						runtimeState: "failed",
						outcome: "failed",
						summary: "The provider rejected the selected model.",
					}}
				/>,
			),
		);
		expect(container.querySelector('[aria-busy="true"]')).toBeNull();
		expect(container.textContent).toContain("Failed");
		expect(container.textContent).toContain(
			"The provider rejected the selected model.",
		);
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("does not turn a commit or passing tests into a release or a user action", () => {
	const technical = "Commit 123abcd. 47 tests passed.";
	expect(workResult(technical)).toMatchObject({
		change: undefined,
		live: "",
		action: "",
	});
	expect(
		workResult(
			technical +
				" Receipts now include tax. Deployment pending. Mobile is not verified.\nNext step: Confirm totals.",
		),
	).toEqual({
		change: "Receipts now include tax.",
		live: "Deployment pending.",
		checks: "Mobile is not verified.",
		action: "",
		next: "Confirm totals.",
	});
});

it("keeps explicit release reports without treating a pending check as a release", () => {
	expect(
		workResult("Landed abc1234, live, checked at phone and desktop size.").live,
	).toBe("Live, checked at phone and desktop size.");
	expect(workResult("Live on abc1234.").live).toBe("Live");
	expect(workResult("Landed abc1234, live check pending.").live).toBe("");
});
