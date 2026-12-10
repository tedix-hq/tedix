import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { tedis: { listOperationsSummaries: mocks.list } },
}));
import { TediOperations } from "./tedi-operations";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "00000000-0000-4000-8000-000000000001";
const NOW = new Date().toISOString();

async function renderOverview() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	onTestFinished(async () => {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<TediOperations tediId={TEDI_ID} />
			</QueryClientProvider>,
		),
	);
	return host;
}

async function waitForSummary(host: HTMLElement, text: string) {
	await vi.waitFor(async () => {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(host.textContent).toContain(text);
	});
}

it("shows the 24h decision count and the last tool call for this tedi", async () => {
	mocks.list.mockResolvedValue({
		data: [
			{
				tediId: TEDI_ID,
				delegationProfile: { activeRole: null },
				pulse: {
					lastRationale: null,
					lastFactLearned: null,
					lastToolCall: {
						toolName: "gmail_send",
						success: false,
						createdAt: NOW,
					},
					decisionsLast24h: 7,
					factsLearnedLast24h: 2,
				},
				objectives: [
					{ id: "o1", status: "active", gateConfig: null },
					{ id: "o2", status: "completed", gateConfig: null },
				],
				growthMetrics: null,
				crons: [],
				recentRationales: [],
				muscleCount: 0,
				completedObjectives: 3,
				approvalFatigueSignal: null,
			},
		],
	});
	const host = await renderOverview();
	await waitForSummary(host, "Decisions in the last 24 hours7");
	expect(mocks.list).toHaveBeenCalledWith(
		{ tediIds: [TEDI_ID] },
		expect.anything(),
	);
	expect(host.textContent).toContain("gmail_send failed");
	expect(host.textContent).toContain("1 open, 3 completed");
	expect(host.textContent).not.toContain("No activity summary");
});

it("says there is no summary when the API returns an empty array", async () => {
	mocks.list.mockResolvedValue({ data: [] });
	const host = await renderOverview();
	await waitForSummary(host, "No activity summary for this tedi right now.");
});
