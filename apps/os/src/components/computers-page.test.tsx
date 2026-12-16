import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import type { WorkAttemptProjection } from "@/lib/work-runners";
import { attemptOutcomeBadge } from "./computers-badges";
import { ComputersPage } from "./computers-page";

it("flags a computer after a policy change until its dispatcher reports the new revision", async () => {
	const now = new Date().toISOString();
	const report: DispatcherHealthReport = {
		reporterId: "build-mac",
		machineName: "Build Mac",
		executor: "codex",
		lane: "primary",
		running: true,
		observedAt: now,
		reportedAt: now,
		lastAdmissionAt: null,
		topReason: null,
		ageSeconds: 0,
		staleAfterSeconds: 300,
		stale: false,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	const updateHealth = (
		appliedRoutingRevision: number,
		currentRoutingRevision: number,
	) =>
		client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
			reportedAt: now,
			currentRoutingRevision,
			data: [
				{
					...report,
					duty: {
						id: "primary",
						kind: "service",
						state: "running",
						observedAt: now,
						lastRunAt: null,
						lastExitAt: null,
						lastExitCode: null,
						lastExecutor: null,
						restartsLastHour: 0,
						retryAt: null,
						lastProblem: null,
						appliedRoutingRevision,
					},
				},
				{ ...report, reporterId: "legacy-mac", machineName: "Legacy Mac" },
			],
		});
	updateHealth(0, 0);

	const container = document.createElement("div");
	const root = createRoot(container);
	const machine = (id: string) =>
		container.querySelector(`[data-computer="${id}"]`)?.textContent;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ComputersPage />
				</QueryClientProvider>,
			),
		);
		expect(machine("build-mac")).toContain("Routing revision 0");
		expect(machine("build-mac")).not.toContain("Routing out of date");

		await act(async () => {
			updateHealth(0, 1);
		});
		await vi.waitFor(() =>
			expect(machine("build-mac")).toContain(
				"Routing out of date · current revision 1",
			),
		);
		expect(machine("legacy-mac")).toContain("Legacy Mac");
		expect(machine("legacy-mac")).not.toContain("Routing revision");
		expect(machine("legacy-mac")).not.toContain("Routing out of date");

		await act(async () => {
			updateHealth(1, 1);
		});
		await vi.waitFor(() =>
			expect(machine("build-mac")).toContain("Routing revision 1"),
		);
		expect(machine("build-mac")).not.toContain("Routing out of date");
	} finally {
		await act(async () => root.unmount());
		client.clear();
	}
});

it("shows plain-word labels for run states, including unmapped ones", () => {
	const badge = (runtimeState: string) =>
		attemptOutcomeBadge({
			outcome: null,
			runtimeState,
		} as WorkAttemptProjection["attempt"]).label;
	expect(badge("queued")).toBe("Queued");
	expect(badge("retrying")).toBe("Retrying");
	expect(badge("timed_out")).toBe("Timed out");
	expect(badge("paused")).toBe("Paused");
});
