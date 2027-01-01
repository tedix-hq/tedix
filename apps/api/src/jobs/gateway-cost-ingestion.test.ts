import { sha256Hex } from "@tedix/worker-kit/crypto";
import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import type { DbClient } from "@tedix/db/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import type { findProviderModelRates } from "@tedix/db/queries/billing/provider-model-rates";
import { getGatewayLogIngestionCursor } from "@tedix/db/queries/gateway-log-ingestion";
import {
	getExistingGatewayLogIds,
	insertCallCosts,
} from "@tedix/db/queries/tedi-usage";
import { gatewayLogIngestionCursors } from "@tedix/db/schema-pg/tables/platform";
import { tediCallCosts } from "@tedix/db/schema-pg/tables/tedis";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
import type { AiGatewayLogRow } from "./gateway-log-client";
import { demoteUnknownAttribution } from "./gateway-cost-attribution";
import { ingestGatewayLogCosts } from "./gateway-cost-ingestion";
import { mapRowToCallCost, pricingUsage } from "./gateway-provider-call-cost";
import {
	matchesGatewayExecution,
	matchesAuthenticatedGatewayExecution,
} from "./gateway-execution-match";

const lookupExecutions = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
const lookupRates = vi.hoisted(() =>
	vi.fn<
		(input: Parameters<typeof findProviderModelRates>[1]) => Promise<unknown[]>
	>(async () => []),
);
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getGatewayCostExecutionsByIds: lookupExecutions,
}));
vi.mock("@tedix/db/queries/billing/provider-usage-prices", () => ({
	createProviderModelRateLookup: () => lookupRates,
}));
vi.mock("@tedix/db/queries/gateway-log-ingestion", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/gateway-log-ingestion")
	>()),
	loadKnownGatewayAttributionIds: async () => ({
		organizationIds: ["org-1"],
		tediIds: ["tedi-1"],
	}),
}));

function row(overrides: Partial<AiGatewayLogRow> = {}): AiGatewayLogRow {
	return {
		id: "01ROW000000000000000000000",
		created_at: "2026-07-04T00:00:00.000Z",
		provider: "azure-openai",
		model: "gpt-5.6-terra",
		success: true,
		cached: false,
		cost: 0,
		tokens_in: 100,
		tokens_out: 50,
		usage_metadata: null,
		metadata: null,
		...overrides,
	};
}

const execution = {
	id: "execution-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	source: "observer",
	runId: "run-1",
	workItemId: "work-1",
	traceId: null,
	idempotencyKey: "admission-1",
	settlementMode: "managed",
	billingReservationId: "reservation-1",
	provider: "azure-openai",
	requestModel: "custom-terra",
	gatewayAccountId: "account-1",
	gatewayId: "example-gateway",
	transportKind: "gateway-https",
	apiKind: "azure-responses",
	providerResource: "tedix-resource",
	providerOrigin: "https://tedix-resource.openai.azure.com",
	deployment: "custom-terra",
	deploymentScope: "scope",
	authorizedAt: "2026-09-20T00:00:00.000Z",
	sendBefore: "2026-09-20T00:10:00.000Z",
	policy: null,
	policyHash: null,
	providerKeyId: null,
	embeddedAttribution: null,
} as const;
const validLog = (overrides: Partial<AiGatewayLogRow> = {}) =>
	row({
		created_at: "2026-09-20T00:01:00.000Z",
		path: "tedix-resource/openai/v1/responses",
		model: "openai/custom-terra",
		metadata: {
			orgId: "org-1",
			tediId: "tedi-1",
			attribution: encodeAiGatewayAttribution({
				executionId: execution.id,
				billingReservationId: execution.billingReservationId,
				runId: execution.runId,
				workItemId: execution.workItemId,
			}),
		},
		...overrides,
	});
