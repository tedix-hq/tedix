import { describe, expect, it } from "vite-plus/test";
import { type MigrationInventory, planMigration } from "./plan-migration";

// Fictional organizations; the live inventory stays private.
type Org = MigrationInventory["organizations"][number];
const org = (
	id: string,
	overrides: Partial<Org> = {},
	account: Partial<Org["overview"]["account"]> = {},
	balance = { remainingIncludedCredits: 400, topUpCredits: 50 },
	plan: Org["overview"]["plan"]["key"] = "growth",
): Org => ({
	organizationId: id,
	name: id,
	contract: "no",
	overview: {
		account: {
			status: "active",
			billingMode: "stripe",
			hasPaidPlan: true,
			hasStripeCustomer: true,
			periodStart: "2026-11-10T00:00:00.000Z",
			periodEnd: "2026-12-10T00:00:00.000Z",
			...account,
		},
		plan: { key: plan },
		credits: balance,
	},
	topUps: [],
	...overrides,
});

describe("planMigration", () => {
	it("plans every organization without losing credits", () => {
		const result = planMigration(
			{
				capturedAt: "2026-12-01T00:00:00.000Z",
				organizations: [
					org(
						"internal",
						{},
						{ billingMode: "internal" },
						undefined,
						"enterprise",
					),
					org("held", { contract: "yes", ownerHold: true }),
					org("paid"),
					org(
						"big",
						{},
						{},
						{ remainingIncludedCredits: 250_000_000, topUpCredits: 0 },
					),
				],
			},
			{ noticeDays: 14 },
		);
		expect(result.ok).toBe(true);
		const [internal, held, paid, big] = result.rows;
		expect(internal).toMatchObject({
			status: "keep_internal",
			switchAt: null,
			grants: [],
		});
		expect(held).toMatchObject({
			status: "waiting_owner_approval",
			targetPlan: "enterprise",
		});
		// 10 Dec is under 14 days away, so the switch waits a period.
		expect(paid).toMatchObject({
			status: "scheduled",
			targetPlan: "startup",
			switchAt: "2027-01-10T00:00:00.000Z",
			creditsBefore: 450,
			creditsAfter: 450,
		});
		expect(paid!.grants).toEqual([
			expect.objectContaining({
				credits: 400,
				expiresAt: "2028-01-10T00:00:00.000Z",
			}),
		]);
		expect(big!.grants.map((g) => g.credits)).toEqual([
			100_000_000, 100_000_000, 50_000_000,
		]);
		expect(result.totals.carriedOver).toBe(400 + 400 + 250_000_000);
	});

	it("fails when an organization cannot be planned", () => {
		const result = planMigration(
			{
				capturedAt: "2026-12-01T00:00:00.000Z",
				organizations: [
					org("gone", {}, { status: "cancelled" }),
					org("paid"),
					org("paid"),
				],
			},
			{ noticeDays: 14 },
		);
		expect(result.ok).toBe(false);
		expect(result.blocked).toEqual(["gone", "paid"]);
	});
});
