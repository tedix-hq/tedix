import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { dispatcherHealth: { listRunnerThroughput: mocks.list } },
}));
import { RunnerThroughputPanel } from "./runner-throughput-panel";

async function mount(machines: { name: string; lastSeen: string }[]) {
	const node = document.createElement("div");
	document.body.appendChild(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		createRoot(node).render(
			<QueryClientProvider client={client}>
				<RunnerThroughputPanel machines={machines} />
			</QueryClientProvider>,
		),
	);
	await act(async () => {});
	return node;
}

describe("RunnerThroughputPanel", () => {
	it("sums admissions and landed commits per machine from the endpoint", async () => {
		const hour = (admitted: number, succeeded: number) => ({
			hourStartedAt: "2026-12-10T08:00:00.000Z",
			awakeSeconds: 0,
			events: { admitted },
			outcomes: { succeeded, landed_unverified: 1 },
			workTypes: {},
			skipReasons: {},
			deferralReasons: {},
			routes: {},
		});
		mocks.list.mockResolvedValue({
			machineName: "mac-a",
			hours: [hour(2, 1), hour(4, 2)],
		});
		const node = await mount([
			{ name: "mac-a", lastSeen: "2026-12-10T09:00:00.000Z" },
		]);
		expect(mocks.list).toHaveBeenCalledWith(
			{ machineName: "mac-a", hours: 12 },
			expect.anything(),
		);
		await vi.waitFor(() => {
			const cells = [...node.querySelectorAll("tbody td")].map(
				(c) => c.textContent ?? "",
			);
			expect(cells[0]).toContain("mac-a");
			expect(cells[1]).toMatch(/12 h6$/);
			expect(cells[2]).toMatch(/12 h5$/);
		});
	});

	it("shows an empty state when no machine reports", async () => {
		const node = await mount([]);
		expect(node.textContent).toContain("No runner throughput reported.");
	});
});
