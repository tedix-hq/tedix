import {
	QueryClient,
	QueryClientProvider,
	useQueries,
} from "@tanstack/react-query";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { ActivityHarnessScorecard } from "./activity-harness-scorecard";
import { ActivityRunningNow } from "./activity-running-now";

vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueries: vi.fn(),
}));

it("replaces skeleton rows with the retryable failure when one scope fails before rows arrive", () => {
	const config = ActivityFeedConfigSchema.parse({
		version: 1,
		scope: "organization",
		projects: [],
	});
	const client = new QueryClient();
	const host = document.createElement("div");
	const renderCard = () => {
		host.innerHTML = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<ActivityRunningNow
					config={config}
					followedProjects={["project-a", "project-b"]}
				/>
			</QueryClientProvider>,
		);
	};
	const pending = { isPending: true, isError: false };
	const skeletons = () => host.querySelectorAll('[data-slot="skeleton"]');

	vi.mocked(useQueries).mockReturnValue([pending, pending]);
	renderCard();
	expect(skeletons().length).toBeGreaterThan(1);
	expect(host.textContent).not.toContain("Checking running work");

	vi.mocked(useQueries).mockReturnValue([
		{ isError: true, error: new Error("Read failed") },
		pending,
	]);
	renderCard();
	expect(skeletons()).toHaveLength(0);
	expect(host.textContent).toContain("Could not load running work");
	expect(
		[...host.querySelectorAll("button")].map((button) => button.textContent),
	).toContain("Try again");
	expect(host.textContent).not.toContain("Current activity is unknown.");
	expect(host.textContent).not.toContain("No work is running here.");
});

it("keeps the scorecard heading and table description in sync with the selected period", async () => {
	const config = ActivityFeedConfigSchema.parse({
		version: 1,
		scope: "organization",
		projects: [],
	});
	const client = new QueryClient();
	const response = handleLocalRpc(
		"/api/rpc/workItems/getAgentScorecard",
		"POST",
		{ json: {} },
	);
	vi.mocked(useQueries).mockReturnValue([]);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(response?.body)),
	);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const period = (days: number) =>
		[
			...host.querySelectorAll<HTMLButtonElement>(
				'[aria-label="Scorecard period"] button',
			),
		].find((button) => button.textContent === `${days} days`);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ActivityRunningNow config={config} />
				</QueryClientProvider>,
			);
		});
		const trigger = host.querySelector<HTMLButtonElement>(
			"button[aria-expanded]",
		);
		expect(trigger?.textContent).toBe("Agent scorecard");
		await act(async () => trigger?.click());
		await vi.waitFor(() => expect(period(7)).toBeDefined());

		const expectPeriod = (days: 7 | 30, runs: number) => {
			const heading = host.querySelector("h3");
			const table = host.querySelector("table");
			expect(period(days)?.getAttribute("aria-pressed")).toBe("true");
			expect(heading?.textContent).toBe(`Agent scorecard · Last ${days} days`);
			expect(table?.getAttribute("aria-describedby")).toBe(heading?.id);
			expect(table?.textContent).toContain(`${runs} runs`);
			expect(host.textContent).not.toContain("Last 24 h");
		};
		expectPeriod(7, 3);
		await act(async () => period(30)?.click());
		expectPeriod(30, 8);
		await act(async () => period(7)?.click());
		expectPeriod(7, 3);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("keeps the agent scorecard table after a failed refresh and shows only Retry with the error if nothing loaded", async () => {
	const queryKey = osQuery.workItems.getAgentScorecard.key({
		type: "query",
		input: {},
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const initialRead = Promise.withResolvers<Response>();
	const response = handleLocalRpc(
		"/api/rpc/workItems/getAgentScorecard",
		"POST",
		{
			json: {},
		},
	);
	const fetch = vi
		.fn()
		.mockReturnValueOnce(initialRead.promise)
		.mockResolvedValueOnce(Response.json(response?.body))
		.mockRejectedValueOnce(new Error("Refresh failed"));
	vi.stubGlobal("fetch", fetch);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const loading = () =>
		host.querySelector('[aria-label="Loading agent scorecard"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<ActivityHarnessScorecard scopes={[undefined]} />
				</QueryClientProvider>,
			);
		});
		expect(loading()).not.toBeNull();

		await act(async () => initialRead.reject(new Error("Initial read failed")));
		await vi.waitFor(() => {
			expect(host.textContent).toContain("Agent scorecard unavailable");
		});
		expect(host.querySelector("table")).toBeNull();
		expect(loading()).toBeNull();
		expect(host.querySelector('[aria-label="Scorecard period"]')).toBeNull();
		expect(host.textContent).not.toContain("Runs started in this period");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());
		await vi.waitFor(() => {
			expect(host.querySelector("table")?.textContent).toContain("Codex");
		});

		await act(async () => {
			await client.refetchQueries({ queryKey, exact: true });
		});
		expect(client.getQueryState(queryKey)?.status).toBe("error");
		expect(host.querySelector("table")?.textContent).toContain("Codex");
		expect(host.textContent).not.toContain("Agent scorecard unavailable");
		expect(loading()).toBeNull();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
