import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { organizations } from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";
import type { NewMcpPaymentEvent } from "../schema/mcp-payments";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listMcpPaymentAccounts,
	listMcpPaymentReservations,
	updateMcpPaymentReservationStatus,
	upsertMcpPaymentAccount,
	upsertMcpPaymentReservation,
} from "./mcp-payments";
import {
	insertSettledMcpPaymentEventWithinBudget,
	sumSettledMcpPaymentAmount,
} from "./mcp-payments-budget-guard";
import {
	getMcpPaymentSpendSummary,
	insertMcpPaymentEvent,
	listMcpPaymentEvents,
} from "./mcp-payments-events";
import {
	disableMcpPaymentPolicy,
	getEffectiveMcpPaymentPolicy,
	listMcpPaymentPolicies,
	upsertMcpPaymentPolicy,
} from "./mcp-payments-policies";

const ORG = "org-payments";
const TEDI = "tedi-payments";
const SINCE = "2026-08-01 00:00:00";
const GUARD = { maxAmount: "1.00", since: SINCE };
const page = { organizationId: ORG, limit: 10 };
const paymentScope = {
	organizationId: ORG,
	tediId: TEDI,
	appSlug: "paymesh-demo",
	toolId: "premium_research_brief",
	currency: "USDC",
	network: "solana:devnet",
};

let seq = 0;
function settledEvent(
	overrides: Partial<NewMcpPaymentEvent> = {},
): NewMcpPaymentEvent {
	seq += 1;
	return {
		...paymentScope,
		id: `evt-${seq}`,
		requirementId: `req-${seq}`,
		eventType: "payment_settled",
		status: "settled",
		asset: "USDC",
		amount: "0.40",
		recipient: "recipient-1",
		settled: true,
		...overrides,
	};
}

describe("MCP payments on Postgres", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	const batches: (readonly { sql: string; params: unknown[] }[])[] = [];
	beforeAll(async () => {
		({ db, close } = await createMigratedPostgres({
			onBatch: (statements) => batches.push(statements),
		}));
		await db.insert(organizations).values({
			id: ORG,
			name: "Payments",
			slug: "payments",
		});
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: TEDI,
			organizationId: ORG,
			name: "Tedi",
			slug: "tedi",
		});
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("enforces the settlement budget", async () => {
		const plain = await insertMcpPaymentEvent(db, settledEvent());
		const proof = { receipt: { verified: true } };
		const settle = () =>
			insertSettledMcpPaymentEventWithinBudget(
				db,
				settledEvent({ paymentProof: proof }),
				GUARD,
			);
		expect(await settle()).toBe(true);
		expect(await settle()).toBe(false);
		expect(
			await getMcpPaymentSpendSummary(db, {
				...page,
				appSlug: paymentScope.appSlug,
				since: SINCE,
			}),
		).toMatchObject([{ settledCount: 2, totalAmount: 0.8 }]);
		const events = await listMcpPaymentEvents(db, {
			...page,
			appSlug: paymentScope.appSlug,
		});
		expect(events.map((event) => event.id)).toContain(plain.id);
		expect(events.find((event) => event.id !== plain.id)).toMatchObject({
			paymentProof: proof,
			paymentResponse: null,
		});
	});

	it("admits only one concurrent settlement at the limit with overlapping guards", async () => {
		const appSlug = "concurrent-budget";
		const event = () => settledEvent({ appSlug, amount: "1.00" });
		batches.length = 0;
		const results = await Promise.all([
			insertSettledMcpPaymentEventWithinBudget(db, event(), GUARD),
			insertSettledMcpPaymentEventWithinBudget(db, event(), {
				...GUARD,
				since: "2026-09-01 00:00:00",
				toolId: paymentScope.toolId,
				tediId: TEDI,
			}),
		]);
		expect(results.sort()).toEqual([false, true]);
		// The fixture uses one session; also verify the lock is first
		// in each atomic batch so this catches its removal on real Postgres.
		expect(batches).toHaveLength(2);
		for (const [lock, insert] of batches) {
			expect(lock?.sql).toContain("pg_advisory_xact_lock(");
			expect(insert?.sql).toMatch(/^insert into/i);
		}
		expect(batches[0]?.[0]).toEqual(batches[1]?.[0]);
		expect(
			await sumSettledMcpPaymentAmount(db, {
				...paymentScope,
				appSlug,
				since: SINCE,
			}),
		).toBe(1);
	});

	it("upserts policies, accounts and reservations", async () => {
		await upsertMcpPaymentPolicy(db, {
			...paymentScope,
			id: "policy-1",
			maxAmount: "5.00",
		});
		expect(await getEffectiveMcpPaymentPolicy(db, paymentScope)).toMatchObject({
			id: "policy-1",
		});

		await upsertMcpPaymentAccount(db, {
			id: "account-1",
			organizationId: ORG,
			tediId: TEDI,
			appSlug: "paymesh-demo",
			label: "Ops wallet",
			network: "solana:devnet",
			asset: "USDC",
			publicAddress: "So11111111111111111111111111111111111111112",
		});
		expect(await listMcpPaymentAccounts(db, page)).toMatchObject([
			{ id: "account-1", status: "active" },
		]);

		const reservation = {
			...paymentScope,
			id: "reservation-1",
			requirementId: "req-res-1",
			accountId: "account-1",
			policyId: "policy-1",
			asset: "USDC",
			amount: "0.25",
			recipient: "recipient-1",
			expiresAt: "2027-01-01 00:00:00",
		};
		expect(await upsertMcpPaymentReservation(db, reservation)).toMatchObject({
			status: "reserved",
		});
		const settlement = {
			requirementId: reservation.requirementId,
			status: "settled" as const,
			settledEventId: "evt-settled",
		};
		expect(
			await updateMcpPaymentReservationStatus(db, {
				...settlement,
				organizationId: "other-org",
			}),
		).toBeNull();
		await updateMcpPaymentReservationStatus(db, {
			...settlement,
			organizationId: ORG,
		});
		await upsertMcpPaymentReservation(db, {
			...reservation,
			id: "reservation-2",
			requirementId: "req-res-2",
		});
		expect(
			await listMcpPaymentReservations(db, {
				...page,
				requirementId: reservation.requirementId,
			}),
		).toMatchObject([{ id: reservation.id, ...settlement }]);
		await disableMcpPaymentPolicy(db, {
			id: "policy-1",
			organizationId: ORG,
		});
		expect(await listMcpPaymentPolicies(db, page)).toMatchObject([
			{ id: "policy-1", enabled: false },
		]);
		expect(await getEffectiveMcpPaymentPolicy(db, paymentScope)).toBeNull();
	});
});
