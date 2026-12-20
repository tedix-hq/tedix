import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const admitCodeRun = vi.fn();
const walletFetch =
	vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
vi.mock("@tedix/db/queries/billing/code-run-admission", () => ({
	admitCodeRun,
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("../billing-wallet", () => ({
	walletStub: () => ({ fetch: walletFetch }),
}));

const { admitCodeModeRun, codeRunRefusalMessage, executeMeteredCodeMode } =
	await import("./code-run-admission");

const env = {
	DB: {} as D1Database,
	MCP_SUBSCRIPTIONS: {} as DurableObjectNamespace,
	TEDIX_BILLING_SETTLEMENT_MODE: "managed",
};

describe("code run admission", () => {
	beforeEach(() => admitCodeRun.mockReset());

	it("charges one credit per execution to the calling member", async () => {
		admitCodeRun.mockResolvedValue({
			allowed: true,
			replayed: false,
			credits: 1,
		});
		await expect(
			admitCodeModeRun({
				env,
				organizationId: "org-1",
				executionId: "exec-1",
				caller: { authType: "user", userId: "user-1" },
				nowMs: Date.parse("2026-11-19T12:00:00.000Z"),
			}),
		).resolves.toEqual({ allowed: true });
		expect(admitCodeRun).toHaveBeenCalledWith(expect.anything(), {
			organizationId: "org-1",
			executionId: "exec-1",
			tediId: null,
			userId: "user-1",
			credits: 1,
			now: "2026-11-19T12:00:00.000Z",
		});
	});

	it("refuses with the pool's reason and never starts the run", async () => {
		admitCodeRun.mockResolvedValue({
			allowed: false,
			code: "monthly_credit_limit_reached",
		});
		await expect(
			admitCodeModeRun({
				env,
				organizationId: "org-1",
				executionId: "exec-3",
				caller: { authType: "user", userId: "user-1" },
			}),
		).resolves.toEqual({
			allowed: false,
			code: "monthly_credit_limit_reached",
			message: codeRunRefusalMessage("monthly_credit_limit_reached"),
		});
	});

	it("fails closed when the settlement mode is missing or unknown", async () => {
		for (const mode of [undefined, "", "configured-via-private-overlay"]) {
			await expect(
				admitCodeModeRun({
					env: { DB: env.DB, TEDIX_BILLING_SETTLEMENT_MODE: mode },
					organizationId: "org-1",
					executionId: "exec-6",
					caller: { authType: "user", userId: "user-1" },
				}),
			).resolves.toMatchObject({
				allowed: false,
				code: "billing_settlement_mode_missing",
			});
		}
		expect(admitCodeRun).not.toHaveBeenCalled();
	});
});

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
	it("refuses before executing when the wallet refuses", async () => {
		walletFetch.mockResolvedValueOnce(
			Response.json({ allowed: false, code: "monthly_credit_limit_reached" }),
		);
		const execute = vi.fn();
		await expect(executeMeteredCodeMode({ ...input, execute })).rejects.toThrow(
			"monthly_credit_limit_reached",
		);
		expect(execute).not.toHaveBeenCalled();
	});

	it("refuses a null wallet charge reply before executing", async () => {
		walletFetch.mockResolvedValueOnce(Response.json(null));
		const execute = vi.fn();
		await expect(executeMeteredCodeMode({ ...input, execute })).rejects.toThrow(
			"(billing_wallet_unavailable)",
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
		expect(retry?.[0]).toBe("https://wallet.internal/wallet/charge");
		expect(retry?.[1].body).toBe(first?.[1].body);
	});

	it("refuses when the retried wallet charge also fails", async () => {
		walletFetch
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }));
		const execute = vi.fn();
		await expect(executeMeteredCodeMode({ ...input, execute })).rejects.toThrow(
			"(billing_wallet_unavailable)",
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

	it("settles after the result when a waitUntil is given", async () => {
		walletFetch
			.mockResolvedValueOnce(Response.json({ allowed: true }))
			.mockRejectedValueOnce(new Error("wallet down"));
		const background: Promise<unknown>[] = [];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error");
		await expect(
			executeMeteredCodeMode({
				...input,
				waitUntil: (promise) => background.push(promise),
				execute: vi.fn().mockResolvedValue("run result"),
			}),
		).resolves.toBe("run result");
		await Promise.all(background);
		expect(warn).toHaveBeenCalledWith(
			"[code-run-admission] wallet settlement deferred",
			expect.objectContaining({ exception: "Error", loads: 0 }),
		);
		expect(error).not.toHaveBeenCalled();
		warn.mockRestore();
		error.mockRestore();
	});
});
