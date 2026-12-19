import { sha256Hex } from "@tedix/worker-kit/crypto";
import { DatabaseSync } from "node:sqlite";
import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { createDbClient } from "@tedix/db/client";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { tediCallCosts } from "@tedix/db/schema/tedi-usage";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	type AiGatewayLogRow,
	GATEWAY_LOG_PAGE_TIMEOUT_MS,
} from "./gateway-log-client";
import { demoteUnknownAttribution } from "./gateway-cost-attribution";
import { ingestGatewayLogCosts } from "./gateway-cost-ingestion";
import { mapRowToCallCost, pricingUsage } from "./gateway-provider-call-cost";
import {
	matchesGatewayExecution,
	matchesAuthenticatedGatewayExecution,
} from "./gateway-execution-match";

const insertCallCosts = vi.hoisted(() => vi.fn());
const getExistingGatewayLogIds = vi.hoisted(() => vi.fn());
const settleGatewayReportedReceiptCosts = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts,
	getExistingGatewayLogIds,
	settleGatewayReportedReceiptCosts,
}));
const cacheExecutions = vi.hoisted(() =>
	vi.fn(() => Promise.resolve([] as unknown[])),
);
const cacheRates = vi.hoisted(() =>
	vi.fn(() => Promise.resolve([] as unknown[])),
);
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: cacheExecutions,
}));
vi.mock("@tedix/db/queries/billing/provider-model-rates", () => ({
	findProviderModelRates: cacheRates,
	createProviderModelRateLookup: (db: unknown) => (input: unknown) =>
		cacheRates(db, input),
}));
vi.mock("@tedix/db/queries/platform-job-storage", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/platform-job-storage")
	>()),
	loadKnownGatewayAttributionIds: async () => ({
		organizationIds: ["org-1"],
		tediIds: ["tedi-1"],
	}),
}));
// The post-ingest settlement pass is billing-metering's concern (covered in
// billing-metering.test.ts); stub it so cursor tests exercise ingestion alone.
vi.mock("./billing-metering", () => ({
	settleUnbilledGatewayCosts: vi.fn(() =>
		Promise.resolve({
			settled: 0,
			failed: 0,
			quarantined: 0,
			providerUsageRecorded: 0,
			remainingAtLeast: 0,
			errorSummaries: [],
		}),
	),
	drainStripeMeterOutbox: vi.fn(() =>
		Promise.resolve({ claimed: 0, sent: 0, failed: 0 }),
	),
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
} as const;
const validLog = () =>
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
	});
