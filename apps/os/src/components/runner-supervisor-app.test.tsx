import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { dispatcherHealthQueryOptions } from "@/lib/os-query-options";
import { TooltipProvider } from "./kumo/tooltip";
import { RunnerSupervisorApp } from "./runner-supervisor-app";

vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	osSupervisorStream: async function* () {
		yield "heartbeat";
	},
}));

it("keeps a machine visible as its latest report ages from online to offline", async () => {
	vi.useFakeTimers();
	const reportedAt = "2026-07-14T10:00:00.000Z";
	vi.setSystemTime(new Date(reportedAt));
	const report: DispatcherHealthReport = {
		reporterId: "mac",
		executor: "codex",
		lane: "primary",
		machineName: "Build Mac",
		reportedAt,
		observedAt: reportedAt,
		running: true,
		lastAdmissionAt: null,
		topReason: null,
		ageSeconds: 0,
		staleAfterSeconds: 300,
		stale: false,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
		reportedAt,
		data: [
			{
				...report,
				lane: "old",
				reportedAt: "2026-07-14T09:00:00.000Z",
				ageSeconds: 3600,
				stale: true,
			},
			report,
		],
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	const table = () => container.querySelector('table[aria-label="Machines"]');
	const firstCell = () => table()?.querySelector("tbody tr td");
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TooltipProvider>
						<RunnerSupervisorApp dailyGoal={7} />
					</TooltipProvider>
				</QueryClientProvider>,
			),
		);
		expect(table()?.querySelector("th")?.textContent).toBe("Status");
		expect(firstCell()?.textContent).toContain("Online");
		expect(firstCell()?.nextElementSibling?.textContent).toContain("Build Mac");

		await act(async () => vi.advanceTimersByTimeAsync(120_000));
		expect(firstCell()?.textContent).toContain("Stale");

		await act(async () => vi.advanceTimersByTimeAsync(185_000));
		expect(firstCell()?.textContent).toContain("Offline");
		expect(table()?.querySelectorAll("tbody tr")).toHaveLength(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.useRealTimers();
	}
});
