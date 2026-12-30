import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const walletFetch =
	vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
vi.mock("../billing-wallet", () => ({
	walletStub: () => ({ fetch: walletFetch }),
}));

const { executeMeteredCodeMode } = await import("./code-run-admission");

const env = {
	DB: {} as D1Database,
	CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
	MCP_SUBSCRIPTIONS: {} as DurableObjectNamespace,
	TEDIX_BILLING_SETTLEMENT_MODE: "managed",
};

describe("Code Mode load billing", () => {
	beforeEach(() => walletFetch.mockReset());
	const input = {
		env,
		organizationId: "org-1",
		executionId: "exec-metered",
		caller: {
			authType: "user" as const,
			userId: "member-1",
			requestWorkItemId: "work-1",
		},
	};
	it.each([undefined, "", "unknown"])(
		"fails closed with settlement mode %s",
		async (mode) => {
			const execute = vi.fn();
			await expect(
				executeMeteredCodeMode({
					...input,
					env: { ...env, TEDIX_BILLING_SETTLEMENT_MODE: mode },
					execute,
				}),
			).rejects.toThrow("billing_settlement_mode_missing");
			expect(walletFetch).not.toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
		},
	);

	it.each([
		[
			{ allowed: false, code: "monthly_credit_limit_reached" },
			"monthly_credit_limit_reached",
		],
		[null, "billing_wallet_unavailable"],
	] as const)("blocks execution on wallet reply %j", async (reply, code) => {
		walletFetch.mockResolvedValueOnce(Response.json(reply));
		const execute = vi.fn();
		await expect(executeMeteredCodeMode({ ...input, execute })).rejects.toThrow(
			code,
		);
		expect(execute).not.toHaveBeenCalled();
	});

	it("retries a timed-out wallet charge with the same event before running", async () => {
		walletFetch
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockResolvedValueOnce(Response.json({ allowed: true, replayed: true }))
			.mockResolvedValueOnce(Response.json({ ok: true }));
		const execute = vi.fn().mockResolvedValue("run result");
		await expect(executeMeteredCodeMode({ ...input, execute })).resolves.toBe(
			"run result",
		);
		const [first, retry] = walletFetch.mock.calls;
		expect(first?.[1].signal?.aborted).toBe(true);
		expect(retry?.[0]).toMatch(/\/wallet\/charge$/);
		expect(retry?.[1].body).toBe(first?.[1].body);
	});

	it("refuses when the retried wallet charge also fails", async () => {
		walletFetch
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }));
		const execute = vi.fn();
		await expect(executeMeteredCodeMode({ ...input, execute })).rejects.toThrow(
			"billing_wallet_unavailable",
		);
		expect(walletFetch).toHaveBeenCalledTimes(2);
		expect(execute).not.toHaveBeenCalled();
	});

	it("returns the run result when wallet settlement never responds", async () => {
		walletFetch
			.mockResolvedValueOnce(Response.json({ allowed: true }))
			.mockImplementationOnce(() => new Promise(() => {}));
		const execute = vi.fn().mockResolvedValue("run result");
		await expect(executeMeteredCodeMode({ ...input, execute })).resolves.toBe(
			"run result",
		);
		expect(walletFetch.mock.calls[1]?.[1].signal?.aborted).toBe(true);
	});

	it("returns before background settlement and handles its failure", async () => {
		const settlement = Promise.withResolvers<Response>();
		walletFetch
			.mockResolvedValueOnce(Response.json({ allowed: true }))
			.mockReturnValueOnce(settlement.promise);
		const background: Promise<unknown>[] = [];
		await expect(
			executeMeteredCodeMode({
				...input,
				waitUntil: (promise) => background.push(promise),
				execute: vi.fn().mockResolvedValue("run result"),
			}),
		).resolves.toBe("run result");
		expect(background).toHaveLength(1);
		expect(walletFetch.mock.calls[1]?.[0]).toMatch(/\/wallet\/settle$/);
		settlement.reject(new Error("wallet down"));
		await Promise.all(background);
	});
});