describe("gateway cost and immutable token identity", () => {
	it.each([null, NaN, Infinity, -1])(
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
	it("prices a rejected call at zero and a lost stream at its admitted estimate", () => {
		const estimate = { estimatedInputTokens: 900, estimatedOutputTokens: 6000 };
		const empty = { tokens_in: 0, tokens_out: 0 };
		expect(pricingUsage(row({ ...empty, success: false }), estimate)).toEqual({
			usage: {
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: 0,
			},
			note: "provider_rejected_no_usage",
		});
		expect(pricingUsage(row(empty), estimate)).toMatchObject({
			usage: { inputTokens: 900, outputTokens: 6000 },
			note: "lost_usage_reservation_estimate",
		});
		// A cache hit never reached the provider; reported usage stays as is.
		expect(pricingUsage(row({ ...empty, cached: true }), estimate).note).toBe(
			null,
		);
		expect(pricingUsage(row(), estimate).usage.inputTokens).toBe(100);
	});
	it("joins exact Responses deployment evidence, never a slash-tail alias", () => {
		expect(
			matchesGatewayExecution(
				validLog(),
				"example-gateway",
				"account-1",
				execution,
			),
		).toBe(true);
		for (const log of [
			row({ ...validLog(), model: "openai/gpt-5.6-terra" }),
			row({ ...validLog(), path: "foreign/openai/v1/responses" }),
			row({ ...validLog(), created_at: "2026-09-21T00:00:00Z" }),
			row({
				...validLog(),
				metadata: { ...validLog().metadata, orgId: "org-2" },
			}),
		])
			expect(
				matchesGatewayExecution(log, "example-gateway", "account-1", execution),
			).toBe(false);
		expect(
			matchesGatewayExecution(
				validLog(),
				"example-gateway",
				"account-2",
				execution,
			),
		).toBe(false);
	});
});

describe("demoteUnknownAttribution (cost-ledger poison-pill guard)", () => {
	const REAL_ORG = "0f0f0f0f-0000-4000-8000-000000000001";
	const REAL_TEDI = "5eed0038-0000-4000-8000-000000000038";
	const GHOST_ORG = "b3b5a1c0-0000-0000-0000-000000000000";

	const cost = (o: Partial<NewTediCallCost> = {}): NewTediCallCost =>
		({
			gatewayLogId: "01LOG",
			gatewayId: "example-gateway",
			orgId: null,
			tediId: null,
			totalTokens: 10,
			dataQuality: "ok",
			...o,
		}) as NewTediCallCost;

	const known = (orgs: string[] = [], tedis: string[] = []) =>
		[new Set(orgs), new Set(tedis)] as const;

	it("demotes the exact org id that wedged production to NULL", () => {
		const [o, t] = known([REAL_ORG], [REAL_TEDI]);
		const res = demoteUnknownAttribution(
			[cost({ orgId: GHOST_ORG, tediId: null })],
			o,
			t,
		);
		expect(res.rows[0].orgId).toBeNull();
		expect(res.unknownOrgIds).toEqual([GHOST_ORG]);
	});

	it("keeps the good rows in a batch that contains one poisoned row", () => {
		const [o, t] = known([REAL_ORG], [REAL_TEDI]);
		const res = demoteUnknownAttribution(
			[
				cost({ gatewayLogId: "01GOOD", orgId: REAL_ORG, tediId: REAL_TEDI }),
				cost({ gatewayLogId: "01POISON", orgId: GHOST_ORG }),
				cost({ gatewayLogId: "01ALSOGOOD", orgId: REAL_ORG }),
			],
			o,
			t,
		);
		expect(res.rows).toHaveLength(3);
		expect(res.rows[0].orgId).toBe(REAL_ORG);
		expect(res.rows[1].orgId).toBeNull();
		expect(res.rows[2].orgId).toBe(REAL_ORG);
		// The row is KEPT, not dropped — its tokens/cost are real.
		expect(res.rows[1].totalTokens).toBe(10);
	});
});

/**
 * A rejected or missing gateway credential reports `ingested=0 skipped=0` —
 * indistinguishable from a quiet tick — leaving the cost ledger empty. The job
 * uses CF_AI_GATEWAY_TOKEN, and a missing credential must read like the operator
 * problem it is rather than as 40 pages of doomed requests.
 */
describe("ingestGatewayLogCosts — missing credential fails loud", () => {
	const db = {} as never;

	it("returns an explicit failure per gateway when CF_AI_GATEWAY_TOKEN is unset", async () => {
		const results = await ingestGatewayLogCosts(db, {
			CF_ACCOUNT_ID: "acct",
			AI_GATEWAY_LLM_ID: "example-gateway",
			CF_AI_GATEWAY_TOKEN: "",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		});
		expect(results.map((result) => result.gatewayId)).toEqual([
			"example-gateway",
			"default",
		]);
		for (const r of results) {
			expect(r.ingested).toBe(0);
			expect(r.failure).toMatch(/CF_AI_GATEWAY_TOKEN is not set/);
		}
	});
});

// ---------------------------------------------------------------------------
// Cursor-advance contract (billing.md: "Cursor advancement happens only after
// rows are written"). A page whose writes ALL fail must hold the cursor so the
// usage retries next tick; partial success still advances so a single poison
// row cannot wedge the ledger.
// ---------------------------------------------------------------------------

interface CursorDbState {
	upserts: Array<{ lastLogCreatedAt: string; lastLogId: string }>;
	cursor?: { lastLogCreatedAt: string; lastLogId: string };
	rejectNextAdvance?: boolean;
}

/**
 * Minimal drizzle-shaped stand-in: cursor advances are recorded and can lose
 * a synthetic CAS race. Attribution lookups never run because test rows are
 * unattributed. The real conditional SQL is covered in the DB query test.
 */
function cursorDb(state: CursorDbState) {
	return {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: () => Promise.resolve(state.cursor ? [state.cursor] : []),
				}),
			}),
		}),
		insert: () => ({
			values: (row: { lastLogCreatedAt: string; lastLogId: string }) => ({
				onConflictDoNothing: () => ({
					returning: () => {
						if (state.cursor || state.rejectNextAdvance) {
							state.rejectNextAdvance = false;
							return Promise.resolve([]);
						}
						state.upserts.push(row);
						state.cursor = row;
						return Promise.resolve([{ gatewayId: "example-gateway" }]);
					},
				}),
			}),
		}),
		update: () => ({
			set: (row: { lastLogCreatedAt: string; lastLogId: string }) => ({
				where: () => ({
					returning: () => {
						if (state.rejectNextAdvance) {
							state.rejectNextAdvance = false;
							return Promise.resolve([]);
						}
						state.upserts.push(row);
						state.cursor = row;
						return Promise.resolve([{ gatewayId: "example-gateway" }]);
					},
				}),
			}),
		}),
	} as never;
}

