import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import {
	billingAccounts,
	billingPlanVersions,
} from "@tedix/db/schema-pg/tables/billing";
import type { ToolExecutionContext } from "./mcp/handler-types";
import "@tedix/db/test/register-mocked-d1-client";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

/** A pool with this many plan credits not used yet. */
const left = (credits: number) => ({
	availableCredits: credits,
	remainingIncludedCredits: credits,
});
const snapshot = {
	status: "active",
	periodStart: "2026-11-01T00:00:00.000Z",
	periodEnd: "2026-12-01T00:00:00.000Z",
	usageResetThroughMs: null as number | null,
	accessEndsAt: null as string | null,
	includedCredits: 0,
	...left(2),
	topUpCredits: 0,
	payAsYouGo: {
		allowed: false,
		enabled: false,
		monthlyCapMicros: null,
		spentMicros: 0,
		usedCredits: 0,
	},
	creditFx: { microUsdPerEur: 1_080_000 },
	tediCap: null,
	tediUsedCredits: 0,
	memberCap: null as number | null,
	memberUsedCredits: 0,
};
const getCreditPoolSnapshot = vi.fn(
	async (_db: unknown, _input: unknown) => snapshot,
);
const postWalletFlush = vi.fn(async (_db: unknown, _input: unknown) => {});
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/billing/credit-pool", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-pool")
	>()),
	getCreditPoolSnapshot,
}));
const getCreditBudgetsForWorkItem = vi.fn(
	async (_db: unknown, _input: unknown) =>
		[] as Array<{
			id: string;
			scopeType: string;
			scopeId: string;
			limitMicros: number;
			mode: "stop" | "alert";
			alertedPercent: number;
		}>,
);
const findSessionWorkItem = vi.fn(
	async (_db: unknown, _input: unknown): Promise<string | null> => null,
);
vi.mock("@tedix/db/queries/work-items/budgets", () => ({
	getCreditBudgetsForWorkItem,
	findSessionWorkItem,
}));
vi.mock("@tedix/db/queries/billing/wallet-flush", () => ({
	postWalletFlush,
}));
const getToolRunAllowance = vi.fn(async (_db: unknown, _input: unknown) => ({
	used: 0,
	included: 0,
	creditsPerRun: 1,
	chargedCredits: 0,
}));
vi.mock("@tedix/db/queries/billing/meters", () => ({ getToolRunAllowance }));
const deliverCreditBudgetAlert = vi.fn(
	async (_db: unknown, _alert: { envelopeId: string; percent: number }) => 1,
);
vi.mock("@tedix/db/queries/work-items/credit-budget-alerts", () => ({
	deliverCreditBudgetAlert,
}));

const { BillingWallet } = await import("./billing-wallet");

/** DO SQLite, KV and alarm over a real in-memory SQLite database. */
function fakeStorage(db = new DatabaseSync(":memory:")) {
	const kv = new Map<string, unknown>();
	let alarm: number | null = null;
	return Object.assign(createDurableSqliteFixture(db), {
		kv: {
			get: (key: string) => kv.get(key),
			put: (key: string, value: unknown) => kv.set(key, value),
		},
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => {
			alarm = at;
		},
	}) as unknown as DurableObjectStorage;
}

const member = (eventId: string) => ({
	organizationId: "org-1",
	eventId,
	tediId: null,
	userId: "member-1",
});

