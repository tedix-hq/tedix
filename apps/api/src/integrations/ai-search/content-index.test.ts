vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: vi.fn(async () => ({ organizationId: "org_lark" })),
}));
vi.mock("../../services/runtime-entitlement-admission", () => ({
	authorizeRuntimeInference: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: vi.fn(async (_db, [id]: string[]) => [
		{
			id,
			organizationId: "org_lark",
			provider: "workers-ai",
			requestModel: "@cf/qwen/qwen3-vl-embedding-2b",
			billingReservationId: "hold-1",
		},
	]),
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: vi.fn(async (_db, rows) => rows),
}));
vi.mock("../../services/provider-model-pricing", () => ({
	createProviderUsagePricer: () => async () => ({
		costUsd: 0.0001,
		rateVersionId: "rate-1",
		reason: null,
	}),
}));
vi.mock("@tedix/db/queries/content-sources", () => ({
	upsertContentSourceDocument: vi.fn(async (_db, input) => ({
		...input,
		id: input.id,
	})),
	updateContentSourceDocumentProjection: vi.fn(async () => undefined),
}));
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { DataResidencyError } from "../../services/data-residency";
import { authorizeRuntimeInference } from "../../services/runtime-entitlement-admission";
import { indexContentDocument } from "./content-index";
import { searchContent } from "./content-search";

const APP_ID = "5eed0040-0000-4000-8000-000000000040";
const EXECUTION_ID = "5eed0040-0000-4000-8000-0000000000e1";

function admitted(extra: Record<string, unknown> = {}) {
	return {
		allowed: true as const,
		settlementMode: "managed" as const,
		attributionVersion: 3 as const,
		executionId: EXECUTION_ID,
		sendBefore: new Date(Date.now() + 60_000).toISOString(),
		reservationId: "hold-1",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		estimatedCredits: 1,
		...extra,
	};
}

function environment() {
	const upload = vi.fn(async () => ({ id: "item-1", status: "completed" }));
	const search = vi.fn(async () => ({ chunks: [], search_query: "guide" }));
	const instance = {
		info: vi.fn(async () => ({
			custom_metadata: [
				"canonicalUrl",
				"sourceRevision",
				"visibility",
				"objectKey",
				"digest",
			].map((field_name) => ({ field_name })),
			indexing_options: { use_ocr: true },
			embedding_model: "@cf/qwen/qwen3-vl-embedding-2b",
		})),
		update: vi.fn(),
		search,
		items: { upload },
	};
	const put = vi.fn();
	const get = vi.fn(() => instance);
	return {
		env: {
			DB: {} as never,
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			AI_GATEWAY_ACCOUNT_ID: "tedix-account",
			CONTENT_CMS_BUCKET: { put } as never,
			CONTENT_AI_SEARCH: { get } as never,
		},
		put,
		get,
		upload,
		search,
	};
}

const document = {
	appId: APP_ID,
	appSlug: "guide",
	canonicalUrl: "https://example.com/guide",
	title: "Guide",
	contentType: "docs",
	visibility: "public" as const,
	markdown: "# Guide",
};
const search = (env: ReturnType<typeof environment>["env"]) =>
	searchContent(env, "guide", {
		appId: APP_ID,
		organizationId: "org_lark",
		db: {} as never,
		resolveDocuments: async () => new Map(),
	});

beforeEach(() => {
	vi.mocked(authorizeRuntimeInference).mockReset();
	vi.mocked(insertCallCosts).mockClear();
});

describe("tenant content AI Search admission", () => {
	it("indexes and queries for an allowed organization and bills it", async () => {
		vi.mocked(authorizeRuntimeInference).mockResolvedValue(admitted());
		const service = environment();

		await indexContentDocument({} as never, service.env, document);
		const result = await search(service.env);

		expect(result.success).toBe(true);
		expect(service.upload).toHaveBeenCalledOnce();
		expect(service.search).toHaveBeenCalledOnce();
		const requests = vi
			.mocked(authorizeRuntimeInference)
			.mock.calls.map(([call]) => call.request);
		expect(requests.map((request) => request.metadata?.source)).toEqual([
			"content_index",
			"content_search",
		]);
		for (const request of requests) {
			expect(request.organizationId).toBe("org_lark");
			expect(request.execution).toMatchObject({
				provider: "workers-ai",
				requestModel: "@cf/qwen/qwen3-vl-embedding-2b",
				gatewayAccountId: "tedix-account",
			});
		}
		const rows = vi.mocked(insertCallCosts).mock.calls.flatMap(([, r]) => r);
		expect(rows).toHaveLength(2);
		for (const row of rows)
			expect(row).toMatchObject({
				orgId: "org_lark",
				executionId: EXECUTION_ID,
				billingReservationId: "hold-1",
				provider: "workers-ai",
				dataQuality: "ok",
			});
	});

	it("sends nothing for a restricted organization", async () => {
		vi.mocked(authorizeRuntimeInference).mockRejectedValue(
			new DataResidencyError(
				"EU_PROVIDER_ROUTE_REQUIRED",
				"This model route is not verified for EU processing.",
			),
		);
		const service = environment();

		for (const input of [
			document,
			{
				...document,
				markdown: undefined,
				nativeFile: {
					name: "scan.png",
					mediaType: "image/png" as const,
					content: new ArrayBuffer(4),
				},
			},
		])
			await expect(
				indexContentDocument({} as never, service.env, input),
			).rejects.toMatchObject({ code: "EU_PROVIDER_ROUTE_REQUIRED" });
		const result = await search(service.env);

		expect(result).toMatchObject({ success: false, sources: [] });
		expect(result.error).toContain("EU_PROVIDER_ROUTE_REQUIRED");
		expect(service.put).not.toHaveBeenCalled();
		expect(service.get).not.toHaveBeenCalled();
		expect(insertCallCosts).not.toHaveBeenCalled();
	});

	it("refuses rather than bill Tedix when Providers send Workers AI to an own key", async () => {
		vi.mocked(authorizeRuntimeInference).mockResolvedValue(
			admitted({
				reservationId: null,
				expiresAt: null,
				estimatedCredits: null,
				tenantPaid: true,
				providerKeyId: "workers-ai-own",
				providerApiKey: "own-cloudflare-token",
				providerExecution: {
					provider: "workers-ai",
					requestModel: "@cf/qwen/qwen3-vl-embedding-2b",
					gatewayAccountId: null,
					gatewayId: null,
					transportKind: "direct-https",
					apiKind: "workers-ai-chat",
					providerResource: "lark0account",
					providerOrigin: "https://api.cloudflare.com",
					deployment: null,
				},
			}),
		);
		const service = environment();

		await expect(
			indexContentDocument({} as never, service.env, document),
		).rejects.toMatchObject({ code: "TEDIX_ACCOUNT_ROUTE_ONLY" });
		expect((await search(service.env)).success).toBe(false);
		expect(service.put).not.toHaveBeenCalled();
		expect(service.get).not.toHaveBeenCalled();
	});
});