function stubGatewayLogs(rows: AiGatewayLogRow[]) {
	let call = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			call++;
			return Promise.resolve({
				ok: true,
				json: () =>
					Promise.resolve({
						success: true,
						// Only the first gateway's first page has rows; every later
						// fetch (second gateway) is empty so the run completes.
						result: call === 1 ? rows : [],
					}),
			});
		}),
	);
}

describe("ingestGatewayLogCosts — cursor holds on total write failure", () => {
	const env = {
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		CF_ACCOUNT_ID: "acct",
		AI_GATEWAY_LLM_ID: "example-gateway",
		CF_AI_GATEWAY_TOKEN: "tok",
		STRIPE_TEST_SECRET_KEY: "sk_test_gateway_ingestion",
		STRIPE_TEST_WEBHOOK_SECRET: "whsec_gateway_ingestion",
		STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "bpc_gateway_ingestion",
	};
	const pageRows = [
		row({ id: "log-1", created_at: "2026-07-29T00:00:01.000Z" }),
		row({ id: "log-2", created_at: "2026-07-29T00:00:02.000Z" }),
	];

	afterEach(() => {
		vi.unstubAllGlobals();
		insertCallCosts.mockReset();
		getExistingGatewayLogIds.mockReset();
	});

	it("holds cursor when a zero-insert page is missing one durable ID", async () => {
		const state: CursorDbState = { upserts: [] };
		insertCallCosts.mockResolvedValue([]);
		getExistingGatewayLogIds.mockResolvedValue(["log-1"]);
		stubGatewayLogs(pageRows);

		const results = await ingestGatewayLogCosts(cursorDb(state), env);
		const production = results.find(
			(result) => result.gatewayId === "example-gateway",
		);
		expect(production?.failure).toMatch(/cursor held for retry/);
		expect(state.upserts).toHaveLength(0);
	});

	it("surfaces a hung page as the gateway's failure within the page timeout", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		timeout.mockImplementation(() => AbortSignal.abort(new Error("timed out")));
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
						if (init.signal?.aborted) reject(init.signal.reason);
					}),
			),
		);
		const state: CursorDbState = { upserts: [] };

		const results = await ingestGatewayLogCosts(cursorDb(state), env);
		expect(timeout).toHaveBeenCalledWith(GATEWAY_LOG_PAGE_TIMEOUT_MS);
		expect(results[0]).toMatchObject({ ingested: 0, failure: "timed out" });
		expect(state.upserts).toHaveLength(0);
		timeout.mockRestore();
	});

	it("holds the cursor and surfaces a failure when every row write fails", async () => {
		const state: CursorDbState = { upserts: [] };
		insertCallCosts.mockRejectedValue(new Error("D1 write outage"));
		getExistingGatewayLogIds.mockResolvedValue([]);
		stubGatewayLogs(pageRows);

		const results = await ingestGatewayLogCosts(cursorDb(state), env);
		const production = results.find(
			(result) => result.gatewayId === "example-gateway",
		);
		expect(production?.ingested).toBe(0);
		expect(production?.failure).toMatch(/cursor held for retry/);
		expect(getExistingGatewayLogIds).toHaveBeenCalledWith(
			expect.anything(),
			"example-gateway",
			["log-1", "log-2"],
		);
		expect(state.upserts).toHaveLength(0);
	});

	it("still advances the cursor when at least one row lands (poison isolation)", async () => {
		const state: CursorDbState = {
			upserts: [],
			cursor: { lastLogCreatedAt: "2026-07-29T00:00:00.000Z", lastLogId: "" },
		};
		insertCallCosts.mockImplementation(
			(_db: unknown, rows: NewTediCallCost[]) => {
				if (rows.length > 1) return Promise.reject(new Error("batch failed"));
				if (rows[0]?.gatewayLogId === "log-1")
					return Promise.reject(new Error("poison row"));
				return Promise.resolve(rows);
			},
		);
		stubGatewayLogs(pageRows);

		const results = await ingestGatewayLogCosts(cursorDb(state), env);
		const production = results.find(
			(result) => result.gatewayId === "example-gateway",
		);
		expect(production?.ingested).toBe(1);
		expect(production?.skipped).toBe(1);
		expect(production?.failure ?? null).toBeNull();
		expect(getExistingGatewayLogIds).not.toHaveBeenCalled();
		expect(state.upserts).toHaveLength(1);
		expect(state.upserts[0]?.lastLogId).toBe("log-2");
	});

	it("replays a saved timestamp even when the next provider ID sorts before the saved ID", async () => {
		const timestamp = "2026-07-29T00:00:02.000Z";
		const state: CursorDbState = {
			upserts: [],
			cursor: { lastLogCreatedAt: timestamp, lastLogId: "z-log" },
		};
		insertCallCosts.mockImplementation(
			(_db: unknown, rows: NewTediCallCost[]) => Promise.resolve(rows),
		);
		stubGatewayLogs([row({ id: "a-log", created_at: timestamp })]);

		const results = await ingestGatewayLogCosts(cursorDb(state), env);
		expect(results[0]).toMatchObject({ ingested: 1, failure: null });
		expect(insertCallCosts).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({ gatewayLogId: "a-log" }),
		]);
		const query = new URL((vi.mocked(fetch).mock.calls[0] as [string])[0]);
		const filters = JSON.parse(query.searchParams.get("filters") ?? "[]");
		expect(filters[0].value).toEqual(["2026-07-29T00:00:01.999Z"]);
	});

	it.each([false, true])(
		"handles a %s timestamp tie across pages 40 and 41 without skipping it",
		async (tieAcrossCap) => {
			const state: CursorDbState = {
				upserts: [],
				cursor: { lastLogCreatedAt: "2026-07-29T00:00:00.000Z", lastLogId: "" },
			};
			const pageTimestamp = (page: number) =>
				new Date(Date.UTC(2026, 6, 29, 0, 0, page)).toISOString();
			const capTimestamp = pageTimestamp(40);
			insertCallCosts.mockImplementation(
				(_db: unknown, rows: NewTediCallCost[]) => Promise.resolve(rows),
			);
			vi.stubGlobal(
				"fetch",
				vi.fn((url: string) => {
					const request = new URL(url);
					const page = Number(request.searchParams.get("page"));
					const isFirstGateway = request.pathname.includes("example-gateway");
					const timestamp =
						page === 41 && tieAcrossCap ? capTimestamp : pageTimestamp(page);
					const rows = !isFirstGateway
						? []
						: page <= 40
							? Array.from({ length: 50 }, (_, index) =>
									row({
										id: `page-${page}-row-${index}`,
										created_at: timestamp,
									}),
								)
							: [row({ id: "lookahead", created_at: timestamp })];
					return Promise.resolve({
						ok: true,
						json: () => Promise.resolve({ success: true, result: rows }),
					});
				}),
			);

			const results = await ingestGatewayLogCosts(cursorDb(state), env);
			expect(results[0]?.ingested).toBe(2000);
			expect(results[0]?.failure).toEqual(
				tieAcrossCap
					? expect.stringContaining("timestamp tie crosses the page cap")
					: null,
			);
			expect(state.upserts.at(-1)?.lastLogCreatedAt).toBe(
				tieAcrossCap ? pageTimestamp(39) : capTimestamp,
			);
			expect(
				state.upserts.some((entry) => entry.lastLogCreatedAt === capTimestamp),
			).toBe(!tieAcrossCap);
		},
	);
});