describe("gateway cost and immutable token identity", () => {
	it.each([null, Infinity, -1])(
		"holds missing or invalid native charge %s",
		(cost) =>
			expect(
				mapRowToCallCost(
					row({ provider: "workers-ai", cost }),
					"example-gateway",
				).estimatedCostUsd,
			).toBeNull(),
	);
	it("does not reprice Azure or accept token metadata without a receipt", () => {
		expect(
			mapRowToCallCost(
				row({
					cost: 12,
					metadata: {
						orgId: "org-1",
						tediId: "tedi-1",
						usage: JSON.stringify({ k: "voice_tts", u: "characters", q: 40 }),
					},
				}),
				"example-gateway",
			),
		).toMatchObject({
			orgId: null,
			tediId: null,
			usageKind: null,
			estimatedCostUsd: null,
			rawReportedCostUsd: 12,
			costBasis: "unknown",
		});
	});
	it("keeps governed zero and derives classification only from the receipt", () => {
		const log = validLog();
		log.metadata = {
			...log.metadata,
			source: "forged",
			channel: "kernel",
			surface: "kernel",
		};
		expect(
			mapRowToCallCost(log, "example-gateway", {
				execution,
				costUsd: 0,
				rateVersionId: "rate-1",
				reason: null,
			}),
		).toMatchObject({
			orgId: "org-1",
			tediId: "tedi-1",
			source: "ai-gateway-log:observer",
			sessionType: "tedi_observer",
			estimatedCostUsd: 0,
			rateVersionId: "rate-1",
			costBasis: "governed_estimate",
		});
	});
	it("prices a rejected call at zero and a lost stream at what the ended call reported", () => {
		const estimate = {
			inputTokens: 900,
			outputTokens: 60,
			cacheReadTokens: 100,
			cacheWriteTokens: 0,
		};
		const empty = { tokens_in: 0, tokens_out: 0 };
		expect(
			pricingUsage(row({ ...empty, success: false }), estimate),
		).toMatchObject({
			usage: { inputTokens: 0, outputTokens: 0 },
			note: "provider_rejected_no_usage",
		});
		expect(pricingUsage(row(empty), estimate)).toMatchObject({
			usage: estimate,
			note: "lost_usage_ended_call_report",
		});
		// A cache hit never reached the provider; reported usage stays as is.
		expect(pricingUsage(row({ ...empty, cached: true }), estimate).note).toBe(
			null,
		);
	});
	it("joins exact Responses deployment evidence, never a slash-tail alias", () => {
		const log = validLog();
		for (const patch of [
			{ model: "openai/gpt-5.6-terra" },
			{ path: "foreign/openai/v1/responses" },
			{ created_at: "2026-09-21T00:00:00Z" },
			{ metadata: { ...log.metadata, orgId: "org-2" } },
		])
			expect(
				matchesGatewayExecution(
					{ ...log, ...patch },
					"example-gateway",
					"account-1",
					execution,
				),
			).toBe(false);
		expect(
			matchesGatewayExecution(log, "example-gateway", "account-2", execution),
		).toBe(false);
	});
});

it("retains spend from unknown tenants without changing valid attribution", () => {
	const cost = mapRowToCallCost(
		row({ provider: "workers-ai", cost: 4 }),
		execution.gatewayId,
	);
	const { rows } = demoteUnknownAttribution(
		[
			{
				...cost,
				orgId: "org-1",
				tediId: "tedi-1",
				sessionType: "tedi_observer",
			},
			{ ...cost, orgId: "unknown-org" },
		],
		new Set(["org-1"]),
		new Set(["tedi-1"]),
	);
	expect(rows).toMatchObject([
		{ orgId: "org-1", tediId: "tedi-1", sessionType: "tedi_observer" },
		{ orgId: null, totalTokens: 150, estimatedCostUsd: 4 },
	]);
});

function stubGatewayLogs(...pages: AiGatewayLogRow[][]) {
	const fetchLogs = vi.fn(async (url: string) => {
		const { pathname, searchParams } = new URL(url);
		if (!pathname.endsWith("/logs"))
			throw new Error("Expected a log list request");
		const page = Number(searchParams.get("page"));
		const [filter] = JSON.parse(searchParams.get("filters") ?? "[]");
		const result = pathname.endsWith(`/${execution.gatewayId}/logs`)
			? (pages[page - 1] ?? []).filter(
					(log) => log.created_at > filter?.value[0],
				)
			: [];
		return Response.json({ success: true, result });
	});
	vi.stubGlobal("fetch", fetchLogs);
	return fetchLogs;
}

