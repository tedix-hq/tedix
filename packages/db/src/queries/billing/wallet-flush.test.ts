import { getCreditPoolSnapshot } from "./credit-pool";
import { postWalletFlush } from "./wallet-flush";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingPlanVersions,
	billingAccounts,
	billingProviderUsage,
} from "../../schema-pg/tables/billing";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getToolRunAllowance, settleOrgBillingMeters } from "./meters";
import { resetOrganizationCreditUsage } from "./organization-credit-usage-resets";
import { insertUsageResetGrant } from "./usage-reset-grants";

const now = "2026-07-27T12:00:00.000Z";
const periodEnd = "2026-08-01T00:00:00.000Z";
describe("wallet flush posting", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	let exec: (ddl: string) => Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		exec = (ddl) => fixture.engine.exec(ddl);
		await db
			.insert(organizations)
			.values({ id: "org-example", name: "Example", slug: "example" });
		await db.insert(billingPlanVersions).values({
			id: "plan-example",
			planKey: "growth",
			version: 9001,
			status: "active",
			name: "Example",
			includedMonthlyCredits: 100,
			maxTedis: 5,
			maxCronJobsPerTedi: 10,
			maxIterationsPerTask: 16,
			creditFx: {
				microUsdPerEur: 1000000,
				source: "https://example.test/fx",
				asOf: "2026-07-01",
			},
			effectiveAt: now,
			createdAt: now,
		});
		await db.insert(billingAccounts).values({
			organizationId: "org-example",
			planVersionId: "plan-example",
			status: "active",
			billingMode: "stripe",
			periodStart: "2026-07-01T00:00:00.000Z",
			periodEnd,
			createdAt: now,
			updatedAt: now,
		});
	}, 30000);
	afterAll(async () => {
		await close?.();
	});

	it("waives late wallet charges through the reset and posts newer usage just once", async () => {
		const organizationId = "org-reset";
		const start = Date.now() - 60_000;
		const end = start + 120_000;
		const iso = (ms: number) => new Date(ms).toISOString();
		const period = { periodStart: iso(start), periodEnd: iso(end) };
		await db.insert(organizations).values({
			id: organizationId,
			name: "Wallet Reset",
			slug: "wallet-reset",
		});
		await db.insert(billingAccounts).values({
			organizationId,
			planVersionId: "plan-example",
			status: "active",
			defaultMemberCapCredits: 100,
			...period,
		});
		await insertUsageResetGrant(db, {
			id: "grant",
			organizationId,
			grantedBy: "admin",
			grantedAt: iso(start),
			expiresAt: iso(end),
			reason: null,
		});
		const group = (kind: "ai" | "code_run", events: [number, number][]) => ({
			...period,
			kind,
			key: kind,
			tediId: null,
			userId: "wallet-member",
			firstAt: iso(events[0]![0]),
			credits: events.reduce((sum, [, credits]) => sum + credits, 0),
			anonymousLoads: kind === "code_run" ? events.length : 0,
			namedLoads: 0,
			runs: events.length,
			events,
		});
		const flushAt = iso(start + 90_000);
		const flush = (flushId: string, groups: ReturnType<typeof group>[]) =>
			postWalletFlush(db, { organizationId, flushId, now: flushAt, groups });
		const pool = () =>
			getCreditPoolSnapshot(db, { organizationId, now: flushAt });
		const settle = () =>
			settleOrgBillingMeters(db, { organizationId, now: flushAt });

		const reset = await resetOrganizationCreditUsage(db, {
			id: "reset",
			organizationId,
			periodStart: period.periodStart,
			now: iso(start + 60_000),
			actor: { id: "owner", type: "user" },
			useGrant: true,
		});
		expect(reset?.usageResetThroughMs).toEqual(expect.any(Number));
		const cutoff = reset!.usageResetThroughMs;
		expect(await pool()).toMatchObject({
			usedCredits: 0,
			usageResetThroughMs: cutoff,
		});

		await flush("only-older", [
			group("ai", [[cutoff - 1, 28]]),
			group("code_run", [[cutoff - 1, 0.1]]),
		]);
		expect(await settle()).toEqual({ chargedCredits: 0 });
		expect((await pool())?.usedCredits).toBe(0);

		const mixed = [
			group("ai", [
				[cutoff, 40],
				[cutoff + 1, 7],
			]),
			group("code_run", [
				[cutoff, 0.1],
				[cutoff + 1, 0.1],
			]),
		];
		await flush("mixed", mixed);
		await flush("mixed", mixed);
		expect(await settle()).toEqual({ chargedCredits: 1 });
		expect(await settle()).toEqual({ chargedCredits: 0 });
		expect(
			await getCreditPoolSnapshot(db, {
				organizationId,
				now: flushAt,
				subject: { userId: "wallet-member" },
			}),
		).toMatchObject({
			usedCredits: 8,
			memberUsedCredits: 7,
			breakdown: { ai: 7, toolRuns: 1 },
		});
		expect(
			await getToolRunAllowance(db, {
				organizationId,
				...period,
				usageResetThroughMs: cutoff,
			}),
		).toMatchObject({ used: 3, resetRuns: 2, chargedCredits: 1 });
		const evidence = await db
			.select()
			.from(billingProviderUsage)
			.where(eq(billingProviderUsage.organizationId, organizationId));
		expect(evidence.map((row) => row.quantity).sort()).toEqual([1, 2]);
	});

	it("posts multi-group flushes once and rolls credits back if provider evidence fails", async () => {
		const periodStart = "2026-07-01T00:00:00.000Z";
		const snapshot = () =>
			getCreditPoolSnapshot(db, { organizationId: "org-example", now });
		const before = await snapshot();
		const flush = {
			organizationId: "org-example",
			flushId: "flush",
			now,
			groups: [
				// Tool runs draw no credits at flush; the meter charges their
				// overage instead. Their provider rows still post.
				...Array.from({ length: 5 }, (_, i) => ({
					key: `group-${i}`,
					kind: "code_run" as const,
					tediId: null,
					userId: `member-${i}`,
					periodStart,
					periodEnd,
					credits: 3,
					anonymousLoads: 2,
					namedLoads: 1,
					runs: 3,
					firstAt: now,
				})),
				{
					key: "group-ai",
					kind: "ai" as const,
					tediId: null,
					userId: "member-ai",
					periodStart,
					periodEnd,
					credits: 7,
					anonymousLoads: 0,
					namedLoads: 0,
					runs: 2,
					firstAt: now,
				},
			],
		};
		await postWalletFlush(db, flush);
		await postWalletFlush(db, flush);
		const after = await snapshot();
		// Only the model-call group draws; the five code-run groups draw none.
		expect(before!.availableCredits - after!.availableCredits).toBe(7);
		const evidence = () =>
			db
				.select()
				.from(billingProviderUsage)
				.where(eq(billingProviderUsage.organizationId, "org-example"));
		const posted = await evidence();
		expect(posted).toHaveLength(10);
		expect(posted).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					quantity: 2,
					metadata: {
						surface: "gateway_model_code",
						identity: "anonymous",
						runs: 3,
					},
				}),
				expect.objectContaining({
					quantity: 1,
					metadata: {
						surface: "gateway_model_code",
						identity: "named",
						runs: 3,
					},
				}),
			]),
		);
		// Fail after consumption statements to prove the flush is atomic.
		await exec(`
    CREATE FUNCTION reject_wallet_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'provider evidence unavailable'; END; $$;
    CREATE TRIGGER reject_wallet_evidence BEFORE INSERT ON billing_provider_usage
    FOR EACH ROW EXECUTE FUNCTION reject_wallet_evidence();
   `);
		await expect(
			postWalletFlush(db, { ...flush, flushId: "rollback" }),
		).rejects.toThrow();
		expect((await snapshot())?.availableCredits).toBe(after?.availableCredits);
		expect(await evidence()).toHaveLength(10);
	});
});
