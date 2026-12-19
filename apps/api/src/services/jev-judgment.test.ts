import {
	JevRequestError,
	JevResponseError,
	type JevResult,
} from "@tedix/workers-ai/jev";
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
	call: vi.fn(),
	reserve: vi.fn(),
	rate: vi.fn(),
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
}));
const criteria = ["Irrelevant", "Relevant"] as const;
const scoredResult = {
	model: "jev-1.13.0",
	usage: { input_tokens: 100, output_tokens: 10 },
	answers: {
		decision: {
			type: "score",
			score: 1,
			probabilities: { "0": 0.05, "1": 0.95 },
			confidence: 0.95,
			legend: { "0": criteria[0], "1": criteria[1] },
		},
	},
} satisfies JevResult;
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
type JudgmentOverrides = Partial<Parameters<typeof executeJevJudgment>[0]>;
function execute(overrides: JudgmentOverrides = {}) {
	return executeJevJudgment({
		db: {} as never,
		env: { DB: {} as never },
		context: {
			organizationId: "org-1",
			runId: "catalog-run",
			executionAttempts: [],
		},
		state: "Evidence",
		questions: {
			decision: { type: "score", instructions: "Relevant?", criteria },
		},
		source: "system:tool-output-quality",
		billingSource: "system",
		sessionType: "unattributed",
		...overrides,
	});
}

async function expectUnavailable(
	reason: string,
	overrides: JudgmentOverrides = {},
) {
	const onUnavailable = vi.fn();
	expect(await execute({ ...overrides, onUnavailable })).toBeNull();
	expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(reason);
}

beforeEach(() => {
	vi.resetAllMocks();
	resetJevTimeoutCooldowns();
	vi.spyOn(console, "info").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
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
	mocks.insert.mockResolvedValue([]);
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
		return scoredResult;
	});
});

afterEach(() => vi.restoreAllMocks());

describe("shared Jev execution", () => {
	it("returns the Cloudflare judgment and attributes the system charge", async () => {
		expect((await execute())?.answers.decision).toEqual(
			scoredResult.answers.decision,
		);
		expect(mocks.call).toHaveBeenCalledWith(
			expect.objectContaining({
				env: expect.objectContaining({ JEV_TRANSPORT: "cloudflare" }),
			}),
			expect.anything(),
		);
		expect(mocks.reserve).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ source: "system" }),
		);
		expect(mocks.insert).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({
				source: "provider-response:system:tool-output-quality",
				sessionType: "unattributed",
				runId: "catalog-run",
				billingReservationId: "reservation-1",
				callDurationMs: expect.any(Number),
			}),
		]);
	});
	it("does not dispatch without tenant attribution or after cancellation", async () => {
		expect(await execute({ context: {} })).toBeNull();
		expect(await execute({ signal: AbortSignal.abort() })).toBeNull();
		expect(mocks.call).not.toHaveBeenCalled();
	});
	it("skips dispatch explicitly after a provider timeout instead of aborting again", async () => {
		mocks.call.mockImplementationOnce(async (client) => {
			await client.authorize({ execution: identity, body: "{}" });
			throw new Error("Jev request timed out");
		});
		await expectUnavailable("aborted_or_timeout");
		await expectUnavailable("skipped_recent_timeout");
		expect(mocks.call).toHaveBeenCalledOnce();
		expect(await execute({ source: "system:other-purpose" })).not.toBeNull();
	});
	it("reports a safe pre-dispatch failure", async () => {
		mocks.call.mockRejectedValue(
			new JevRequestError("context_budget_exceeded", "too large"),
		);
		await expectUnavailable("request_context_budget_exceeded");
		expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(
			"too large",
		);
	});
	it("refuses unpriced usage and can propagate a missing rate to the caller", async () => {
		mocks.rate.mockResolvedValue({
			status: "unpriced",
			reason: "missing_rate",
		});
		await expectUnavailable("rate_missing_rate");
		await expect(execute({ reportMissingRate: true })).rejects.toBeInstanceOf(
			JevMissingRateError,
		);
		expect(mocks.reserve).not.toHaveBeenCalled();
	});
	it("retains actual usage on rejected answers without replaying inference", async () => {
		mocks.call.mockImplementation(async (client) => {
			await client.authorize({ execution: identity, body: "{}" });
			throw new JevResponseError("invalid", scoredResult.usage);
		});
		const attempts: KernelExecutionAttempt[] = [];
		expect(
			await execute({
				context: { organizationId: "org-1", executionAttempts: attempts },
			}),
		).toBeNull();
		expect(attempts[0]!.usage!.inputTokens).toBe(100);
		expect(mocks.insert).toHaveBeenCalledWith(expect.anything(), [
			expect.objectContaining({ inputTokens: 100, outputTokens: 10 }),
		]);
		expect(mocks.call).toHaveBeenCalledOnce();
	});
	it("writes the receipt exactly once when the first insert fails after committing", async () => {
		using sqlite = new DatabaseSync(":memory:");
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
		expect(mocks.call).toHaveBeenCalledOnce();
		expect(
			sqlite.prepare("SELECT gateway_log_id AS id FROM tedi_call_costs").all(),
		).toEqual([{ id: "jev-execution:exec-1" }]);
	});
});

