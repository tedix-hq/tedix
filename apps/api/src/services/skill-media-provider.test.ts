import { DatabaseSync } from "node:sqlite";
import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { DbClient } from "@tedix/db/client";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	providerKeySpendAttribution,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getProviderSpendWindowTotals } from "@tedix/db/queries/tedi-usage";
import { providerExecutionAttempts } from "@tedix/db/schema/provider-executions";
import { tediCallCosts } from "@tedix/db/schema/tedi-usage";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	admitSkillMediaProvider,
	recordSkillMediaKeyUsage,
} from "./skill-media-provider";

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	policy: vi.fn(),
	spend: vi.fn(),
	secret: vi.fn(),
	audit: vi.fn(),
	estimate: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: async () => ({
		providers: mocks.providers(),
		...mocks.policy(),
	}),
}));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => {
	const actual =
		await original<
			typeof import("@tedix/db/queries/billing/provider-key-spend")
		>();
	// Admission tests stub the spend; the ledger test reads the real rows.
	return {
		...actual,
		sumProviderKeySpend: (
			...args: Parameters<typeof actual.sumProviderKeySpend>
		) =>
			mocks.spend.getMockImplementation()
				? mocks.spend(...args)
				: actual.sumProviderKeySpend(...args),
	};
});
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async (_key: string, _org: string, value: string) => {
		if (value === "corrupt") throw new Error("decrypt failed");
		return value;
	},
}));
vi.mock("@tedix/db/queries/audit", () => ({ insertAuditEvent: mocks.audit }));
vi.mock("./models-dev-catalog", () => ({
	estimateModelsDevCost: mocks.estimate,
}));

const googleKey = (
	id: string,
	extra: Partial<RunnerProviders[string]> = {},
) => ({
	[id]: {
		name: `Google (${id})`,
		kind: "api_key" as const,
		enabled: true,
		billing: "Your own key",
		apiKey: { vendor: "google" as const, secretRef: "PROVIDER_GOOGLE_KEY" },
		chatProviders: ["google" as const],
		efforts: [],
		models: {},
		...extra,
	},
});

const admit = (pin?: string) =>
	admitSkillMediaProvider(
		{} as DbClient,
		"master",
		{ organizationId: "org-1", model: "veo-3.1-generate-001", pin },
		Date.parse("2026-12-14T12:00:00Z"),
	);