it("checks all page IDs with D1-safe chunks and the exact gateway predicate", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(schemaDdl(tediCallCosts));
	try {
		const insert = sqlite.prepare(
			"INSERT INTO tedi_call_costs (id, gateway_log_id, gateway_id, snapshot_at, model) VALUES (?, ?, ?, ?, ?)",
		);
		const expected = Array.from({ length: 55 }, (_, index) => `log-${index}`);
		for (const id of expected)
			insert.run(id, id, "default", "2026-09-23T00:00:00.000Z", "model");
		insert.run(
			"other-row",
			"other-log",
			"example-gateway",
			"2026-09-23T00:00:00.000Z",
			"model",
		);
		const actual = await vi.importActual<
			typeof import("@tedix/db/queries/tedi-usage")
		>("@tedix/db/queries/tedi-usage");
		const found = await actual.getExistingGatewayLogIds(
			createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 })),
			"default",
			[...expected, "other-log", "missing-log", expected[0]!],
		);
		expect(new Set(found)).toEqual(new Set(expected));
	} finally {
		sqlite.close();
	}
});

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
			{ path: "/compat/chat/completions" },
			{ request_type: "chat" },
			{ authentication: false },
			{ model: "openai/example/model" },
			{ model: "@cf/example/other" },
			{ model: "@cf/example/model\n" },
			{ provider: "azure-openai" },
			{ metadata: { ...native.metadata, orgId: "other" } },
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
			{ policyHash: "a".repeat(64) },
			{
				policy: {
					...policy,
					routing: { ...policy.routing, allowedModels: ["@cf/example/other"] },
				},
			},
		])
			expect(
				await matchesAuthenticatedGatewayExecution(
					native,
					"example-gateway",
					"account-1",
					{ ...auto, ...patch } as never,
				),
			).toBe(false);
		expect(
			await matchesAuthenticatedGatewayExecution(
				{ ...native, success: false },
				"example-gateway",
				"account-1",
				auto,
			),
		).toBe(true);
		expect(
			mapRowToCallCost(
				{ ...native, success: false, cost: 4 },
				"example-gateway",
			),
		).toMatchObject({
			estimatedCostUsd: 4,
			costBasis: "gateway_reported",
			dataQuality: "ok",
		});
	});
});