const CLEF = "@cf/cloudflare/clef-flash";
const ownKey = {
	name: "Our Cloudflare",
	kind: "api_key",
	enabled: true,
	billing: "Our Cloudflare account",
	efforts: [],
	chatProviders: ["workers-ai"],
	apiKey: { vendor: "workers-ai", accountId: "acct-own", secretRef: "cf" },
	models: {},
};
const tedixCloudflare = {
	name: "Cloudflare Workers AI",
	kind: "tedix_included",
	enabled: true,
	billing: "Cloudflare credits",
	efforts: [],
	chatProviders: ["workers-ai", "cloudflare"],
	models: {},
};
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
				"cf-capped": ownKey,
				"cf-own": ownKey,
				"workers-ai": tedixCloudflare,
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
		expect(
			await execute({
				model: CLEF,
				questions: { decision: { type: "noul", instructions: "Relevant?" } },
			}),
		).not.toBeNull();
		expect(
			mocks.reserve.mock.calls.map(([, input]) => input.context.providerSource),
		).toEqual([
			expect.objectContaining({ id: "cf-capped" }),
			expect.objectContaining({ id: "cf-own", modelRef: `workers-ai/${CLEF}` }),
		]);
		expect(granted?.ownKey?.execution).toBe(ownIdentity);
		expect(mocks.call.mock.lastCall?.[0].ownKeyFromProviders).toBe(true);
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

	it("does not dispatch a decision when Tedix credits are off", async () => {
		mocks.policy.mockResolvedValue({
			providers: { "workers-ai": tedixCloudflare },
			tedixCredits: "off",
		});
		for (const model of [CLEF, "typesafe/jev"] as const)
			await expectUnavailable("billing_tedix_credits_off", { model });
		expect(mocks.call).not.toHaveBeenCalled();
	});

	it("does not dispatch a hidden decision model", async () => {
		mocks.policy.mockResolvedValue({
			providers: {
				"workers-ai": {
					...tedixCloudflare,
					models: { [CLEF]: { hidden: true } },
				},
			},
		});
		await expectUnavailable("billing_model_route_unavailable", { model: CLEF });
		expect(mocks.call).not.toHaveBeenCalled();
	});

	it("does not spend Tedix credits after an own key is refused when fallback is disabled", async () => {
		mocks.policy.mockResolvedValue({
			providers: { "cf-own": ownKey, "workers-ai": tedixCloudflare },
			sourceOrder: ["cf-own", "workers-ai"],
		});
		mocks.reserve.mockRejectedValue(denied("eu_provider_route_required"));
		await expectUnavailable("billing_eu_provider_route_required", {
			model: CLEF,
		});
		expect(mocks.reserve).toHaveBeenCalledOnce();
		expect(mocks.insert).not.toHaveBeenCalled();
	});
});
