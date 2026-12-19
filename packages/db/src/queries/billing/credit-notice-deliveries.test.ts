import { interactionDeckRoute } from "@tedix/api-contract/utils/deck-projection";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { byteOrderedText } from "../../core-store/dialect";
import { billingAccounts, billingPlanVersions } from "../../schema/billing";
import {
	billingCreditNoticeDeliveries,
	billingCreditNotices,
	billingMemberCreditNotices,
} from "../../schema/billing-credits";
import { organizationMembers } from "../../schema/organization-members";
import { organizations } from "../../schema/organizations";
import { projects } from "../../schema/projects";
import { workInteractions } from "../../schema/work-interactions";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPGlite } from "../../test/pglite-facade";
import {
	CREDIT_NOTICE_CARD_SCHEMA,
	deliverCreditNoticeDeckCard,
} from "./credit-notice-deck-card";
import {
	claimCreditNoticeDeliveries,
	markCreditNoticeDeliveryFailed,
	markCreditNoticeDeliverySent,
} from "./credit-notice-deliveries";
import { planCreditNoticeDeliveries } from "./credit-notice-delivery-plan";

const PERIOD_START = "2026-11-01T00:00:00.000Z";
const PERIOD_END = "2026-12-01T00:00:00.000Z";
const NOW = "2026-11-19T12:00:00.000Z";
const LATER = "2026-11-19T12:30:00.000Z";
const FX = {
	microUsdPerEur: 1_000_000,
	source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
	asOf: "2026-11-01",
};

async function setupStore(store: "d1" | "postgres") {
	let db: DbClient;
	let close: () => void | Promise<void>;
	/** Postgres round trips; D1 has no per-batch hook in the facade. */
	const rounds = { count: 0 };
	if (store === "postgres") {
		const fixture = await createMigratedPGlite({
			onBatch: () => rounds.count++,
		});
		db = fixture.db;
		close = fixture.close;
	} else {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		db = createDbClient(createD1Facade(sqlite));
		close = () => sqlite.close();
	}
	await db.insert(coreTable(db, organizations)).values([
		{ id: "org", name: "Willowbrook", slug: "willowbrook" },
		{ id: "other", name: "Other", slug: "other" },
	]);
	await db.insert(coreTable(db, projects)).values([
		{
			id: "p-old",
			orgId: "org",
			key: "OLD",
			name: "Oldest",
			createdAt: "2026-01-01T00:00:00.000Z",
		},
		{
			id: "p-new",
			orgId: "org",
			key: "NEW",
			name: "Newer",
			createdAt: "2026-06-01T00:00:00.000Z",
		},
	]);
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: "test-plan",
		planKey: "growth",
		version: 99,
		status: "active",
		name: "Growth",
		currency: "eur",
		monthlyPriceMicros: 200_000_000,
		annualPriceMicros: 2_000_000_000,
		maxTedis: 1,
		maxCronJobsPerTedi: 10,
		maxIterationsPerTask: 16,
		allowOverage: true,
		includedMonthlyCredits: 100,
		creditFx: FX,
		effectiveAt: "2026-01-01T00:00:00.000Z",
		createdAt: NOW,
	});
	await db.insert(coreTable(db, billingAccounts)).values(
		["org", "other"].map((organizationId) => ({
			organizationId,
			planVersionId: "test-plan",
			status: "active" as const,
			billingMode: "stripe" as const,
			overageEnabled: false,
			periodStart: PERIOD_START,
			periodEnd: PERIOD_END,
			createdAt: NOW,
			updatedAt: NOW,
		})),
	);
	for (const row of MEMBERS) await member(db, row);
	return { db, rounds, close };
}