describe("normalized LIST cache creation through ingestion", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		cacheExecutions.mockReset().mockResolvedValue([]);
		cacheRates.mockReset().mockResolvedValue([]);
	});
	const ingestionEnv = {
		CF_ACCOUNT_ID: "account-1",
		AI_GATEWAY_LLM_ID: "example-gateway",
		CF_AI_GATEWAY_TOKEN: "fictional",
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		DB: {} as D1Database,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
	};
	it.each([["azure-responses", 4, false]] as const)(
		"prices and stores identical inclusive partitions for %s (creation=%s cached=%s) without detail fetch",
		async (apiKind, creation, cached) => {
			const log = validLog();
			log.path =
				apiKind === "azure-responses"
					? log.path
					: "tedix-resource/custom-terra/chat/completions";
			log.usage_metadata = {
				input_tokens: 10,
				output_tokens: 2,
				input_cached_tokens: 3,
				input_cache_creation_tokens: creation,
				total_tokens: 12,
			};
			log.cost = 99;
			log.cached = cached;
			cacheExecutions.mockResolvedValue([{ ...execution, apiKind }]);
			cacheRates.mockResolvedValue([
				{
					id: "fictional-rate",
					inputMicrousdPerMillion: 1000000,
					outputMicrousdPerMillion: 2000000,
					cacheReadMicrousdPerMillion: 100000,
					cacheWriteMicrousdPerMillion: 500000,
				},
			]);
			insertCallCosts.mockImplementation((_db, rows) => Promise.resolve(rows));
			stubGatewayLogs([log]);
			const state: CursorDbState = {
				upserts: [],
				cursor: { lastLogCreatedAt: "2026-09-20T00:00:00.000Z", lastLogId: "" },
			};
			const results = await ingestGatewayLogCosts(
				cursorDb(state),
				ingestionEnv,
			);
			expect(results[0]?.ingested).toBe(1);
			expect(insertCallCosts).toHaveBeenLastCalledWith(expect.anything(), [
				expect.objectContaining({
					inputTokens: 10,
					outputTokens: 2,
					cacheReadTokens: 3,
					cacheWriteTokens: creation,
					totalTokens: 12,
					estimatedCostUsd: cached ? 0 : creation === 0 ? 0.000012 : 0.00001,
					rawReportedCostUsd: 99,
					rateVersionId: "fictional-rate",
					costReason: null,
					dataQuality: "ok",
				}),
			]);
			expect(cacheRates).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({
					inputTokens: 10,
					modelId: execution.requestModel,
					deploymentScope: execution.deploymentScope,
				}),
			);
			expect(state.upserts).toHaveLength(1);
			expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
		},
	);
	it.each([
		{ input_cache_creation_tokens: undefined, input_cached_tokens: 0 },
		{ input_cache_creation_tokens: 60, input_cached_tokens: 50 },
	])(
		"holds unknown, invalid or overlapping partitions %j before rate lookup",
		async (counters) => {
			const log = validLog();
			log.usage_metadata = counters;
			cacheExecutions.mockResolvedValue([execution]);
			cacheRates.mockClear();
			insertCallCosts.mockImplementation((_db, rows) => Promise.resolve(rows));
			stubGatewayLogs([log]);
			await ingestGatewayLogCosts(cursorDb({ upserts: [] }), ingestionEnv);
			expect(cacheRates).not.toHaveBeenCalled();
			expect(insertCallCosts).toHaveBeenLastCalledWith(expect.anything(), [
				expect.objectContaining({
					cacheWriteTokens:
						counters.input_cache_creation_tokens === 60 ? 60 : 0,
					estimatedCostUsd: null,
					rateVersionId: null,
					costReason: "invalid_usage",
					dataQuality: "quarantined_no_pricing",
				}),
			]);
		},
	);
});