describe("admitSkillMediaProvider", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.spend.mockReset();
		mocks.policy.mockReturnValue({});
		mocks.providers.mockReturnValue(platformRunnerPolicy.providers);
		mocks.secret.mockResolvedValue({ encryptedValue: "own-google-key-value" });
		mocks.spend.mockResolvedValue({ costUsd: 0, calls: 0 });
	});

	it("pays with the organization's Google key, else with Tedix's Vertex project", async () => {
		mocks.providers.mockReturnValue({
			...platformRunnerPolicy.providers,
			...googleKey("key/google"),
		});
		expect(await admit()).toEqual({
			allowed: true,
			payer: "tenant",
			providerKeyId: "key/google",
			apiKey: "own-google-key-value",
		});
		mocks.providers.mockReturnValue(platformRunnerPolicy.providers);
		expect(await admit()).toEqual({ allowed: true, payer: "tedix" });
		mocks.policy.mockReturnValue({ tedixCredits: "off" });
		expect(await admit()).toMatchObject({
			allowed: false,
			code: "tedix_credits_off",
		});
	});

	it("stops at a key's spend limit unless the organization allowed fallback to Tedix", async () => {
		mocks.providers.mockReturnValue({
			...platformRunnerPolicy.providers,
			...googleKey("key/google", { monthlySpendLimitUsd: 1 }),
		});
		mocks.spend.mockResolvedValue({ costUsd: 1.5, calls: 3 });
		expect(await admit()).toMatchObject({
			allowed: false,
			code: "provider_spend_limit_reached",
		});
		mocks.policy.mockReturnValue({ providerFallback: "tedix_included" });
		expect(await admit()).toEqual({ allowed: true, payer: "tedix" });
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "provider.transition",
				metadata: expect.objectContaining({
					fromProvider: "key/google",
					toPayer: "tedix",
				}),
			}),
		);
	});

	it("moves to the next Google key when a saved key cannot be decrypted", async () => {
		mocks.providers.mockReturnValue({
			...platformRunnerPolicy.providers,
			...googleKey("key/google", {
				apiKey: { vendor: "google", secretRef: "PROVIDER_GOOGLE_CORRUPT" },
			}),
			...googleKey("key/google-2"),
		});
		mocks.secret.mockImplementation(async (_db, _org, ref: string) => ({
			encryptedValue:
				ref === "PROVIDER_GOOGLE_CORRUPT" ? "corrupt" : "own-google-key-value",
		}));
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await admit()).toEqual({
			allowed: true,
			payer: "tenant",
			providerKeyId: "key/google-2",
			apiKey: "own-google-key-value",
		});
	});

	it("keeps a poll on the key its operation started on, even past the key's limit", async () => {
		mocks.providers.mockReturnValue({
			...platformRunnerPolicy.providers,
			...googleKey("key/google"),
			...googleKey("key/google-2", { monthlySpendLimitUsd: 1 }),
		});
		mocks.spend.mockResolvedValue({ costUsd: 5, calls: 9 });
		expect(await admit("key/google-2")).toMatchObject({
			payer: "tenant",
			providerKeyId: "key/google-2",
		});
		expect(mocks.spend).not.toHaveBeenCalled();
		// A key removed since the submit never hands the operation to another payer.
		expect(await admit("key/google-3")).toMatchObject({
			allowed: false,
			code: "provider_key_unavailable",
		});
	});
});

describe("recordSkillMediaKeyUsage", () => {
	it("counts an own-key skill call against that key and never against the platform Vertex budget", async () => {
		mocks.spend.mockReset();
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF");
		for (const table of [tediCallCosts, providerExecutionAttempts])
			sqlite.exec(schemaDdl(table));
		const db = createDbQueryClient(
			createD1Facade(sqlite),
		) as unknown as DbClient;
		mocks.estimate.mockResolvedValue({
			costUsd: 0.42,
			rateVersionId: "models-dev:v1",
		});
		const points: unknown[] = [];
		await recordSkillMediaKeyUsage(
			db,
			{ writeDataPoint: (point: unknown) => points.push(point) } as never,
			{
				organizationId: "org-1",
				providerKeyId: "key/google-2",
				model: "gemini-2.5-pro",
				tediId: "tedi-1",
				runId: "run-1",
				workItemId: "work-1",
				success: true,
				callDurationMs: 900,
				tokens: { inputTokens: 1000, outputTokens: 200 },
			},
			Date.parse("2026-12-14T12:00:00Z"),
		);
		const [row] = await db.select().from(tediCallCosts);
		expect(row).toMatchObject({
			orgId: "org-1",
			tediId: "tedi-1",
			runId: "run-1",
			workItemId: "work-1",
			provider: "google-ai-studio",
			model: "gemini-2.5-pro",
			estimatedCostUsd: 0.42,
			executionId: null,
		});
		expect(points).toHaveLength(1);
		const spend = (id: string) =>
			sumProviderKeySpend(db, {
				organizationId: "org-1",
				since: "2026-12-01T00:00:00.000Z",
				...providerKeySpendAttribution({}, id, {
					vendor: "google",
					secretRef: "PROVIDER_GOOGLE_KEY",
				}),
			});
		expect(await spend("key/google-2")).toEqual({ costUsd: 0.42, calls: 1 });
		expect(await spend("key/google")).toEqual({ costUsd: 0, calls: 0 });
		expect(
			await getProviderSpendWindowTotals(db, {
				provider: "google-vertex",
				since: "2026-12-14T00:00:00.000Z",
			}),
		).toMatchObject({ callCount: 0 });
	});
});