describe("provider cost presence and pricing basis", () => {
	it("does not price non-token Azure usage with token rates", () => {
		const mapped = mapRowToCallCost(
			row({
				path: "resource/custom-voice/audio/speech",
				tokens_in: 0,
				tokens_out: 0,
				metadata: {
					usage: JSON.stringify({ k: "voice_tts", u: "characters", q: 42 }),
				},
			}),
			"example-gateway",
		);
		expect(mapped).toMatchObject({
			dataQuality: "quarantined_no_pricing",
			usageQuantity: 42,
		});
	});
});

describe("modern native Auto log correlation", () => {
	it("authenticates exact persisted pool and native /run and prices a failed call at its reported charge", async () => {
		const policy = {
			kind: "auto_router_v1" as const,
			routing: {
				version: 1 as const,
				modality: "text" as const,
				mode: "restricted" as const,
				allowedProviders: ["workers-ai"],
				allowedModels: ["@cf/example/model"],
			},
			finite: null,
		};
		const auto = {
			...execution,
			provider: "workers-ai" as const,
			requestModel: "cloudflare/auto",
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
			policy,
			policyHash: await sha256Hex(JSON.stringify(policy)),
		};
		const native = {
			...validLog(),
			provider: "workers-ai",
			model: "@cf/example/model",
			path: "/run",
			request_type: "run",
			authentication: true,
			success: false,
			cost: 4,
		};
		expect(
			await matchesAuthenticatedGatewayExecution(
				native,
				"example-gateway",
				"account-1",
				auto,
			),
		).toBe(true);
		for (const patch of [
			{ path: "/run?x=1" },
			{ request_type: "chat" },
			{ authentication: false },
			{ model: "openai/example/model" },
			{ model: "@cf/example/other" },
			{ model: "@cf/example/model\n" },
			{ provider: "azure-openai" },
			{ metadata: { ...native.metadata, tediId: "other-tedi" } },
		])
			expect(
				await matchesAuthenticatedGatewayExecution(
					{ ...native, ...patch },
					"example-gateway",
					"account-1",
					auto,
				),
			).toBe(false);
		for (const patch of [
			{ policy: null, policyHash: null },
			{
				policy: {
					...policy,
					routing: {
						...policy.routing,
						allowedModels: [
							...policy.routing.allowedModels,
							"@cf/example/other",
						],
					},
				},
			},
		])
			expect(
				await matchesAuthenticatedGatewayExecution(
					native,
					"example-gateway",
					"account-1",
					{ ...auto, ...patch },
				),
			).toBe(false);
		expect(mapRowToCallCost(native, execution.gatewayId)).toMatchObject({
			estimatedCostUsd: 4,
			costBasis: "gateway_reported",
			dataQuality: "ok",
		});
	});
});