describe("billing wallet", () => {
	let wallet: InstanceType<typeof BillingWallet>;
	beforeEach(() => {
		vi.clearAllMocks();
		getToolRunAllowance.mockReset();
		// Keep "now" inside the snapshot's billing period whatever the real date.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime("2026-11-15T00:00:00.000Z");
		wallet = new BillingWallet(fakeStorage(), {
			CORE_DATABASE_URL: "postgres://unused/tedix",
		});
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const holdForWork = (key: string) =>
		wallet.hold({
			organizationId: "org-1",
			holdId: `hold-${key}`,
			idempotencyKey: key,
			tediId: null,
			userId: "member-1",
			credits: 1,
			expiresAt: "2099-01-01T00:00:00.000Z",
			workItemId: "work-1",
		});

	it("shares the last included run and the last credit across simultaneous admissions", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, ...left(1) });
		getToolRunAllowance.mockResolvedValue({
			used: 0,
			included: 1,
			creditsPerRun: 0.1,
			chargedCredits: 0,
		});
		const ids = Array.from({ length: 16 }, (_, index) => `run-${index}`);
		const results = await Promise.all(
			ids.map((eventId) => wallet.charge(member(eventId))),
		);
		expect(
			results.filter((result) => result.allowed && result.credits === 0),
		).toHaveLength(1);
		expect(
			results.filter((result) => result.allowed && result.credits === 0.1),
		).toHaveLength(10);
		expect(results.filter((result) => !result.allowed)).toHaveLength(5);
		expect(await wallet.charge(member("run-0"))).toEqual({
			allowed: true,
			replayed: true,
			credits: results[0]?.allowed ? results[0].credits : undefined,
		});
		for (const [index, result] of results.entries()) {
			if (result.allowed)
				wallet.settle({
					eventId: ids[index]!,
					anonymousLoads: 1,
					namedLoads: 0,
				});
		}
		expect(await wallet.charge(member("after"))).toEqual({
			allowed: false,
			code: "monthly_credit_limit_reached",
			limit: expect.objectContaining({ leftCredits: 0 }),
		});
	});

	it("runs normal and stored code at zero credits, then refuses the first run above the shared allowance", async () => {
		const { db, close } = await createMigratedPostgres();
		try {
			const { getCreditPoolSnapshot: readPool } = await vi.importActual<
				typeof import("@tedix/db/queries/billing/credit-pool")
			>("@tedix/db/queries/billing/credit-pool");
			const { getToolRunAllowance: readAllowance, settleOrgBillingMeters } =
				await vi.importActual<
					typeof import("@tedix/db/queries/billing/meters")
				>("@tedix/db/queries/billing/meters");
			const { postWalletFlush: postFlush } = await vi.importActual<
				typeof import("@tedix/db/queries/billing/wallet-flush")
			>("@tedix/db/queries/billing/wallet-flush");
			const { executeMeteredCodeMode } =
				await import("./mcp/code-run-admission");
			const { executeCodeTransport } =
				await import("./mcp/handler-code-transport");
			const organizationId = "org-1";
			const { periodStart, periodEnd } = snapshot;
			const period = { organizationId, periodStart, periodEnd };
			const now = new Date().toISOString();
			await db.insert(organizations).values({
				id: organizationId,
				name: "Local Billing",
				slug: "local-billing",
			});
			await db.insert(billingPlanVersions).values({
				id: "plan-meter-zero",
				planKey: "growth",
				version: 9002,
				status: "active",
				name: "Local Billing",
				includedMonthlyCredits: 0,
				maxTedis: 5,
				maxCronJobsPerTedi: 10,
				maxIterationsPerTask: 16,
				metadata: { meters: { tool_runs: { includedBase: 3 } } },
				effectiveAt: periodStart,
				createdAt: now,
			});
			await db.insert(billingAccounts).values({
				organizationId,
				planVersionId: "plan-meter-zero",
				status: "active",
				billingMode: "stripe",
				periodStart,
				periodEnd,
				createdAt: now,
				updatedAt: now,
			});
			await postFlush(db, {
				organizationId,
				flushId: "prior",
				now,
				groups: [
					{
						...period,
						key: "prior",
						kind: "code_run",
						tediId: null,
						userId: null,
						credits: 0,
						anonymousLoads: 1,
						namedLoads: 0,
						runs: 1,
						firstAt: now,
					},
				],
			});
			const poolInput = { organizationId, now };
			const localPool = await readPool(db, poolInput);
			expect(localPool?.availableCredits).toBe(0);
			expect(await readAllowance(db, period)).toMatchObject({
				used: 1,
				included: 3,
				chargedCredits: 0,
			});
			getCreditPoolSnapshot.mockImplementation(
				async (_db, input) =>
					(await readPool(
						db,
						input as typeof poolInput,
					)) as unknown as typeof snapshot,
			);
			getToolRunAllowance.mockImplementation((_db, input) =>
				readAllowance(db, input as typeof period),
			);
			postWalletFlush.mockImplementation((_db, input) =>
				postFlush(db, input as Parameters<typeof postFlush>[1]),
			);
			getCreditBudgetsForWorkItem.mockResolvedValueOnce([
				{
					id: "budget-work",
					scopeType: "work",
					scopeId: "work-1",
					limitMicros: 1_000_000,
					mode: "stop",
					alertedPercent: 0,
				},
			]);
			const env = {
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
				MCP_SUBSCRIPTIONS: {
					getByName: () => ({
						fetch: (url: string, init: RequestInit) =>
							wallet.handle(new Request(url, init)),
					}),
				} as unknown as DurableObjectNamespace,
				// Evaluate only this fixture's stored code locally through the SDK's generated module.
				LOADER: {
					load: ({ modules }: WorkerLoaderWorkerCode) => ({
						getEntrypoint: () =>
							runInNewContext(
								String(modules["executor.js"])
									.replace(/^import.*\n/u, "class WorkerEntrypoint {}\n")
									.replace("export default class", "new class") + "()",
								{
									setTimeout: (callback: () => void, ms: number) =>
										setTimeout(callback, ms).unref(),
									console: {},
								},
							),
					}),
				},
			};
			const caller = { authType: "user" as const, requestWorkItemId: "work-1" };
			const normal = (executionId: string) =>
				executeMeteredCodeMode({
					env,
					organizationId,
					executionId,
					caller,
					execute: async () => "normal result",
				});
			const config = {
				transport: "code" as const,
				endpoint: "",
				codeModule: "return () => 42;",
			};
			const stored = (requestId: string) =>
				executeCodeTransport(
					{},
					{
						env,
						app: { organizationId },
						requestId,
						callerIdentity: caller,
						config,
					} as unknown as ToolExecutionContext<typeof config>,
					config,
				);
			const [normalResult, storedResult] = await Promise.all([
				normal("normal"),
				stored("stored"),
			]);
			expect(normalResult).toBe("normal result");
			expect(storedResult).toEqual({ status: 200, data: 42 });
			await expect(normal("over-before-flush")).rejects.toThrow(
				"Runs beyond the included tool allowance need credits",
			);
			await wallet.alarm();
			expect(wallet.budgetSpend({ budgetIds: ["budget-work"] })).toEqual({
				"budget-work": 0,
			});
			expect(await readAllowance(db, period)).toEqual({
				used: 3,
				included: 3,
				chargedCredits: 0,
				creditsPerRun: 0.1,
			});
			expect(await settleOrgBillingMeters(db, poolInput)).toEqual({
				chargedCredits: 0,
			});
			expect(await readPool(db, poolInput)).toMatchObject({
				availableCredits: 0,
				usedCredits: 0,
			});
			await expect(stored("over-after-flush")).resolves.toMatchObject({
				status: 402,
				data: { code: "monthly_credit_limit_reached" },
			});
		} finally {
			await close();
			getCreditPoolSnapshot.mockReset();
			postWalletFlush.mockReset();
		}
	});

	it("shares a member's last credit across concurrent organization-key calls and Tedix holds", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, memberCap: 2 });
		const onOwnKey = (idempotencyKey: string, userId = "member-1") =>
			wallet.admitMemberKey({
				organizationId: "org-1",
				userId,
				idempotencyKey,
				providerCostMicros: 1_000,
			});
		expect(await holdForWork("tedix")).toMatchObject({ allowed: true });
		const results = await Promise.all([onOwnKey("one"), onOwnKey("two")]);
		expect(results).toEqual([
			{ allowed: true },
			{ allowed: false, code: "credits_set_aside" },
		]);
		expect(await onOwnKey("one")).toEqual({ allowed: true });
		expect(await holdForWork("extra")).toEqual({
			allowed: false,
			code: "credits_set_aside",
		});
		// The Tedix call ended and used its credit: now the cap itself refuses.
		wallet.reportHold({ holdId: "hold-tedix", providerCostMicros: 1_000 });
		expect(await onOwnKey("three")).toMatchObject({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		});
		await wallet.alarm();
		expect(postWalletFlush).not.toHaveBeenCalled();
		expect(
			await wallet.charge({ ...member("other"), userId: "member-2" }),
		).toMatchObject({ allowed: true });
	});

	it("applies a saved member cap to parallel replies and counts earlier holds", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, ...left(100) });
		const reply = (key: string, credits = 11) =>
			wallet.hold({
				...member(key),
				holdId: key,
				idempotencyKey: key,
				credits,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		expect(await reply("existing", 8)).toMatchObject({ allowed: true });
		const burst = (prefix: string) =>
			Promise.all(Array.from({ length: 5 }, (_, i) => reply(`${prefix}-${i}`)));
		const racing = burst("racing");
		// Resume past the budget read, leaving the cached snapshot awaiting admission.
		await Promise.resolve();
		getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			...left(100),
			memberCap: 255,
			memberUsedCredits: 237,
		});
		wallet.refresh();
		const refused = { allowed: false, code: "credits_set_aside" };
		expect(await racing).toEqual(Array(5).fill(refused));
		expect(await burst("after")).toEqual(Array(5).fill(refused));
		wallet.release({ holdId: "existing" });
		const results = await burst("released");
		expect(results.filter((result) => result.allowed)).toHaveLength(1);
		expect(results.filter((result) => !result.allowed)).toEqual(
			Array(4).fill(refused),
		);
		expect(await reply("too-large", 19)).toMatchObject({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
		});
	});

	it("admits a tedi's call only when its whole hold fits under the cap", async () => {
		const capped = (tediCap: number | null) => {
			getCreditPoolSnapshot.mockResolvedValueOnce({
				...snapshot,
				...left(1_000),
				tediCap: tediCap as null,
			});
			wallet.refresh();
		};
		const hold = (key: string, credits: number, tediId: string | null) =>
			wallet.hold({
				organizationId: "org-1",
				holdId: `hold-${key}`,
				idempotencyKey: key,
				tediId,
				userId: null,
				credits,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		const refused = { allowed: false, code: "tedi_monthly_credit_cap_reached" };
		const setAside = { allowed: false, code: "credits_set_aside" };
		// Nothing is used, yet one credit too little refuses the call.
		capped(44);
		expect(await hold("above", 45, "tedi-1")).toMatchObject(refused);
		capped(45);
		expect(await hold("equal", 45, "tedi-1")).toMatchObject({ allowed: true });
		// A repeated request replays its hold; a second call has no room.
		expect(await hold("equal", 45, "tedi-1")).toMatchObject({
			allowed: true,
			replayed: true,
		});
		expect(await hold("second", 1, "tedi-1")).toEqual(setAside);
		// A call that was never sent returns its credits.
		expect(wallet.release({ holdId: "hold-equal" })).toEqual({
			released: true,
		});
		expect(await hold("retry", 45, "tedi-1")).toMatchObject({ allowed: true });
		// Settling at the actual cost returns the rest: USD 0.0054 is 1 credit.
		await wallet.settleHold({
			holdId: "hold-retry",
			providerCostMicros: 5_400,
		});
		expect(await hold("below", 44, "tedi-1")).toMatchObject({ allowed: true });
		expect(await hold("over", 1, "tedi-1")).toEqual(setAside);
		// Without a cap, or without a tedi, the same call is admitted.
		capped(null);
		expect(await hold("uncapped", 45, "tedi-1")).toMatchObject({
			allowed: true,
		});
		capped(null);
		expect(await hold("workspace", 45, null)).toMatchObject({ allowed: true });
	});

	// Worst-case holds of replies that had already ended once refused a
	// one-word prompt while 68 credits were left.
	it("frees an ended call's unused hold at once, charges it once, and refuses a spent pool under parallel calls", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, ...left(68) });
		const hold = (key: string, credits = 30) =>
			wallet.hold({
				organizationId: "org-1",
				holdId: `hold-${key}`,
				idempotencyKey: key,
				tediId: null,
				userId: "member-1",
				credits,
				expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
			});
		const pending = () =>
			wallet.pendingCredits({
				organizationId: "org-1",
				periodStart: snapshot.periodStart,
			});
		const setAside = { allowed: false, code: "credits_set_aside" };
		await Promise.all([hold("ended"), hold("crashed")]);
		expect(await Promise.all([hold("new"), hold("newer")])).toEqual([
			setAside,
			setAside,
		]);
		expect(pending()).toEqual({
			aiCredits: 0,
			estimatedAiCredits: 0,
			toolRunCredits: 0,
			setAsideCredits: 60,
			replyCredits: null,
		});

		// USD 0.054 is 10 credits. A repeated report changes nothing.
		const cost = { holdId: "hold-ended", providerCostMicros: 54_000 };
		expect(wallet.reportHold(cost)).toEqual({ reported: true });
		expect(wallet.reportHold({ ...cost, providerCostMicros: 1 })).toEqual({
			reported: false,
		});
		expect(pending()).toMatchObject({
			aiCredits: 10,
			estimatedAiCredits: 10,
			setAsideCredits: 30,
		});
		expect(await hold("new", 28)).toMatchObject({ allowed: true });
		expect(await hold("newer", 1)).toEqual(setAside);

		// The crashed call's hold ends by itself; what was used stays used.
		vi.setSystemTime(Date.now() + 11 * 60_000);
		expect(pending()).toMatchObject({ aiCredits: 10, setAsideCredits: 0 });
		expect(await hold("crashed")).toEqual(setAside);

		// The provider's log charges the reported call, once.
		expect(await wallet.settleHold(cost)).toMatchObject({ credits: 10 });
		expect(await wallet.settleHold(cost)).toMatchObject({ credits: 10 });
		expect(wallet.reportHold(cost)).toEqual({ reported: false });
		expect(pending()).toMatchObject({
			aiCredits: 10,
			estimatedAiCredits: 0,
			setAsideCredits: 0,
		});
		await wallet.alarm();
		expect(postWalletFlush).toHaveBeenCalledOnce();
		expect(postWalletFlush.mock.calls[0]![1]).toMatchObject({
			groups: [{ credits: 10 }],
		});

		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, ...left(0) });
		wallet.refresh();
		expect(
			await Promise.all([hold("spent-1", 1), hold("spent-2", 1)]),
		).toMatchObject([
			{ allowed: false, code: "monthly_credit_limit_reached" },
			{ allowed: false, code: "monthly_credit_limit_reached" },
		]);
	});

	it("names the runs behind pending estimates and later charges, newest first, and keeps a member to their own", async () => {
		// Each member's first call reads the pool.
		getCreditPoolSnapshot
			.mockResolvedValueOnce({ ...snapshot, ...left(50) })
			.mockResolvedValueOnce({ ...snapshot, ...left(50) });
		const call = async (
			key: string,
			runId: string,
			userId: string,
			micros: number,
		) => {
			await wallet.hold({
				organizationId: "org-1",
				holdId: key,
				idempotencyKey: `key-${key}`,
				tediId: null,
				userId,
				credits: 5,
				expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
				runId,
			});
			wallet.reportHold({ holdId: key, providerCostMicros: micros, usage });
			vi.setSystemTime(Date.now() + 1_000);
		};
		const usage = {
			inputTokens: 900,
			outputTokens: 60,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		};
		const runs = (userId: string | null = null) =>
			wallet.creditRuns({ periodStart: snapshot.periodStart, userId });
		const ranAt = Date.now();
		await call("a-1", "run-a", "member-1", 10_800);
		await call("b-1", "run-b", "member-2", 5_400);
		await call("a-2", "run-a", "member-1", 5_400);
		expect(runs().pending).toMatchObject({
			items: [
				{
					runId: "run-a",
					calls: 2,
					estimatedCredits: 3,
					holdId: "a-2",
					idempotencyKey: "key-a-2",
					ranAt: ranAt + 2_000,
				},
				{ runId: "run-b", userId: "member-2", estimatedCredits: 1 },
			],
			hasMore: false,
		});
		expect(runs("member-2").pending.items).toMatchObject([{ runId: "run-b" }]);
		const reported = await wallet.handle(
			new Request("https://wallet.internal/wallet/reported-usage", {
				method: "POST",
				body: JSON.stringify({ holdIds: ["a-1", "unknown"] }),
			}),
		);
		expect(await reported.json()).toEqual({ "a-1": usage });

		// The provider's log charges more than run A's estimate. A call charged
		// without a report has no estimate to show.
		await wallet.settleHold({ holdId: "a-1", providerCostMicros: 21_600 });
		await wallet.settleHold({ holdId: "a-2", providerCostMicros: 5_400 });
		await holdForWork("unreported");
		const chargedAt = Date.now() + 1_000;
		vi.setSystemTime(chargedAt);
		await wallet.settleHold({
			holdId: "hold-unreported",
			providerCostMicros: 5_400,
		});
		expect(runs()).toMatchObject({
			pending: { items: [{ runId: "run-b" }] },
			charged: {
				items: [
					{ runId: null, estimatedCredits: null, chargedCredits: 1, chargedAt },
					{ runId: "run-a", estimatedCredits: 3, chargedCredits: 5 },
				],
				hasMore: false,
			},
		});
		expect(runs("member-2").charged.items).toEqual([]);
	});

	it("reads only newer wallet usage after a reset and admits calls on the restored balance", async () => {
		const usageResetThroughMs = Date.now() + 1;
		const pending = (cutoff?: number) =>
			wallet.pendingCredits({
				organizationId: "org-1",
				periodStart: snapshot.periodStart,
				usageResetThroughMs: cutoff,
			});
		expect(await holdForWork("old")).toMatchObject({ allowed: true });
		wallet.reportHold({ holdId: "hold-old", providerCostMicros: 10_800 });
		expect(pending()).toMatchObject({
			aiCredits: 2,
			estimatedAiCredits: 2,
		});

		vi.setSystemTime(usageResetThroughMs + 1);
		getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			usageResetThroughMs,
		});
		wallet.refresh();
		expect(pending(usageResetThroughMs)).toMatchObject({
			aiCredits: 0,
			estimatedAiCredits: 0,
			setAsideCredits: 0,
		});
		expect(await holdForWork("new")).toMatchObject({ allowed: true });
		wallet.reportHold({ holdId: "hold-new", providerCostMicros: 5_400 });
		expect(pending(usageResetThroughMs)).toMatchObject({
			estimatedAiCredits: 1,
		});
		await wallet.settleHold({ holdId: "hold-old", providerCostMicros: 16_200 });
		await wallet.settleHold({ holdId: "hold-new", providerCostMicros: 5_400 });
		expect(pending(usageResetThroughMs)).toMatchObject({ aiCredits: 1 });
	});

	it("attributes a late five-credit adjustment to the earlier call, never to a refused reply", async () => {
		getCreditPoolSnapshot.mockResolvedValue({ ...snapshot, ...left(15) });
		const call = (key: string) =>
			wallet.hold({
				organizationId: "org-1",
				holdId: key,
				idempotencyKey: key,
				tediId: null,
				userId: "member-1",
				credits: 15,
				minCredits: 7,
				reply: true,
				runId: key,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		const pending = () =>
			wallet.pendingCredits({
				organizationId: "org-1",
				periodStart: snapshot.periodStart,
			});
		expect(await call("previous")).toMatchObject({ allowed: true });
		wallet.reportHold({ holdId: "previous", providerCostMicros: 54_000 });
		for (const key of ["long", "fresh"]) {
			expect(await call(key)).toMatchObject({
				allowed: false,
				code: "monthly_credit_limit_reached",
				limit: { leftCredits: 5 },
			});
			expect(pending()).toMatchObject({
				aiCredits: 10,
				estimatedAiCredits: 10,
				setAsideCredits: 0,
			});
			expect(
				await wallet.settleHold({ holdId: key, providerCostMicros: 27_000 }),
			).toEqual({ found: false });
		}
		await wallet.settleHold({ holdId: "previous", providerCostMicros: 81_000 });
		expect(pending()).toMatchObject({
			aiCredits: 15,
			estimatedAiCredits: 0,
			setAsideCredits: 0,
		});
		getCreditPoolSnapshot.mockResolvedValue(snapshot);
	});

	// Production, 27 Dec 2026: 18 of 100 trial credits were left and every
	// prompt was refused, because its worst case was 20.
	it("lets a person's reply hold the last credits, never more, and remembers what a reply needs", async () => {
		getCreditPoolSnapshot.mockResolvedValue({ ...snapshot, ...left(18) });
		const reply = (key: string, extra: { acceptSetAside?: boolean } = {}) =>
			wallet.hold({
				organizationId: "org-1",
				holdId: `hold-${key}`,
				idempotencyKey: key,
				tediId: null,
				userId: "member-1",
				credits: 20,
				minCredits: 8,
				reply: true,
				runId: `turn-${key}`,
				expiresAt: "2099-01-01T00:00:00.000Z",
				...extra,
			});
		const pending = () =>
			wallet.pendingCredits({
				organizationId: "org-1",
				periodStart: snapshot.periodStart,
			});
		const setAside = { allowed: false, code: "credits_set_aside" };
		const used = {
			allowed: false,
			code: "monthly_credit_limit_reached",
			limit: { periodEnd: snapshot.periodEnd, leftCredits: 1 },
		};
		expect(pending().replyCredits).toBeNull();

		// Parallel replies share the 18 credits; only one of them fits.
		expect(await Promise.all([reply("one"), reply("two")])).toMatchObject([
			{ allowed: true, credits: 18 },
			setAside,
		]);
		expect(await reply("two", { acceptSetAside: true })).toEqual(setAside);
		expect(await reply("one")).toMatchObject({ credits: 18, replayed: true });
		expect(pending()).toMatchObject({ setAsideCredits: 18, replyCredits: 8 });

		// USD 0.0108 is 2 credits: a one-word reply. The next one gets the rest.
		await wallet.settleHold({ holdId: "hold-one", providerCostMicros: 10_800 });
		expect(await reply("two")).toMatchObject({ allowed: true, credits: 16 });
		// It uses 15 (USD 0.081), so 1 credit is free: too few for any reply.
		await wallet.settleHold({ holdId: "hold-two", providerCostMicros: 81_000 });
		expect(await Promise.all([reply("three"), reply("four")])).toMatchObject([
			used,
			used,
		]);
		expect(pending()).toMatchObject({ aiCredits: 17, setAsideCredits: 0 });

		// Room that running work may give back is waited for, then used as it is.
		getCreditPoolSnapshot.mockResolvedValue({ ...snapshot, ...left(17 + 30) });
		wallet.refresh();
		expect(await reply("five")).toMatchObject({ credits: 20 });
		expect(await reply("six")).toEqual(setAside);
		expect(await reply("six", { acceptSetAside: true })).toMatchObject({
			credits: 10,
		});
		getCreditPoolSnapshot.mockResolvedValue(snapshot);
	});

	it("refuses an unpriced organization-key call for a member with cap room", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, memberCap: 1 });
		expect(
			await wallet.admitMemberKey({
				organizationId: "org-1",
				userId: "member-1",
				idempotencyKey: "unpriced",
				providerCostMicros: null,
			}),
		).toEqual({ allowed: false, code: "pricing_unavailable" });
	});

	it("admits nothing from the cutoff of a cancelled subscription, even on a cached pool", async () => {
		const accessEndsAt = "2026-11-15T00:00:30.000Z";
		getCreditPoolSnapshot.mockResolvedValueOnce({ ...snapshot, accessEndsAt });
		expect(await wallet.charge(member("before"))).toMatchObject({
			allowed: true,
		});
		vi.setSystemTime(accessEndsAt);
		const refused = { allowed: false, code: "billing_period_inactive" };
		expect(await wallet.charge(member("after"))).toEqual(refused);
		expect(await holdForWork("after")).toEqual(refused);
		expect(
			await wallet.admitMemberKey({
				organizationId: "org-1",
				userId: "member-1",
				idempotencyKey: "after",
				providerCostMicros: 1_000,
			}),
		).toEqual(refused);
		expect(getCreditPoolSnapshot).toHaveBeenCalledOnce();
	});

	it("admits the next charge right after a usage reset refreshes the pool", async () => {
		getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			...left(0),
		});
		expect(await wallet.charge(member("run-1"))).toMatchObject({
			allowed: false,
			code: "monthly_credit_limit_reached",
		});
		// The cached refusal should last until refresh.
		expect(await wallet.charge(member("run-2"))).toMatchObject({
			allowed: false,
		});
		wallet.refresh();
		expect(await wallet.charge(member("run-3"))).toMatchObject({
			allowed: true,
		});
	});

	// Production, 26 Dec 2026: a few credits left admitted a wake's small calls
	// and refused its main one, so every wake of every tedi opened a facet.
	it("refuses background turns of every tedi while the credits left cannot pay for the call it last refused", async () => {
		const hold = (key: string, credits: number, userId: string | null = null) =>
			wallet.hold({
				organizationId: "org-1",
				holdId: `hold-${key}`,
				idempotencyKey: key,
				tediId: "tedi-1",
				userId,
				credits,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
		const turn = (tediId: string) =>
			wallet.turnCredits({ organizationId: "org-1", tediId });
		const refused = {
			allowed: false,
			code: "monthly_credit_limit_reached",
			periodEnd: snapshot.periodEnd,
			status: snapshot.status,
			includedCredits: snapshot.includedCredits,
			payAsYouGoLimitMicros: null,
		};
		// A member's costly call says nothing about background turns.
		expect(await hold("person", 90, "member-1")).toMatchObject({
			allowed: false,
		});
		expect(await turn("tedi-1")).toEqual({ allowed: true });
		// Overlapping calls of one wake: the small one fits, the main one does not.
		expect(
			await Promise.all([hold("small", 1), hold("main", 40)]),
		).toMatchObject([{ allowed: true }, { allowed: false }]);
		expect(await Promise.all([turn("tedi-1"), turn("tedi-2")])).toEqual([
			refused,
			refused,
		]);
		// No time limit lifts it; enough credits or a new period does.
		vi.setSystemTime("2026-11-20T00:00:00.000Z");
		expect(await turn("tedi-1")).toEqual(refused);
		getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			...left(41),
		});
		wallet.refresh();
		expect(await turn("tedi-2")).toEqual({ allowed: true });
		getCreditPoolSnapshot.mockResolvedValueOnce({
			...snapshot,
			periodStart: "2026-11-20T00:00:00.000Z",
		});
		wallet.refresh();
		expect(await turn("tedi-2")).toEqual({ allowed: true });
	});

	it("flushes one group per subject and retries a failed flush under the same flush id", async () => {
		await wallet.charge(member("run-1"));
		await wallet.charge({ ...member("run-2"), userId: "member-2" });
		wallet.settle({ eventId: "run-1", anonymousLoads: 1, namedLoads: 0 });
		// Three provider loads still count as one tool run.
		wallet.settle({ eventId: "run-2", anonymousLoads: 2, namedLoads: 1 });
		postWalletFlush.mockRejectedValueOnce(new Error("D1 busy"));
		await wallet.alarm();
		vi.setSystemTime(Date.now() + 60_000);
		await wallet.alarm();
		const [failed, retried] = postWalletFlush.mock.calls.map(
			([, call]) => call as { flushId: string; groups: object[] },
		);
		expect(retried!.flushId).toBe(failed!.flushId);
		expect(retried!.groups).toEqual([
			expect.objectContaining({
				userId: "member-1",
				credits: 1,
				anonymousLoads: 1,
				namedLoads: 0,
			}),
			expect.objectContaining({
				userId: "member-2",
				credits: 1,
				anonymousLoads: 2,
				namedLoads: 1,
			}),
		]);
		// Flushed credits are in D1 now; the wallet stops counting them.
		await wallet.alarm();
		expect(postWalletFlush).toHaveBeenCalledTimes(2);
		expect(await wallet.charge(member("run-3"))).toMatchObject({
			allowed: true,
		});
	});
	it("posts a settled model call to the pool within a minute, also when it settles during a flush", async () => {
		const storage = fakeStorage();
		wallet = new BillingWallet(storage, {
			CORE_DATABASE_URL: "postgres://unused/tedix",
		});
		const alarmDelay = async () => (await storage.getAlarm())! - Date.now();
		await holdForWork("first");
		await holdForWork("second");
		// Calls still in flight wait for the ordinary window.
		expect(await alarmDelay()).toBe(5 * 60_000);
		await wallet.settleHold({ holdId: "hold-first", providerCostMicros: 1 });
		expect(await alarmDelay()).toBeLessThan(60_000);
		postWalletFlush.mockImplementationOnce(async () => {
			await wallet.settleHold({ holdId: "hold-second", providerCostMicros: 1 });
		});
		await wallet.alarm();
		expect(await alarmDelay()).toBeLessThan(60_000);
		await holdForWork("third");
		await wallet.alarm();
		expect(postWalletFlush).toHaveBeenCalledTimes(2);
		expect(await alarmDelay()).toBe(5 * 60_000);
	});
	it("counts tool runs against a Work budget at their real price", async () => {
		getCreditBudgetsForWorkItem.mockResolvedValue([
			{
				id: "budget-project",
				scopeType: "project",
				scopeId: "project-1",
				limitMicros: 2_000_000,
				mode: "stop",
				alertedPercent: 0,
			},
		]);
		const run = (eventId: string) =>
			wallet.charge({ ...member(eventId), workItemId: "work-1" });
		// The pool has 2 credits too, so widen it: the budget must be what stops spend.
		getCreditPoolSnapshot.mockResolvedValue({
			...snapshot,
			...left(100),
		});
		const spent = () =>
			wallet.budgetSpend({ budgetIds: ["budget-project"] })["budget-project"];
		const flushRun = async (eventId: string) => {
			expect(await run(eventId)).toMatchObject({ allowed: true });
			wallet.settle({ eventId, anonymousLoads: 1, namedLoads: 0 });
			await wallet.alarm();
			return spent();
		};
		getToolRunAllowance.mockResolvedValue({
			used: 0,
			included: 1,
			creditsPerRun: 0.1,
			chargedCredits: 0,
		});
		expect(await flushRun("run-free")).toBe(0);
		getToolRunAllowance.mockResolvedValue({
			used: 1,
			included: 1,
			creditsPerRun: 0.1,
			chargedCredits: 0,
		});
		expect(await flushRun("run-above")).toBe(100_000);
		expect(await holdForWork("call-1")).toMatchObject({ allowed: true });
		expect(await run("run-1")).toMatchObject({ allowed: true });
		// 1.1 of 2 credits: no room for another whole credit, but runs go on.
		expect(await holdForWork("call-over")).toMatchObject({
			code: "work_budget_exhausted",
		});
		getCreditBudgetsForWorkItem.mockResolvedValue([]);
		getCreditPoolSnapshot.mockResolvedValue(snapshot);
	});
	it("refuses runs and calls once a Work budget is used up, and keeps flushed spend", async () => {
		getCreditBudgetsForWorkItem.mockResolvedValue([
			{
				id: "budget-project",
				scopeType: "project",
				scopeId: "project-1",
				limitMicros: 1_000_000,
				mode: "stop",
				alertedPercent: 0,
			},
		]);
		getCreditPoolSnapshot.mockResolvedValue({ ...snapshot, ...left(100) });
		getToolRunAllowance.mockResolvedValue({
			used: 0,
			included: 20,
			creditsPerRun: 0.1,
			chargedCredits: 0,
		});
		const run = (eventId: string) =>
			wallet.charge({ ...member(eventId), workItemId: "work-1" });
		expect(await run("run-1")).toMatchObject({ allowed: true });
		expect(await holdForWork("call-1")).toMatchObject({ allowed: true });
		expect(await run("run-2")).toEqual({
			allowed: false,
			code: "work_budget_exhausted",
			budget: { scopeType: "project", scopeId: "project-1" },
		});
		// Spend without a Work Item is not counted against Work budgets.
		expect(await wallet.charge(member("run-other"))).toMatchObject({
			allowed: true,
		});
		// Flushed spend still counts: the budget stays spent after the flush.
		wallet.settle({ eventId: "run-1", anonymousLoads: 1, namedLoads: 0 });
		await wallet.settleHold({ holdId: "hold-call-1", providerCostMicros: 1 });
		await wallet.alarm();
		expect(wallet.budgetSpend({ budgetIds: ["budget-project"] })).toEqual({
			"budget-project": 1_000_000,
		});
		expect(await holdForWork("call-2")).toMatchObject({
			code: "work_budget_exhausted",
		});
		getCreditPoolSnapshot.mockResolvedValue(snapshot);
		getCreditBudgetsForWorkItem.mockResolvedValue([]);
	});
	it("refuses a hold against a zero-limit stop budget without queueing an alert", async () => {
		getCreditBudgetsForWorkItem.mockResolvedValue([
			{
				id: "budget-zero",
				scopeType: "project",
				scopeId: "project-1",
				limitMicros: 0,
				mode: "stop",
				alertedPercent: 0,
			},
		]);
		expect(await holdForWork("zero")).toMatchObject({
			allowed: false,
			code: "work_budget_exhausted",
		});
		await wallet.alarm();
		expect(deliverCreditBudgetAlert).not.toHaveBeenCalled();
		getCreditBudgetsForWorkItem.mockResolvedValue([]);
	});
});
