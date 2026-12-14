import { JevResponseError } from "@tedix/workers-ai/jev";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	executeJevJudgment,
	JevMissingRateError,
	resetJevTimeoutCooldowns,
} from "./jev-judgment";
import type { KernelExecutionAttempt } from "../rpc/routers/kernel/gateway-attribution";
const mocks = vi.hoisted(() => ({
	org: vi.fn(),
	call: vi.fn(),
	reserve: vi.fn(),
	rate: vi.fn(),
	price: vi.fn(),
	insert: vi.fn(),
}));
vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationById: mocks.org,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.insert,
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
});
