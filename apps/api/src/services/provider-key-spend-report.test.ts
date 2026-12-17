import { providerKeySpendResultSchema } from "@tedix/api-contract/schemas/runner-provider-io";
import type { DbClient } from "@tedix/db/client";
import { listProviderConnectionChecks } from "@tedix/db/queries/provider-connection-checks";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { readRunnerUsage } from "@tedix/db/queries/work-items/work-cost-queries";
import { expect, it, vi } from "vite-plus/test";
import { readProviderKeySpendReport } from "./provider-key-spend-report";

vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	listProviderConnectionChecks: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-cost-queries", () => ({
	readRunnerUsage: vi.fn(),
}));

it("returns finished sections before the MCP deadline and resumes the missing runner section", async () => {
	vi.useFakeTimers();
	try {
		const db = {} as DbClient;
		const checks = [
			{
				providerId: "key/anthropic",
				ok: true,
				checkedAt: "2026-12-17T10:00:00Z",
			},
		];
		vi.mocked(listProviderConnectionChecks).mockResolvedValue(checks);
		vi.mocked(getOrganizationProviders).mockResolvedValue({});
		vi.mocked(readRunnerUsage).mockImplementationOnce(
			() => new Promise(() => {}),
		);

		const pending = readProviderKeySpendReport(db, "org", {});
		await vi.advanceTimersByTimeAsync(9_000);
		const partial = providerKeySpendResultSchema.parse(await pending);
		expect(partial).toMatchObject({
			checks,
			runnerBedrock: null,
			continuation: [{ section: "runner" }],
		});

		vi.mocked(readRunnerUsage).mockResolvedValue({
			groups: [
				{
					bucket: "2026-12-17",
					model: "amazon-bedrock/m",
					runs: 2,
					costUsd: null,
					input: 20,
					output: 10,
					harness: "opencode",
					basis: null,
					unpricedReason: "no_metered_cost",
					creditBackedCostUsd: null,
					cached: null,
					cacheEligibleInput: null,
				},
			],
			unpriced: [],
			unpricedNextCursor: undefined,
			projects: [],
			planMovement: [],
		});
		const resumed = providerKeySpendResultSchema.parse(
			await readProviderKeySpendReport(db, "org", partial.continuation![0]!),
		);
		expect(resumed.runnerBedrock).toMatchObject({
			calls: 2,
			unpricedCalls: 2,
			tokens: 30,
		});
		expect(resumed.continuation).toBeUndefined();
		expect(listProviderConnectionChecks).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});
