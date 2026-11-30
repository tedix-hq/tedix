import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CalendarOwnerStore } from "./calendar-owner-store";
import type { WorkspaceStorage } from "./runtime";

function storage(db = new Database(":memory:")): WorkspaceStorage {
	return {
		exec: <T>(sql: string, ...params: unknown[]) =>
			db.prepare(sql).all(...(params as never[])) as T[],
		run: (sql, ...params) => void db.prepare(sql).run(...(params as never[])),
		get: () => undefined,
		put: () => {},
		delete: () => {},
	};
}

const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const delegation = {
	id: "d1",
	ownerUserId: "alice",
	tediId: "t",
	skillId: "s",
	resourceId: "r",
	operations: ["calendar.write"],
	expiresAt: "2026-12-30T00:00:00.000Z",
	revokedAt: null,
};

function seeded() {
	const store = new CalendarOwnerStore(storage());
	store.putDelegation(delegation);
	store.schedule({
		deliveryId: "x1",
		configurationId: "c1",
		delegationId: "d1",
		ownerUserId: "alice",
		operation: "calendar.write",
		dueAt: "2026-11-30T10:00:00.000Z",
	});
	return store;
}

describe("calendar owner store delivery", () => {
	test("replayed schedule and claim keep one delivery and one fence", () => {
		const store = seeded();
		expect(
			store.schedule({
				deliveryId: "x1",
				configurationId: "c1",
				delegationId: "d1",
				ownerUserId: "alice",
				operation: "calendar.write",
				dueAt: "later",
			}),
		).toBe("exists");
		const me = { userId: "alice", claimId: "a" };
		expect(store.claim("x1", me, NOW)).toEqual({
			status: "claimed",
			fence: 1,
			replay: false,
		});
		expect(store.claim("x1", me, NOW + 1)).toEqual({
			status: "claimed",
			fence: 1,
			replay: true,
		});
	});

	test("a duplicate claimant is held until the lease lapses, then the old claim is stale", () => {
		const store = seeded();
		store.claim("x1", { userId: "alice", claimId: "a" }, NOW);
		const other = { userId: "alice", claimId: "b" };
		expect(store.claim("x1", other, NOW + 1_000)).toEqual({ status: "held" });
		expect(store.claim("x1", other, NOW + 61_000)).toEqual({
			status: "claimed",
			fence: 2,
			replay: false,
		});
		expect(store.complete("x1", { claimId: "a", fence: 1 }, "late")).toBe(
			"stale",
		);
		expect(store.complete("x1", { claimId: "b", fence: 2 }, "sent")).toBe(
			"delivered",
		);
	});

	test("completion replays, and a delivered delivery is never claimed again", () => {
		const store = seeded();
		store.claim("x1", { userId: "alice", claimId: "a" }, NOW);
		const claim = { claimId: "a", fence: 1 };
		expect(store.complete("x1", claim, "sent")).toBe("delivered");
		expect(store.complete("x1", claim, "sent again")).toBe("replayed");
		expect(
			store.claim("x1", { userId: "alice", claimId: "z" }, NOW + 999_999),
		).toEqual({ status: "delivered", result: "sent" });
	});
});

describe("calendar owner store delegation", () => {
	test("a revoked delegation refuses the claim and a replayed copy cannot restore it", () => {
		const store = seeded();
		expect(
			store.revokeDelegation("d1", "alice", "2026-11-30T09:00:00.000Z"),
		).toBe(true);
		store.putDelegation(delegation);
		expect(store.delegations()[0]?.revokedAt).toBe("2026-11-30T09:00:00.000Z");
		expect(store.claim("x1", { userId: "alice", claimId: "a" }, NOW)).toEqual({
			status: "refused",
			reason: "delegation_revoked",
		});
	});

	test("another user can neither claim nor revoke", () => {
		const store = seeded();
		expect(store.claim("x1", { userId: "mallory", claimId: "m" }, NOW)).toEqual(
			{ status: "refused", reason: "wrong_user" },
		);
		expect(store.revokeDelegation("d1", "mallory", "t")).toBe(false);
		expect(store.delegations()[0]?.revokedAt).toBeNull();
	});

	test("expired, ungranted and missing delegations are refused", () => {
		const store = seeded();
		expect(
			store.claim(
				"x1",
				{ userId: "alice", claimId: "a" },
				Date.parse("2027-01-01T00:00:00.000Z"),
			),
		).toEqual({ status: "refused", reason: "delegation_expired" });
		store.schedule({
			deliveryId: "x2",
			configurationId: "c1",
			delegationId: "d1",
			ownerUserId: "alice",
			operation: "calendar.delete",
			dueAt: "t",
		});
		store.schedule({
			deliveryId: "x3",
			configurationId: "c1",
			delegationId: "nope",
			ownerUserId: "alice",
			operation: "calendar.write",
			dueAt: "t",
		});
		const me = { userId: "alice", claimId: "a" };
		expect(store.claim("x2", me, NOW)).toEqual({
			status: "refused",
			reason: "operation_not_granted",
		});
		expect(store.claim("x3", me, NOW)).toEqual({
			status: "refused",
			reason: "delegation_missing",
		});
	});

	test("an older configuration revision replayed later does not roll it back", () => {
		const store = new CalendarOwnerStore(storage());
		const row = {
			id: "c1",
			ownerUserId: "alice",
			revision: 2,
			mode: "active" as const,
			configuration: "{}",
			updatedAt: "t",
		};
		store.putConfiguration(row);
		store.putConfiguration({ ...row, revision: 1, mode: "preview" });
		expect(store.configurations()[0]).toMatchObject({
			revision: 2,
			mode: "active",
		});
		expect(
			store.readout(
				[{ ...row }],
				[{ id: "d", ownerUserId: "alice", revokedAt: null, expiresAt: "e" }],
			).differences,
		).toEqual(["delegation:d"]);
	});
});