const MEMBERS = [
	[
		"m1",
		"org",
		"d-owner",
		"u-owner",
		"owner@example.com",
		"owner",
		"active",
		"human",
	],
	[
		"m2",
		"org",
		"d-admin",
		"u-admin",
		"admin@example.com",
		"admin",
		"active",
		"human",
	],
	[
		"m3",
		"org",
		"d-pat",
		"u-pat",
		"pat@example.com",
		"member",
		"active",
		"human",
	],
	[
		"m4",
		"org",
		"d-gone",
		"u-gone",
		"gone@example.com",
		"admin",
		"suspended",
		"human",
	],
	[
		"m5",
		"org",
		"d-agent",
		"u-agent",
		"agent@example.com",
		"admin",
		"active",
		"external_agent",
	],
	["m6", "other", "d-x", "u-x", "x@example.com", "owner", "active", "human"],
] as const;

async function member(
	db: DbClient,
	row: (typeof MEMBERS)[number] | readonly string[],
) {
	const [id, organizationId, descopeUserId, userId, email, role, status, kind] =
		row;
	await db.insert(coreTable(db, organizationMembers)).values({
		id: id!,
		organizationId: organizationId!,
		descopeUserId: descopeUserId!,
		userId,
		email: email!,
		role: role as "owner",
		status: status as "active",
		kind: kind as "human",
	});
}

function helpers(db: DbClient) {
	const deliveries = coreTable(db, billingCreditNoticeDeliveries);
	return {
		notice: (threshold: number, periodStart = PERIOD_START) =>
			db.insert(coreTable(db, billingCreditNotices)).values({
				organizationId: "org",
				periodStart,
				threshold,
				reachedAt: NOW,
			}),
		memberNotice: (threshold: number, userId = "d-pat") =>
			db.insert(coreTable(db, billingMemberCreditNotices)).values({
				organizationId: "org",
				periodStart: PERIOD_START,
				userId,
				threshold,
				reachedAt: NOW,
			}),
		deliveries: () =>
			db
				.select({
					id: deliveries.id,
					channel: deliveries.channel,
					subjectKey: deliveries.subjectKey,
					recipientUserId: deliveries.recipientUserId,
					status: deliveries.status,
					attemptCount: deliveries.attemptCount,
				})
				.from(deliveries)
				.orderBy(byteOrderedText(db, deliveries.id)),
		cards: async () => {
			const interactions = coreTable(db, workInteractions);
			const rows = await db
				.select({
					targetId: interactions.targetId,
					projectId: interactions.projectId,
					subject: interactions.subject,
					prompt: interactions.prompt,
					expiresAt: interactions.expiresAt,
					metadata: interactions.metadata,
				})
				.from(interactions);
			return rows.filter(
				(row) => row.metadata.schema === CREDIT_NOTICE_CARD_SCHEMA,
			);
		},
	};
}

const lease = (now: string) => ({
	now,
	leaseExpiresAt: new Date(Date.parse(now) + 5 * 60_000).toISOString(),
	limit: 100,
});

