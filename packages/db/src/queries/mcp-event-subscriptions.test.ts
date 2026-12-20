import { coreTable } from "../core-store/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	mcpEventSubscriptions,
	type McpEventSubscriptionRow,
} from "../schema/mcp-event-subscriptions";
import {
	claimDueMcpEventSubscriptions,
	deleteMcpEventSubscription,
	getMcpEventSubscription,
	recordMcpEventDelivery,
	upsertMcpEventSubscription,
} from "./mcp-event-subscriptions";

const T0 = "2026-10-15T12:00:00.000Z";
const T1 = "2026-10-15T12:01:00.000Z";
const LATER = "2026-10-15T13:00:00.000Z";
const OWNER_LIMIT = 20;

async function fixture(observe?: Parameters<typeof createMigratedPostgres>[0]) {
	const fixture = await createMigratedPostgres(observe);
	onTestFinished(fixture.close);
	return fixture;
}

function params(
	id: string,
	organizationId = "org-a",
	overrides: Partial<Parameters<typeof upsertMcpEventSubscription>[1]> = {},
) {
	return {
		id,
		organizationId,
		ownerSubject: "user-1",
		mcpUrl: "https://tedix.mcp.example/mcp",
		eventName: "work.item.state_changed",
		arguments: { organization_id: organizationId },
		callbackUrl: "https://hooks.example/a",
		sealedCredential: "sealed",
		cursor: "wsc1.10",
		expiresAt: LATER,
		now: T0,
		...overrides,
	};
}

function delivery(claim: McpEventSubscriptionRow, now: string) {
	return {
		id: claim.id,
		organizationId: claim.organizationId,
		claimToken: claim.claimToken!,
		cursor: "wsc1.12",
		status: "active" as const,
		consecutiveFailures: 0,
		nextAttemptAt: now,
		rateWindowStartedAt: now,
		rateWindowCount: 1,
		lastDeliveredAt: now,
		lastStatus: 200,
		now,
	};
}

