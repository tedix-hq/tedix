import type { DbClient } from "@tedix/db/client";
import { expect, it, vi } from "vite-plus/test";
import { collectHealthConditions } from "./health-digest-conditions";

vi.mock("@tedix/db/queries/tedi-usage-spend", () => ({
	getCostLedgerFreshness: async () => ({
		count24h: 1,
		count30d: 1,
		maxSnapshotAt: "invalid",
	}),
	getRuntimeLedgerFreshness: async () => ({
		count1h: 1,
		count24h: 100,
		count7d: 101,
		maxCreatedAt: "invalid",
	}),
}));
vi.mock("@tedix/db/queries/workstation-readiness", () => ({
	WORKSTATION_LEASE_IDLE_EXPIRY_HOURS: 6,
	countStaleWorkstationLeases: async () => ({
		stale: 1,
		oldestUpdatedAt: null,
	}),
}));
vi.mock("@tedix/db/queries/billing/health", () => ({
	getBillingSettlementHealth: async () => ({
		unsettledReservedSuccessCount: 0,
		oldestUnsettledAt: null,
		latestSettledAt: null,
		quarantined24h: 0,
	}),
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness", () => ({
	findDarkCognitiveCrons: async () => [],
	findDarkCognitiveCronsFromLedger: () => [],
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness-governance", () => ({
	getEnabledGovernedLearningCronNamesByTedi: async () => new Map(),
}));
vi.mock("@tedix/db/queries/flywheel/cron-darkness-ledger", () => ({
	getFleetLatestCronExecutions: async () => [],
}));
vi.mock("@tedix/db/queries/catalog/catalog-scan-backlog", () => ({
	getCatalogScanBacklogSummary: async () => ({
		totalEnabledMcp: 1,
		dueNow: 0,
		staleOver7d: 0,
	}),
}));
vi.mock("@tedix/db/queries/workflow-runs", () => ({
	getLatestWorkflowRunRecordsByTypes: async () => [
		{
			status: "running",
			startedAt: "invalid",
			completedAt: null,
			workflowId: "scan-1",
			output: null,
		},
	],
}));

it("reports invalid timestamp evidence for active health probes", async () => {
	const conditions = await collectHealthConditions(
		{} as DbClient,
		Date.parse("2026-12-18T08:00:00.000Z"),
	);

	for (const key of [
		"mcp-scan-dark",
		"cost-ledger-dark",
		"runtime-ledger-dark",
		"workstation-lease-reclamation-dark",
	]) {
		expect(conditions.find((condition) => condition.key === key)).toMatchObject(
			{
				detail: expect.stringContaining("invalid timestamp"),
			},
		);
	}
});