for (const store of ["d1", "postgres"] as const)
	describe(`credit notice deliveries on ${store}`, () => {
		let db: DbClient;
		let rounds: { count: number };
		let close: () => void | Promise<void>;
		let h: ReturnType<typeof helpers>;
		// Work interactions cannot be deleted, so every case gets its own store.
		beforeEach(async () => {
			({ db, rounds, close } = await setupStore(store));
			h = helpers(db);
		}, 60_000);
		afterEach(() => close?.());

		it("queues one Deck card and one email per active owner and admin, once", async () => {
			const { notice, deliveries } = h;
			await notice(80);
			rounds.count = 0;
			expect(await planCreditNoticeDeliveries(db, { now: NOW })).toEqual({
				notices: 1,
				queued: 4,
				stale: 0,
			});
			// Notices, recipients, then every row and stamp in one write.
			if (store === "postgres") expect(rounds.count).toBe(3);
			expect(
				(await deliveries()).map((row) => [row.channel, row.recipientUserId]),
			).toEqual([
				["deck", "u-admin"],
				["deck", "u-owner"],
				["email", "u-admin"],
				["email", "u-owner"],
			]);
			const notices = coreTable(db, billingCreditNotices);
			expect(
				await db
					.select({ plannedAt: notices.deliveriesPlannedAt })
					.from(notices)
					.where(eq(notices.threshold, 80)),
			).toEqual([{ plannedAt: NOW }]);

			// Planning again, or a new admin later, adds nothing for this notice.
			await member(db, [
				"m7",
				"org",
				"d-new",
				"u-new",
				"new@example.com",
				"admin",
				"active",
				"human",
			]);
			expect(await planCreditNoticeDeliveries(db, { now: LATER })).toEqual({
				notices: 0,
				queued: 0,
				stale: 0,
			});
			expect(await deliveries()).toHaveLength(4);

			// The 100% notice in the same period is its own delivery.
			await notice(100);
			expect(
				(await planCreditNoticeDeliveries(db, { now: LATER })).queued,
			).toBe(6);
			expect(await deliveries()).toHaveLength(10);
		});

		it("puts one Deck card per admin, and a retried card is not repeated", async () => {
			const { notice, cards } = h;
			await notice(100);
			await planCreditNoticeDeliveries(db, { now: NOW });
			const { claimed } = await claimCreditNoticeDeliveries(db, lease(NOW));
			const deck = claimed.filter((row) => row.channel === "deck");
			expect(deck).toHaveLength(2);
			expect(deck[0]).toMatchObject({
				threshold: 100,
				organizationName: "Willowbrook",
				periodEnd: PERIOD_END,
			});

			const first = await deliverCreditNoticeDeckCard(db, {
				delivery: deck[0]!,
				now: NOW,
			});
			// A worker that lost its "sent" mark retries the same row.
			const again = await deliverCreditNoticeDeckCard(db, {
				delivery: deck[0]!,
				now: LATER,
			});
			expect(again).toBe(first);
			await deliverCreditNoticeDeckCard(db, { delivery: deck[1]!, now: NOW });

			const rows = await cards();
			expect(rows.map((row) => row.targetId).sort()).toEqual([
				"u-admin",
				"u-owner",
			]);
			const card = rows[0]!;
			expect(card).toMatchObject({
				projectId: "p-old",
				subject: "Willowbrook has used 100% of this month's credits",
				expiresAt: PERIOD_END,
			});
			expect(card.prompt).toContain(
				"[Settings › Billing › Usage](/admin/billing)",
			);
			const route = interactionDeckRoute(
				{
					kind: "question",
					subject: card.subject,
					prompt: card.prompt,
					dueAt: null,
					targetType: "user",
					metadata: card.metadata,
				},
				undefined,
				undefined,
				new Date(NOW),
			);
			expect(route.route.destination).toBe("deck");
			expect(route.kind).toBe("decision");
		});

		it("never claims a sent row again and retries a failed one after its wait", async () => {
			const { notice, deliveries } = h;
			await notice(80);
			await planCreditNoticeDeliveries(db, { now: NOW });
			rounds.count = 0;
			const { claimed } = await claimCreditNoticeDeliveries(db, lease(NOW));
			expect(claimed).toHaveLength(4);
			// Expiry and lease in one write, then the display context.
			if (store === "postgres") expect(rounds.count).toBe(2);
			// A held lease keeps a parallel worker away.
			expect(
				(await claimCreditNoticeDeliveries(db, lease(NOW))).claimed,
			).toHaveLength(0);

			const [failedRow, ...rest] = claimed;
			for (const row of rest)
				await markCreditNoticeDeliverySent(db, {
					id: row.id,
					deliveryRef: "ref",
					now: NOW,
				});
			await markCreditNoticeDeliveryFailed(db, {
				id: failedRow!.id,
				error: "smtp unavailable",
				nextAttemptAt: LATER,
				now: NOW,
			});
			expect(
				(await claimCreditNoticeDeliveries(db, lease(NOW))).claimed,
			).toHaveLength(0);
			const retry = await claimCreditNoticeDeliveries(db, lease(LATER));
			expect(retry.claimed.map((row) => row.id)).toEqual([failedRow!.id]);
			expect(
				(await deliveries()).filter((row) => row.status === "sent"),
			).toHaveLength(3);
		});

		it("reclaims a row whose lease lapsed", async () => {
			const { notice } = h;
			await notice(80);
			await planCreditNoticeDeliveries(db, { now: NOW });
			await claimCreditNoticeDeliveries(db, lease(NOW));
			const lapsed = new Date(Date.parse(NOW) + 6 * 60_000).toISOString();
			expect(
				(await claimCreditNoticeDeliveries(db, lease(lapsed))).claimed,
			).toHaveLength(4);
		});

		it("dead-letters after the attempt ceiling", async () => {
			const { notice, deliveries } = h;
			await notice(80);
			await planCreditNoticeDeliveries(db, { now: NOW });
			const { claimed } = await claimCreditNoticeDeliveries(db, lease(NOW));
			await markCreditNoticeDeliveryFailed(db, {
				id: claimed[0]!.id,
				error: "no",
				nextAttemptAt: NOW,
				now: NOW,
				maxAttempts: 1,
			});
			expect(
				(await deliveries()).find((row) => row.id === claimed[0]!.id),
			).toMatchObject({ status: "dead", attemptCount: 1 });
		});

		it("sends nothing for a notice from an ended period", async () => {
			const { notice, deliveries } = h;
			await notice(80, "2026-10-01T00:00:00.000Z");
			expect(await planCreditNoticeDeliveries(db, { now: NOW })).toEqual({
				notices: 1,
				queued: 0,
				stale: 1,
			});
			expect(await deliveries()).toHaveLength(0);

			// Rows queued this period expire once the month resets.
			await notice(100);
			await planCreditNoticeDeliveries(db, { now: NOW });
			const accounts = coreTable(db, billingAccounts);
			await db
				.update(accounts)
				.set({ periodStart: PERIOD_END, periodEnd: "2027-01-01T00:00:00.000Z" })
				.where(eq(accounts.organizationId, "org"));
			const result = await claimCreditNoticeDeliveries(
				db,
				lease("2026-12-01T00:05:00.000Z"),
			);
			expect(result).toEqual({ claimed: [], expired: 4 });
			expect(new Set((await deliveries()).map((row) => row.status))).toEqual(
				new Set(["expired"]),
			);
		});

		it("queues a member-cap notice to the capped member and the billing admins", async () => {
			const { memberNotice, deliveries, cards } = h;
			await memberNotice(80);
			expect(await planCreditNoticeDeliveries(db, { now: NOW })).toEqual({
				notices: 1,
				queued: 6,
				stale: 0,
			});
			expect(
				(await deliveries()).map((row) => [
					row.channel,
					row.subjectKey,
					row.recipientUserId,
				]),
			).toEqual([
				["deck", "d-pat", "u-admin"],
				["deck", "d-pat", "u-owner"],
				["deck", "d-pat", "u-pat"],
				["email", "d-pat", "u-admin"],
				["email", "d-pat", "u-owner"],
				["email", "d-pat", "u-pat"],
			]);

			const { claimed } = await claimCreditNoticeDeliveries(db, lease(NOW));
			const mine = claimed.find((row) => row.recipientUserId === "u-pat")!;
			const admins = claimed.find(
				(row) => row.recipientUserId === "u-owner" && row.channel === "deck",
			)!;
			expect(mine).toMatchObject({
				recipientIsSubject: true,
				memberLabel: "pat@example.com",
			});
			expect(admins).toMatchObject({
				recipientIsSubject: false,
				memberLabel: "pat@example.com",
			});

			await deliverCreditNoticeDeckCard(db, { delivery: mine, now: NOW });
			await deliverCreditNoticeDeckCard(db, { delivery: admins, now: NOW });
			const subjects = (await cards()).map((row) => row.subject);
			expect(subjects).toContain(
				"You have used 80% of your monthly member cap",
			);
			expect(subjects).toContain(
				"pat@example.com has used 80% of their monthly member cap",
			);
		});
	});
