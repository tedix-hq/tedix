import { expect, it, vi } from "vite-plus/test";
import { runCostAnomalyCheck } from "./cost-anomaly";

const mocks = vi.hoisted(() => ({
	listOrganizations: vi.fn(),
	getDailySpendRate: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	listOrganizations: mocks.listOrganizations,
}));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	getTedisByOrganization: async (_db: unknown, orgId: string) => [
		{ id: `tedi-${orgId}`, status: "active" },
	],
}));
vi.mock("@tedix/db/queries/tedi-usage-spend", () => ({
	getDailySpendRate: mocks.getDailySpendRate,
}));
vi.mock("@tedix/db/queries/billing/provider-unit-spend", () => ({
	getDailyProviderUnitSpend: async () => ({ anomalyScore: 0 }),
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	getProviderSpendWindowTotals: async () => ({ knownCostUsd: 0, callCount: 0 }),
}));

it("checks tedis in all 51 active organizations, including the oldest", async () => {
	const organizations = Array.from({ length: 51 }, (_, index) => ({
		id: `org-${index + 1}`,
	}));
	mocks.listOrganizations.mockImplementation(
		async (_db, { limit = 50, offset = 0 } = {}) =>
			organizations.slice(offset, offset + limit),
	);
	mocks.getDailySpendRate.mockResolvedValue({ anomaly_score: 0 });

	await runCostAnomalyCheck({} as CloudflareEnv, "test-run");

	expect(
		mocks.getDailySpendRate.mock.calls.map(([, tediId]) => tediId),
	).toEqual([null, ...organizations.map(({ id }) => `tedi-${id}`)]);
});