describe("MCP event webhook subscriptions", () => {
	it("stops claiming an unhealthy subscription until renewal resets its health", async () => {
		const { db } = await fixture();
		const subscription = params("sub-1");
		const nextPass = { now: T1, leaseUntil: LATER, limit: 1 };
		await upsertMcpEventSubscription(db, subscription);
		const [claim] = await claimDueMcpEventSubscriptions(db, {
			now: T0,
			leaseUntil: T1,
			limit: 1,
		});
		await recordMcpEventDelivery(db, {
			...delivery(claim!, T0),
			status: "unhealthy",
			consecutiveFailures: 6,
			lastStatus: 500,
		});
		expect(await claimDueMcpEventSubscriptions(db, nextPass)).toEqual([]);

		await upsertMcpEventSubscription(db, { ...subscription, now: T1 });
		expect(await claimDueMcpEventSubscriptions(db, nextPass)).toMatchObject([
			{ id: subscription.id, consecutiveFailures: 0, createdAt: T0 },
		]);
	});

	it("rejects a late result after renewal at the same timestamp", async () => {
		const { db } = await fixture();
		const subscription = params("sub-1");
		await upsertMcpEventSubscription(db, subscription);
		const [old] = await claimDueMcpEventSubscriptions(db, {
			now: T0,
			leaseUntil: T1,
			limit: 1,
		});
		await upsertMcpEventSubscription(db, {
			...subscription,
			cursor: "wsc1.20",
		});
		expect(await recordMcpEventDelivery(db, delivery(old!, T1))).toBe(false);
		expect(await getMcpEventSubscription(db, subscription)).toMatchObject({
			cursor: "wsc1.20",
		});
	});

	it("rejects expired claims and consumes the current claim exactly once", async () => {
		const { db } = await fixture();
		const subscription = params("sub-1");
		await upsertMcpEventSubscription(db, subscription);
		const [old] = await claimDueMcpEventSubscriptions(db, {
			now: T0,
			leaseUntil: T1,
			limit: 10,
		});
		const [current] = await claimDueMcpEventSubscriptions(db, {
			now: T1,
			leaseUntil: LATER,
			limit: 10,
		});
		expect(await recordMcpEventDelivery(db, delivery(old!, T1))).toBe(false);
		const result = delivery(current!, T1);
		expect(await recordMcpEventDelivery(db, result)).toBe(true);
		expect(
			await recordMcpEventDelivery(db, { ...result, cursor: "wsc1.99" }),
		).toBe(false);
		expect(await getMcpEventSubscription(db, subscription)).toMatchObject({
			cursor: result.cursor,
		});
	});

	it("rechecks admission atomically when a competitor takes the last slot", async () => {
		let competing = false;
		let competitorWrite: Promise<void> | undefined;
		const { db, engine } = await fixture((query) => {
			if (!competing || !/^insert into "mcp_event_subscriptions"/i.test(query))
				return;
			competing = false;
			competitorWrite = engine.exec(`INSERT INTO mcp_event_subscriptions
					(id, organization_id, owner_subject, mcp_url, event_name, arguments,
					callback_url, sealed_credential, cursor, next_attempt_at, expires_at, created_at, updated_at)
					SELECT 'competitor', organization_id, owner_subject, mcp_url, event_name,
					arguments, callback_url, sealed_credential, cursor, next_attempt_at, expires_at, created_at, updated_at
					FROM mcp_event_subscriptions WHERE id = 'sub-0'`);
		});
		const expired = params("expired", "org-a", { expiresAt: T1 });
		await upsertMcpEventSubscription(db, expired);
		for (let i = 0; i < OWNER_LIMIT - 1; i++)
			await upsertMcpEventSubscription(db, params(`sub-${i}`));
		// Land a competing registration after any preflight read, before the write.
		competing = true;
		expect(
			await upsertMcpEventSubscription(
				db,
				params("loser", "org-a", { now: T1 }),
			),
		).toBeNull();
		await competitorWrite;
		expect(
			await getMcpEventSubscription(db, params("competitor")),
		).not.toBeNull();
		expect(
			await db.select().from(coreTable(db, mcpEventSubscriptions)),
		).toHaveLength(OWNER_LIMIT + 1);
		expect(
			await upsertMcpEventSubscription(
				db,
				params("sub-0", "org-a", { now: T1 }),
			),
		).not.toBeNull();
		expect(
			await upsertMcpEventSubscription(db, {
				...expired,
				now: T1,
				expiresAt: LATER,
			}),
		).toBeNull();
		expect(
			await upsertMcpEventSubscription(
				db,
				params("other-org", "org-b", { now: T1 }),
			),
		).not.toBeNull();
		expect(
			await upsertMcpEventSubscription(
				db,
				params("other-owner", "org-a", { ownerSubject: "user-2", now: T1 }),
			),
		).not.toBeNull();
	});

	it("drains expired backlogs in bounded passes while claiming live rows", async () => {
		const { db } = await fixture();
		for (let i = 0; i < 205; i++)
			await upsertMcpEventSubscription(
				db,
				params(`expired-${i}`, i % 2 ? "org-a" : "org-b", {
					ownerSubject: `owner-${i}`,
					expiresAt: i % 2 ? T0 : T1,
				}),
			);
		await upsertMcpEventSubscription(db, params("live-a", "org-a"));
		await upsertMcpEventSubscription(db, params("live-b", "org-b"));
		await upsertMcpEventSubscription(
			db,
			params("future", "org-a", {
				now: LATER,
				expiresAt: "2026-10-15T14:00:00.000Z",
			}),
		);
		const claimedIds: string[] = [];
		for (const remainingExpired of [105, 5, 0]) {
			const claimed = await claimDueMcpEventSubscriptions(db, {
				now: T1,
				leaseUntil: LATER,
				limit: 1,
			});
			expect(claimed).toHaveLength(remainingExpired ? 1 : 0);
			claimedIds.push(...claimed.map((row) => row.id));
			const remaining = await db
				.select()
				.from(coreTable(db, mcpEventSubscriptions));
			expect(remaining).toHaveLength(remainingExpired + 3);
			if (remainingExpired === 0)
				expect(remaining.map((row) => row.id).sort()).toEqual([
					"future",
					"live-a",
					"live-b",
				]);
		}
		expect(claimedIds.sort()).toEqual(["live-a", "live-b"]);
	});

	it("scopes subscription reads and writes to their organization and owner", async () => {
		const { db } = await fixture();
		const subscription = params("sub-a");
		await upsertMcpEventSubscription(db, subscription);
		const [claim] = await claimDueMcpEventSubscriptions(db, {
			now: T0,
			leaseUntil: T1,
			limit: 1,
		});

		const otherOrganization = params(subscription.id, "org-b");
		const otherOwner = { ...subscription, ownerSubject: "user-2" };
		for (const other of [otherOrganization, otherOwner]) {
			expect(await getMcpEventSubscription(db, other)).toBeNull();
			expect(await deleteMcpEventSubscription(db, other)).toBe(false);
			expect(
				await upsertMcpEventSubscription(db, { ...other, cursor: "wsc1.99" }),
			).toBeNull();
		}
		expect(
			await recordMcpEventDelivery(db, {
				...delivery(claim!, T0),
				organizationId: otherOrganization.organizationId,
			}),
		).toBe(false);
		expect(await getMcpEventSubscription(db, subscription)).toEqual(claim);
		expect(await deleteMcpEventSubscription(db, subscription)).toBe(true);
	});
});