describe("ingestGatewayLogCosts", () => {
	const gatewayId = execution.gatewayId;
	const env = {
		CF_ACCOUNT_ID: execution.gatewayAccountId,
		AI_GATEWAY_LLM_ID: gatewayId,
		CF_AI_GATEWAY_TOKEN: "fictional",
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
	};
	const start = "2026-07-01T00:00:00.000Z";
	const first = row({ id: "log-1", created_at: "2026-07-29T00:00:01.000Z" });
	const second = row({ id: "log-2", created_at: "2026-07-29T00:00:02.000Z" });
	let engine: Awaited<ReturnType<typeof migratedCoreFixture>>["engine"];
	let db: DbClient;
	let coreEnv: typeof env & {
		CORE_STORE: "postgres";
		CORE_DATABASE_URL: string;
	};

	beforeEach(async () => {
		const core = await migratedCoreFixture();
		({ db, engine } = core);
		coreEnv = { ...env, CORE_STORE: "postgres", CORE_DATABASE_URL: core.url };
		await seedCoreOrganizations(db, execution.organizationId);
		await seedCoreTedi(db, execution.organizationId, execution.tediId);
		await db.insert(gatewayLogIngestionCursors).values({
			gatewayId,
			lastLogCreatedAt: start,
			lastLogId: "",
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		lookupExecutions.mockReset();
		lookupRates.mockReset();
	});

	// The cron passes its scope's client; pricing reads the same scope.
	const ingest = (maxPagesPerGateway?: number, recentOnly?: boolean) =>
		withCoreStore(coreEnv, () =>
			ingestGatewayLogCosts(coreDb(coreEnv), coreEnv, {
				maxPagesPerGateway,
				recentOnly,
			}),
		);
	const cursor = () => getGatewayLogIngestionCursor(db, gatewayId);
	const ledger = () => db.select().from(tediCallCosts);

	it("returns an explicit failure for each gateway if the credential is missing", async () => {
		const results = await ingestGatewayLogCosts(db, {
			...env,
			CF_AI_GATEWAY_TOKEN: "",
		});
		const failure = expect.stringContaining("CF_AI_GATEWAY_TOKEN is not set");
		expect(results).toMatchObject([
			{ gatewayId, ingested: 0, failure },
			{ gatewayId: "default", ingested: 0, failure },
		]);
	});

	it("reports an aborted page and leaves the cursor available for retry", async () => {
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
			AbortSignal.abort(new Error("timed out")),
		);
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			init.signal?.throwIfAborted();
			return Response.json({ success: true, result: [] });
		});
		const [result] = await ingest();
		expect(result).toMatchObject({ ingested: 0, failure: "timed out" });
		expect(await cursor()).toMatchObject({ lastLogCreatedAt: start });
	});

	it.each([
		{
			alreadyDurable: true,
			otherGateway: "example-gateway",
			lastLogId: "log-2",
		},
		{ alreadyDurable: false, otherGateway: "default", lastLogId: "" },
	])(
		"advances a zero-insert page only if both IDs are durable here ($alreadyDurable)",
		async ({ alreadyDurable, otherGateway, lastLogId }) => {
			await insertCallCosts(db, [
				mapRowToCallCost(first, gatewayId),
				mapRowToCallCost(second, otherGateway),
			]);
			stubGatewayLogs([first, second]);

			const [result] = await ingest();
			expect(result).toMatchObject({
				ingested: 0,
				failure: alreadyDurable
					? null
					: expect.stringContaining("cursor held for retry"),
			});
			expect(await cursor()).toMatchObject({ lastLogId });
		},
	);

	it("writes no unpriced row for a live session the API charges itself", async () => {
		const session = validLog({
			id: "log-live",
			model: "gpt-live-1.2",
			path: "tedix-resource/openai/v1/live/sessions",
			created_at: second.created_at,
		});
		stubGatewayLogs([first, session]);

		const [result] = await ingest();
		expect(result).toMatchObject({ ingested: 1, failure: null });
		expect(await ledger()).toMatchObject([{ gatewayLogId: first.id }]);
		expect(await cursor()).toMatchObject({ lastLogId: session.id });
	});

	it("persists the good row and advances when a different row fails to write", async () => {
		await engine.exec(`
			CREATE FUNCTION reject_log() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN RAISE EXCEPTION 'unwritable log'; END $$;
			CREATE TRIGGER reject_log BEFORE INSERT ON tedi_call_costs
			FOR EACH ROW WHEN (NEW.gateway_log_id = 'log-1')
			EXECUTE FUNCTION reject_log();
		`);
		stubGatewayLogs([first, second]);

		const [result] = await ingest();
		expect(result).toMatchObject({ ingested: 1, skipped: 1, failure: null });
		expect(await ledger()).toMatchObject([{ gatewayLogId: second.id }]);
		expect(await cursor()).toMatchObject({ lastLogId: second.id });
	});

	it("replays the saved timestamp even for IDs sorting before the saved ID", async () => {
		await db.update(gatewayLogIngestionCursors).set({
			lastLogCreatedAt: first.created_at,
			lastLogId: "z-log",
		});
		stubGatewayLogs([first]);

		await ingest();

		expect(await ledger()).toMatchObject([{ gatewayLogId: first.id }]);
	});

	it("looks up no execution for a replayed log the ledger already holds", async () => {
		const recorded = validLog({ id: "log-recorded" });
		const late = validLog({
			id: "log-late",
			metadata: {
				attribution: encodeAiGatewayAttribution({
					executionId: "late",
					runId: execution.runId,
					workItemId: execution.workItemId,
				}),
			},
		});
		await db.update(gatewayLogIngestionCursors).set({
			lastLogCreatedAt: recorded.created_at,
			lastLogId: recorded.id,
		});
		await insertCallCosts(db, [mapRowToCallCost(recorded, gatewayId)]);
		lookupExecutions.mockResolvedValue([]);

		stubGatewayLogs([recorded]);
		await ingest();
		expect(lookupExecutions).not.toHaveBeenCalled();

		stubGatewayLogs([recorded, late]);
		await ingest();
		expect(lookupExecutions).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			["late"],
			expect.anything(),
		);
		expect(await ledger()).toHaveLength(2);
	});

	it.each([
		{
			lookahead: second.created_at,
			savedAt: first.created_at,
			failure: expect.stringContaining("timestamp tie crosses the page cap"),
		},
		{
			lookahead: "2026-07-29T00:00:03.000Z",
			savedAt: second.created_at,
			failure: null,
		},
	])(
		"advances past the page cap timestamp only if lookahead closes it ($lookahead)",
		async ({ lookahead, savedAt, failure }) => {
			const fullPage = (log: AiGatewayLogRow) =>
				Array.from({ length: 50 }, (_, index) => ({
					...log,
					id: `${log.id}-${index}`,
				}));
			stubGatewayLogs(fullPage(first), fullPage(second), [
				row({ id: "lookahead", created_at: lookahead }),
			]);

			const [result] = await ingest(2);
			expect(result).toMatchObject({ ingested: 100, failure });
			expect(await cursor()).toMatchObject({ lastLogCreatedAt: savedAt });
		},
	);

	it("releases rejected calls and records late stream usage only once", async () => {
		const now = vi
			.spyOn(Date, "now")
			.mockReturnValue(Date.parse("2026-09-20T00:05:00.000Z"));
		const call = (key: string) => ({
			...execution,
			id: `execution-${key}`,
			billingReservationId: `reservation-${key}`,
		});
		const log = (key: string, overrides: Partial<AiGatewayLogRow> = {}) =>
			validLog({
				id: `log-${key}`,
				metadata: {
					orgId: "org-1",
					tediId: "tedi-1",
					attribution: encodeAiGatewayAttribution({
						executionId: `execution-${key}`,
						billingReservationId: `reservation-${key}`,
						runId: execution.runId,
						workItemId: execution.workItemId,
					}),
				},
				usage_metadata: {
					input_tokens: 10,
					output_tokens: 2,
					input_cached_tokens: 0,
					input_cache_creation_tokens: 0,
				},
				...overrides,
			});
		const noUsage = { tokens_in: 0, tokens_out: 0, usage_metadata: null };
		lookupExecutions.mockResolvedValue(
			["ended", "failed", "crashed", "fresh", "reported"].map(call),
		);
		lookupRates.mockResolvedValue([
			{
				id: "fictional-rate",
				inputMicrousdPerMillion: 1000000,
				outputMicrousdPerMillion: 2000000,
				cacheReadMicrousdPerMillion: 100000,
				cacheWriteMicrousdPerMillion: 500000,
			},
		]);
		const fresh = log("fresh", {
			...noUsage,
			created_at: "2026-09-20T00:04:50.000Z",
		});
		stubGatewayLogs([
			log("ended"),
			log("failed", { success: false, ...noUsage }),
			log("crashed", noUsage),
			fresh,
			log("unknown"),
		]);

		const [recent] = await ingest(undefined, true);
		expect(recent!.unchargedHolds).toEqual([
			{ organizationId: "org-1", holdId: "reservation-failed" },
		]);
		expect((await ledger()).map((row) => row.gatewayLogId).sort()).toEqual([
			"log-ended",
			"log-failed",
		]);
		expect(await cursor()).toMatchObject({ lastLogCreatedAt: start });

		expect((await ingest(undefined, true))[0]).toMatchObject({ ingested: 0 });
		const [full] = await ingest();
		expect(full).toMatchObject({
			ingested: 1,
			failure: null,
			unchargedHolds: [],
		});
		expect(await cursor()).toMatchObject({ lastLogCreatedAt: start });

		stubGatewayLogs([log("crashed")]);
		expect((await ingest(undefined, true))[0]).toMatchObject({
			ingested: 1,
			unchargedHolds: [],
		});
		expect((await ingest(undefined, true))[0]).toMatchObject({ ingested: 0 });
		expect((await ingest())[0]).toMatchObject({ ingested: 0, failure: null });
		expect(
			(await ledger()).filter((row) => row.gatewayLogId === "log-crashed"),
		).toMatchObject([
			{
				billingReservationId: "reservation-crashed",
				estimatedCostUsd: 0.000014,
				dataQuality: "ok",
			},
		]);

		// The Gateway lost this usage for good, but the ended call reported it.
		const wallet = vi.fn(async () => ({
			"reservation-reported": {
				inputTokens: 10,
				outputTokens: 2,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
			},
		}));
		Object.assign(coreEnv, { MCP_SERVICE: { wallet } });
		stubGatewayLogs([log("reported", noUsage)]);
		expect((await ingest(undefined, true))[0]).toMatchObject({ ingested: 1 });
		expect(wallet).toHaveBeenCalledExactlyOnceWith("org-1", "reported-usage", {
			holdIds: ["reservation-reported"],
		});
		expect(
			(await ledger()).filter((row) => row.gatewayLogId === "log-reported"),
		).toMatchObject([
			{
				inputTokens: 10,
				outputTokens: 2,
				estimatedCostUsd: 0.000014,
				dataQuality: "ok",
			},
		]);

		now.mockReturnValue(Date.parse("2026-09-20T00:25:00.000Z"));
		stubGatewayLogs([fresh]);
		expect((await ingest())[0]).toMatchObject({
			ingested: 1,
			failure: null,
			unchargedHolds: [],
		});
		expect(await cursor()).toMatchObject({
			lastLogCreatedAt: fresh.created_at,
		});
	});

	it("looks up durable IDs across multiple Gateway pages", async () => {
		const ids = Array.from({ length: 105 }, (_, index) => `log-${index}`);
		await insertCallCosts(
			db,
			ids.map((id) => mapRowToCallCost(row({ id }), gatewayId)),
		);

		const found = await getExistingGatewayLogIds(db, gatewayId, ids);

		expect(new Set(found)).toEqual(new Set(ids));
	});

	it("prices and stores inclusive token partitions using only the log list", async () => {
		lookupExecutions.mockResolvedValue([execution]);
		lookupRates.mockImplementation(
			async ({ modelId, deploymentScope, inputTokens }) => {
				if (
					modelId !== execution.requestModel ||
					deploymentScope !== execution.deploymentScope ||
					inputTokens !== 10
				)
					return [];
				return [
					{
						id: "fictional-rate",
						inputMicrousdPerMillion: 1000000,
						outputMicrousdPerMillion: 2000000,
						cacheReadMicrousdPerMillion: 100000,
						cacheWriteMicrousdPerMillion: 500000,
					},
				];
			},
		);
		const fetchLogs = stubGatewayLogs([
			validLog({
				cost: 99,
				usage_metadata: {
					input_tokens: 10,
					output_tokens: 2,
					input_cached_tokens: 3,
					input_cache_creation_tokens: 4,
					total_tokens: 12,
				},
			}),
		]);

		await ingest();

		expect(lookupExecutions).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			[execution.id],
			{
				from: "2026-09-19T23:51:00.000Z",
				to: "2026-09-20T00:01:00.000Z",
			},
		);
		expect(await ledger()).toMatchObject([
			{
				orgId: execution.organizationId,
				tediId: execution.tediId,
				inputTokens: 10,
				outputTokens: 2,
				cacheReadTokens: 3,
				cacheWriteTokens: 4,
				totalTokens: 12,
				estimatedCostUsd: 0.00001,
				rawReportedCostUsd: 99,
				rateVersionId: "fictional-rate",
				costBasis: "governed_estimate",
			},
		]);
		expect(fetchLogs).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ input_cache_creation_tokens: undefined, input_cached_tokens: 0 },
		{ input_cache_creation_tokens: 60, input_cached_tokens: 50 },
	])(
		"retains but does not price unknown or overlapping partitions %j",
		async (usage_metadata) => {
			lookupExecutions.mockResolvedValue([execution]);
			stubGatewayLogs([validLog({ usage_metadata })]);

			await ingest();

			expect(await ledger()).toMatchObject([
				{
					estimatedCostUsd: null,
					costReason: "invalid_usage",
					dataQuality: "quarantined_no_pricing",
				},
			]);
		},
	);
});
