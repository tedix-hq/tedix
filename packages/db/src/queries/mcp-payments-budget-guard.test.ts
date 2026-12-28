import { organizations } from "../schema-pg/tables/access";
import { mcpPaymentEvents } from "../schema-pg/tables/mcp";
import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { NewMcpPaymentEvent } from "../schema/mcp-payments";
import { insertSettledMcpPaymentEventWithinBudget } from "./mcp-payments-budget-guard";

const ORG = "org-budget";
async function makeDb() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.pg
		.insert(organizations)
		.values({ id: ORG, name: ORG, slug: ORG });
	return fixture;
}

let seq = 0;
function settledEvent(
	overrides: Partial<NewMcpPaymentEvent> = {},
): NewMcpPaymentEvent {
	seq += 1;
	return {
		id: `evt-${seq}`,
		requirementId: `req-${seq}`,
		eventType: "payment_settled",
		status: "settled",
		protocol: "x402",
		mode: "mock",
		network: "solana:devnet",
		asset: "USDC",
		currency: "USDC",
		amount: "0.40",
		recipient: "recipient-1",
		appSlug: "paymesh-demo",
		organizationId: ORG,
		toolId: "premium_research_brief",
		settled: true,
		...overrides,
	} as NewMcpPaymentEvent;
}

const GUARD = {
	maxAmount: "1.00",
	since: "2026-08-01 00:00:00",
};

describe("insertSettledMcpPaymentEventWithinBudget", () => {
	it("settles while the window spend stays within the ceiling", async () => {
		const { db, pg } = await makeDb();
		expect(
			await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD),
		).toBe(true);
		expect(
			await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD),
		).toBe(true);
		expect(await pg.$count(mcpPaymentEvents)).toBe(2);
	});

	it("rejects the settlement that would cross the ceiling", async () => {
		const { db, pg } = await makeDb();
		// 0.40 + 0.40 = 0.80 settles; the third (1.20 projected) must not.
		await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD);
		await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD);
		expect(
			await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD),
		).toBe(false);
		expect(await pg.$count(mcpPaymentEvents)).toBe(2);
	});

	it("ignores spend outside the budget window", async () => {
		const { db, pg } = await makeDb();
		await pg.insert(mcpPaymentEvents).values({
			...settledEvent(),
			amount: "99",
			createdAt: "2026-07-01 00:00:00",
		});
		expect(
			await insertSettledMcpPaymentEventWithinBudget(db, settledEvent(), GUARD),
		).toBe(true);
	});

	it("scopes the window to the guarded tool when toolId is set", async () => {
		const { db } = await makeDb();
		await insertSettledMcpPaymentEventWithinBudget(
			db,
			settledEvent({ toolId: "other_tool", amount: "0.90" }),
			GUARD,
		);
		expect(
			await insertSettledMcpPaymentEventWithinBudget(
				db,
				settledEvent({ amount: "0.90" }),
				{ ...GUARD, toolId: "premium_research_brief" },
			),
		).toBe(true);
	});

	it("only counts settled spend toward the ceiling", async () => {
		const { db } = await makeDb();
		await insertSettledMcpPaymentEventWithinBudget(
			db,
			settledEvent({ amount: "0.90" }),
			GUARD,
		);
		// A rejected event in the window must not consume budget.
		expect(
			await insertSettledMcpPaymentEventWithinBudget(
				db,
				settledEvent({
					amount: "0.05",
					eventType: "payment_rejected",
					status: "rejected",
					settled: false,
				} as Partial<NewMcpPaymentEvent>),
				GUARD,
			),
		).toBe(true);
		expect(
			await insertSettledMcpPaymentEventWithinBudget(
				db,
				settledEvent({ amount: "0.05" }),
				GUARD,
			),
		).toBe(true);
	});

	it("requires an organizationId", async () => {
		const { db } = await makeDb();
		await expect(
			insertSettledMcpPaymentEventWithinBudget(
				db,
				settledEvent({ organizationId: null }),
				GUARD,
			),
		).rejects.toThrow(/organizationId/);
	});
});
