import { JevRequestError, JevResponseError } from "@tedix/workers-ai/jev";
import { createDbClient } from "@tedix/db/client";
import { tediCallCosts } from "@tedix/db/schema/tedi-usage";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { executeJevJudgment } from "./jev-judgment";
import { JevMissingRateError } from "./jev-judgment-errors";
import { resetJevTimeoutCooldowns } from "./jev-timeout-cooldowns";
import type { KernelExecutionAttempt } from "../rpc/routers/kernel/gateway-attribution";
const mocks = vi.hoisted(() => ({
	org: vi.fn(),
	call: vi.fn(),
	reserve: vi.fn(),
	rate: vi.fn(),
	price: vi.fn(),
	insert: vi.fn(),
	policy: vi.fn(),
	ownKeyUsage: vi.fn(),
	transitions: vi.fn(),
	regional: vi.fn(),
	track: vi.fn(),
	realInsert: undefined as
		| undefined
		| typeof import("@tedix/db/queries/tedi-usage").insertCallCosts,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.policy,
}));
vi.mock("./provider-key-usage", () => ({
	recordProviderKeyUsage: mocks.ownKeyUsage,
}));
vi.mock("./provider-key-admission", () => ({
	recordProviderTransitions: mocks.transitions,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.org,
}));
vi.mock("@tedix/db/queries/tedi-usage", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("@tedix/db/queries/tedi-usage")>();
	mocks.realInsert = real.insertCallCosts;
	return { ...real, insertCallCosts: mocks.insert };
});
vi.mock("@tedix/db/core-store/scope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/scope")>()),
	trackCoreStoreWork: mocks.track,
}));
vi.mock("@tedix/workers-ai/jev", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/workers-ai/jev")>()),
	callJev: mocks.call,
}));
vi.mock(
	"../rpc/routers/kernel/billing-reservation",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../rpc/routers/kernel/billing-reservation")
		>()),
		reserveKernelBilling: mocks.reserve,
		kernelRegionalExecution: mocks.regional,
	}),
);
vi.mock("./provider-model-pricing", () => ({
	resolveProviderModelRate: mocks.rate,
	priceProviderUsage: mocks.price,
}));
const identity = {
	provider: "typesafe",
	requestModel: "jev-1.13.0",
	gatewayAccountId: null,
	gatewayId: null,
	providerOrigin: "https://api.typesafe.ai",
	providerResource: null,
	deployment: null,
	transportKind: "direct-https",
	apiKind: "typesafe-systemone",
};
function execute(
	overrides: Partial<Parameters<typeof executeJevJudgment>[0]> = {},
) {
	return executeJevJudgment({
		db: {} as never,
		env: { DB: {} as never },
		context: {
			organizationId: "org-1",
			runId: "catalog-run",
			executionAttempts: [],
		},
		state: "Evidence",
		questions: { decision: { type: "noul", instructions: "Relevant?" } },
		source: "system:tool-output-quality",
		billingSource: "system",
		sessionType: "unattributed",
		...overrides,
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	resetJevTimeoutCooldowns();
	mocks.org.mockResolvedValue({
		metadata: {
			jev: { enabled: true, purposes: { contextRanking: { enabled: true } } },
		},
	});
	mocks.rate.mockResolvedValue({
		status: "resolved",
		rate: {
			id: "rate-1",
			inputMicrousdPerMillion: 42000,
			outputMicrousdPerMillion: 0,
			cacheReadMicrousdPerMillion: 0,
			cacheWriteMicrousdPerMillion: 0,
		},
	});
	mocks.price.mockResolvedValue({
		costUsd: 0.00001,
		rateVersionId: "rate-1",
		reason: null,
	});
	mocks.insert.mockResolvedValue([]);
	mocks.policy.mockResolvedValue(undefined);
	mocks.ownKeyUsage.mockResolvedValue({ recorded: true });
	mocks.transitions.mockResolvedValue(undefined);
	mocks.reserve.mockImplementation(async (_env, input) => {
		input.context.executionAttempts.push({
			identity,
			occurredAt: "2026-09-23T00:00:00Z",
			executionId: "exec-1",
		});
		return {
			...input.context,
			executionId: "exec-1",
			billingReservationId: "reservation-1",
		};
	});
	mocks.call.mockImplementation(async (client) => {
		await client.authorize({ execution: identity, body: "{}" });
		return {
			model: "jev-1.13.0",
			usage: { input_tokens: 100, output_tokens: 10 },
			answers: {
				c0: { type: "score", score: 0, confidence: 0.95 },
				c1: { type: "score", score: 3, confidence: 0.95 },
			},
		};
	});
});

afterEach(() => vi.restoreAllMocks());

describe("shared Jev execution", () => {
	it("defaults to Cloudflare without consulting experimental tenant ranking opt-ins", async () => {
		expect(await execute()).not.toBeNull();
		expect(mocks.org).not.toHaveBeenCalled();
		expect(mocks.call.mock.calls[0]![0].env.JEV_TRANSPORT).toBe("cloudflare");
		expect(mocks.reserve.mock.calls[0]![1].source).toBe("system");
		expect(mocks.insert.mock.calls[0]![1][0]).toMatchObject({
			source: "provider-response:system:tool-output-quality",
			sessionType: "unattributed",
			runId: "catalog-run",
			billingReservationId: "reservation-1",
			callDurationMs: expect.any(Number),
		});
		expect(
			mocks.insert.mock.calls[0]![1][0].callDurationMs,
		).toBeGreaterThanOrEqual(0);
	});
	it("does not dispatch without tenant attribution or after cancellation", async () => {
		expect(await execute({ context: {} })).toBeNull();
		expect(await execute({ signal: AbortSignal.abort() })).toBeNull();
		expect(mocks.call).not.toHaveBeenCalled();
	});
	it("skips dispatch explicitly after a provider timeout instead of aborting again", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "info").mockImplementation(() => {});
		mocks.call.mockImplementation(async (client) => {
			await client.authorize({ execution: identity, body: "{}" });
			throw new Error("Jev request timed out");
		});
		const onUnavailable = vi.fn();
		expect(await execute({ onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenLastCalledWith("aborted_or_timeout");
		expect(warn.mock.calls[0]![0]).toContain("elapsedMs=");
		expect(await execute({ onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenLastCalledWith("skipped_recent_timeout");
		expect(mocks.call).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledTimes(1);
		await execute({
			source: "system:other-purpose",
			onUnavailable,
		});
		expect(mocks.call).toHaveBeenCalledTimes(2);
	});
	it("names a failure before dispatch by its class and safe code", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mocks.call.mockRejectedValue(
			new JevRequestError("context_budget_exceeded", "too large"),
		);
		const onUnavailable = vi.fn();
		expect(await execute({ onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenCalledWith(
			"request_context_budget_exceeded",
		);
		expect(warn.mock.calls[0]![0]).toContain(
			"reason=request_context_budget_exceeded",
		);
		expect(warn.mock.calls[0]![0]).toContain("errorClass=JevRequestError");
		expect(mocks.reserve).not.toHaveBeenCalled();
	});
	it("requires governed rate and admission even for default adopted purposes", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		mocks.rate.mockResolvedValue({
			status: "unpriced",
			reason: "missing_rate",
		});
		const onUnavailable = vi.fn();
		expect(await execute({ onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenCalledWith("rate_missing_rate");
		await expect(execute({ reportMissingRate: true })).rejects.toBeInstanceOf(
			JevMissingRateError,
		);
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
	});
	it("retains actual usage on rejected answers without replaying inference", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		mocks.call.mockImplementation(async (client) => {
			await client.authorize({ execution: identity, body: "{}" });
			throw new JevResponseError("invalid", {
				input_tokens: 100,
				output_tokens: 10,
			});
		});
		const attempts: KernelExecutionAttempt[] = [];
		expect(
			await execute({
				context: { organizationId: "org-1", executionAttempts: attempts },
			}),
		).toBeNull();
		expect(attempts[0]!.usage!.inputTokens).toBe(100);
		expect(mocks.insert).toHaveBeenCalledTimes(1);
		expect(
			mocks.insert.mock.calls[0]![1][0].callDurationMs,
		).toBeGreaterThanOrEqual(0);
		expect(mocks.call).toHaveBeenCalledTimes(1);
	});
	it("retries only immutable receipt writes and surfaces total persistence failure", async () => {
		mocks.insert.mockRejectedValue(new Error("D1 unavailable"));
		const attempts: KernelExecutionAttempt[] = [];
		await expect(
			execute({
				context: { organizationId: "org-1", executionAttempts: attempts },
			}),
		).rejects.toMatchObject({ name: "JevUsagePersistenceError" });
		expect(mocks.insert).toHaveBeenCalledTimes(3);
		expect(mocks.call).toHaveBeenCalledTimes(1);
		expect(mocks.insert.mock.calls[0]![1][0]).toBe(
			mocks.insert.mock.calls[2]![1][0],
		);
		expect(
			mocks.insert.mock.calls[0]![1][0].callDurationMs,
		).toBeGreaterThanOrEqual(0);
		expect(attempts[0]!.usage!.inputTokens).toBe(100);
	});
	it("writes the receipt exactly once when the first insert fails after committing", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec("PRAGMA foreign_keys = OFF");
		sqlite.exec(schemaDdl(tediCallCosts));
		const db = createDbClient(createD1Facade(sqlite));
		// The first write commits but its response is lost, as when the
		// connection drops mid-query; the retry must not add a second row.
		mocks.insert
			.mockImplementationOnce(async (client, rows) => {
				await mocks.realInsert!(client, rows);
				throw new Error("connection closed");
			})
			.mockImplementation((client, rows) => mocks.realInsert!(client, rows));
		const judgment = execute({ db });
		// The request scope keeps its client open until the retries finish.
		expect(mocks.track).toHaveBeenCalledTimes(1);
		expect(await judgment).not.toBeNull();
		expect(mocks.insert).toHaveBeenCalledTimes(2);
		expect(
			sqlite.prepare("SELECT gateway_log_id AS id FROM tedi_call_costs").all(),
		).toEqual([{ id: "jev-execution:exec-1" }]);
	});
});

const CLEF = "@cf/cloudflare/clef-flash";
const ownKey = (extra: Record<string, unknown> = {}) => ({
	name: "Our Cloudflare",
	kind: "api_key",
	enabled: true,
	billing: "Our Cloudflare account",
	efforts: [],
	chatProviders: ["workers-ai"],
	apiKey: { vendor: "workers-ai", accountId: "acct-own", secretRef: "cf" },
	models: {},
	...extra,
});
const tedixCloudflare = (extra: Record<string, unknown> = {}) => ({
	name: "Cloudflare Workers AI",
	kind: "tedix_included",
	enabled: true,
	billing: "Cloudflare credits",
	efforts: [],
	chatProviders: ["workers-ai", "cloudflare"],
	models: {},
	...extra,
});
const ownIdentity = {
	provider: "workers-ai",
	requestModel: CLEF,
	gatewayAccountId: null,
	gatewayId: null,
	transportKind: "direct-https",
	apiKind: "workers-ai-chat",
	providerResource: "acct-own",
	providerOrigin: "https://api.cloudflare.com",
	deployment: null,
};
const denied = (code: string) =>
	Object.assign(new Error(`Inference blocked by billing policy: ${code}`), {
		code: "FORBIDDEN",
	});

describe("decisions through the organization's Providers", () => {
	it("pays an admitted Clef decision with the own key, after moving off a capped key", async () => {
		mocks.policy.mockResolvedValue({
			providers: {
				"cf-capped": ownKey(),
				"cf-own": ownKey(),
				"workers-ai": tedixCloudflare(),
			},
			sourceOrder: ["cf-capped", "cf-own", "workers-ai"],
		});
		mocks.reserve
			.mockRejectedValueOnce(denied("provider_spend_limit_reached"))
			.mockImplementationOnce(async (_env, input) => {
				input.context.executionAttempts.push({
					identity: ownIdentity,
					occurredAt: "2026-12-14T00:00:00Z",
					executionId: "exec-own",
				});
				return { ...input.context, executionId: "exec-own" };
			});
		mocks.regional.mockReturnValue(ownIdentity);
		let granted: { ownKey?: { execution: unknown } } | undefined;
		mocks.call.mockImplementation(async (client) => {
			granted = await client.authorize({ execution: identity, body: "{}" });
			return {
				model: "clef-flash",
				usage: { input_tokens: 40, output_tokens: 2 },
				answers: { decision: { type: "noul", noul: 0.9 } },
			};
		});
		expect(await execute({ model: CLEF })).not.toBeNull();
		expect(
			mocks.reserve.mock.calls.map(([, input]) => input.context.providerSource),
		).toEqual([
			expect.objectContaining({ id: "cf-capped", kind: "api_key" }),
			expect.objectContaining({
				id: "cf-own",
				kind: "api_key",
				modelRef: `workers-ai/${CLEF}`,
				afterTenant: true,
			}),
		]);
		expect(granted?.ownKey?.execution).toBe(ownIdentity);
		expect(mocks.call.mock.calls.at(-1)![0].ownKeyFromProviders).toBe(true);
		// The key paid: a tenant receipt, never a Tedix credit row.
		expect(mocks.ownKeyUsage.mock.calls[0]![0].request).toMatchObject({
			organizationId: "org-1",
			executionId: "exec-own",
			inputTokens: 40,
			outputTokens: 2,
		});
		expect(mocks.insert).not.toHaveBeenCalled();
		expect(mocks.transitions.mock.calls[0]![1].transitions).toEqual([
			{
				fromProvider: "cf-capped",
				toProvider: "cf-own",
				fromPayer: "tenant",
				toPayer: "tenant",
				reason: "provider_spend_limit_reached",
			},
		]);
	});

	it("sends nothing while Tedix credits are off and no own key serves the decision", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		mocks.policy.mockResolvedValue({
			providers: { "workers-ai": tedixCloudflare() },
			tedixCredits: "off",
		});
		const onUnavailable = vi.fn();
		for (const model of [CLEF, "typesafe/jev"] as const)
			expect(await execute({ model, onUnavailable })).toBeNull();
		expect(onUnavailable.mock.calls).toEqual([
			["billing_tedix_credits_off"],
			["billing_tedix_credits_off"],
		]);
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.call).not.toHaveBeenCalled();
	});

	it("keeps the non-model result when the model is hidden or admission refuses the last source", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const onUnavailable = vi.fn();
		mocks.policy.mockResolvedValue({
			providers: {
				"workers-ai": tedixCloudflare({ models: { [CLEF]: { hidden: true } } }),
			},
		});
		expect(await execute({ model: CLEF, onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenLastCalledWith(
			"billing_model_route_unavailable",
		);
		expect(mocks.reserve).not.toHaveBeenCalled();

		// An own key without fallback to Tedix: its refusal ends the decision.
		mocks.policy.mockResolvedValue({
			providers: { "cf-own": ownKey(), "workers-ai": tedixCloudflare() },
			sourceOrder: ["cf-own", "workers-ai"],
		});
		mocks.reserve.mockRejectedValue(denied("eu_provider_route_required"));
		expect(await execute({ model: CLEF, onUnavailable })).toBeNull();
		expect(onUnavailable).toHaveBeenLastCalledWith(
			"billing_eu_provider_route_required",
		);
		expect(mocks.reserve).toHaveBeenCalledTimes(1);
		expect(mocks.transitions).not.toHaveBeenCalled();
		expect(mocks.insert).not.toHaveBeenCalled();
	});
});
