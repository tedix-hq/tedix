import { providerKeySpendResultSchema } from "@tedix/api-contract/schemas/runner-provider-io";
import type { DbClient } from "@tedix/db/client";
import { readProviderKeyLedger } from "@tedix/db/queries/billing/provider-key-spend";
import { listProviderConnectionChecks } from "@tedix/db/queries/provider-connection-checks";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { readRunnerUsage } from "@tedix/db/queries/work-items/runner-usage";
import { expect, it, vi } from "vite-plus/test";
import { readProviderKeySpendReport } from "./provider-key-spend-report";

vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	listProviderConnectionChecks: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/runner-usage", () => ({
	readRunnerUsage: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/billing/provider-key-spend",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/billing/provider-key-spend")
		>()),
		readProviderKeyLedger: vi.fn(),
	}),
);

it("returns finished sections before the MCP deadline and resumes the missing runner section", async () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-12-18T12:00:00.000Z"));
		const db = {} as DbClient;
		const checks = [
			{
				providerId: "key/anthropic",
				ok: true,
				checkedAt: "2026-12-17T10:00:00Z",
			},
		];
		vi.mocked(listProviderConnectionChecks).mockImplementation(
			() => new Promise((resolve) => setTimeout(() => resolve(checks), 2_000)),
		);
		vi.mocked(getOrganizationProviders).mockResolvedValue({
			"gateway/acme": {
				name: "Acme",
				kind: "gateway",
				enabled: true,
				billing: "Own key",
				models: {},
			},
		});
		vi.mocked(readProviderKeyLedger).mockImplementation(
			() =>
				new Promise((resolve) =>
					setTimeout(
						() =>
							resolve({
								usage: [
									{
										day: "2026-12-17",
										model: "test",
										costUsd: 7,
										calls: 2,
										tokens: 10,
									},
								],
								lastSuccessAt: null,
								lastErrorAt: null,
								lastErrorModel: null,
								unpricedCalls: 1,
							}),
						8_000,
					),
				),
		);
		vi.mocked(readRunnerUsage).mockImplementation(() => new Promise(() => {}));

		const pending = readProviderKeySpendReport(db, "org", {});
		await vi.advanceTimersByTimeAsync(9_000);
		const partial = providerKeySpendResultSchema.parse(await pending);
		expect(partial).toMatchObject({
			checks,
			providers: [
				{ providerId: "gateway/acme", costUsd: 7, calls: 2, unpricedCalls: 1 },
			],
			runnerBedrock: null,
			continuation: [{ section: "runner" }],
		});

		const asOf = "2026-12-18T12:00:00.000Z";
		expect(readProviderKeyLedger).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ since: "2026-12-01T00:00:00.000Z" }),
			{ until: asOf, deadline: Date.parse(asOf) + 9_000 },
		);
		vi.setSystemTime(new Date(asOf));
		const runnerPending = readProviderKeySpendReport(
			db,
			"org",
			partial.continuation![0]!,
		);
		await vi.advanceTimersByTimeAsync(9_000);
		const timedOut = providerKeySpendResultSchema.parse(await runnerPending);
		expect(timedOut.runnerBedrock).toBeNull();
		expect(timedOut.continuation).toEqual([
			{
				section: "runner",
				runnerRange: { from: "2026-12-18T00:00:00.000Z", to: asOf, asOf },
			},
			{
				section: "runner",
				runnerRange: {
					from: "2026-12-17T12:00:00.000Z",
					to: "2026-12-18T00:00:00.000Z",
					asOf,
				},
			},
			{
				section: "runner",
				runnerRange: {
					from: "2026-12-01T00:00:00.000Z",
					to: "2026-12-17T12:00:00.000Z",
					asOf,
				},
			},
		]);

		vi.mocked(readRunnerUsage).mockResolvedValue({
			groups: [
				{
					bucket: "2026-12-18",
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
		vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
		const resumed = providerKeySpendResultSchema.parse(
			await readProviderKeySpendReport(db, "org", timedOut.continuation![0]!),
		);
		expect(resumed.runnerBedrock).toMatchObject({
			calls: 2,
			unpricedCalls: 2,
			tokens: 30,
		});
		expect(resumed.runnerRange).toEqual(timedOut.continuation![0]!.runnerRange);
		expect(readRunnerUsage).toHaveBeenLastCalledWith(
			db,
			expect.objectContaining({
				from: "2026-12-01T00:00:00.000Z",
				to: asOf,
				bedrockWindow: resumed.runnerRange,
			}),
		);
		expect(resumed.continuation).toBeUndefined();
		expect(listProviderConnectionChecks).toHaveBeenCalledTimes(1);
	} finally {
		vi.useRealTimers();
	}
});
