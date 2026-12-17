import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
	DoSessionObjectiveStore,
	SessionObjectiveDeniedError,
	type SessionObjectiveAccess,
} from "./session-objective-store-do";

const db = new Database(":memory:");
const runner = {
	sql<T>(
		strings: TemplateStringsArray,
		...values: (string | number | boolean | null)[]
	): T[] {
		return db.query(strings.join("?")).all(...values) as T[];
	},
};
const owner = { orgId: "org-a", tediId: "tedi-a" };
const now = Date.parse("2026-11-30T12:00:00Z");
const access = (over: Partial<SessionObjectiveAccess> = {}) => ({
	...owner,
	entitlementEpoch: 5,
	entitlementExpiresAt: now + 60_000,
	...over,
});
const denied = (fn: () => unknown, code: string) =>
	assert.throws(
		fn,
		(e) => e instanceof SessionObjectiveDeniedError && e.code === code,
	);

let store = new DoSessionObjectiveStore(runner, owner);
const first = store.updateSessionState(
	access(),
	{
		opId: "op-1",
		userId: "u1",
		sessionKey: "s1",
		patch: { title: "Plan", pinned: true },
	},
	now,
);
assert.equal(first.replayed, false);
store.upsertObjective(
	access(),
	{
		opId: "op-2",
		objective: { id: "obj-1", title: "Keep app healthy", priority: 1 },
	},
	now,
);

// Restart: a fresh store over the same storage sees both, and replays are no-ops.
store = new DoSessionObjectiveStore(runner, owner);
assert.equal(store.listSessionStates(access(), "u1", now)[0]?.title, "Plan");
assert.equal(store.listObjectives(access(), now)[0]?.title, "Keep app healthy");
const replay = store.updateSessionState(
	access(),
	{
		opId: "op-1",
		userId: "u1",
		sessionKey: "s1",
		patch: { title: "Plan", pinned: true },
	},
	now + 5_000,
);
assert.equal(replay.replayed, true);
assert.deepEqual(replay.state, first.state);
denied(
	() =>
		store.updateSessionState(
			access(),
			{
				opId: "op-1",
				userId: "u1",
				sessionKey: "s1",
				patch: { title: "Other" },
			},
			now,
		),
	"operation_conflict",
);

// Wrong tedi / organization are denied and read nothing.
denied(
	() => store.listObjectives(access({ tediId: "tedi-b" }), now),
	"wrong_tedi",
);
denied(
	() => store.listSessionStates(access({ orgId: "org-b" }), "u1", now),
	"wrong_organization",
);

// Stale or expired entitlement is denied, including after a restart and after a revocation.
store.listObjectives(access({ entitlementEpoch: 7 }), now);
store = new DoSessionObjectiveStore(runner, owner);
denied(
	() => store.listObjectives(access({ entitlementEpoch: 6 }), now),
	"stale_entitlement",
);
denied(
	() =>
		store.listObjectives(
			access({ entitlementEpoch: 7, entitlementExpiresAt: now }),
			now,
		),
	"expired_entitlement",
);
store.raiseEntitlementFloor(9);
denied(
	() => store.listObjectives(access({ entitlementEpoch: 7 }), now),
	"stale_entitlement",
);
assert.equal(
	store.listObjectives(access({ entitlementEpoch: 9 }), now).length,
	1,
);

// Fill both tables to 600 rows, including deleted sessions that sort first.
const listAccess = access({ entitlementEpoch: 9 });
for (let index = 0; index < 599; index++) {
	const deleted = index < 50;
	store.updateSessionState(
		listAccess,
		{
			opId: `list-session-${index}`,
			userId: "u1",
			sessionKey: `list-session-${index}`,
			patch: { deleted, pinned: deleted },
		},
		now + 1,
	);
	store.upsertObjective(
		listAccess,
		{
			opId: `list-objective-${index}`,
			objective: { id: `list-objective-${index}`, title: "Test objective" },
		},
		now,
	);
}

const defaultSessions = store.listSessionStates(listAccess, "u1", now);
assert.equal(defaultSessions.length, 100);
assert.ok(defaultSessions.every((session) => session.deletedAt === null));
assert.equal(defaultSessions[0]?.sessionKey, "s1");
assert.equal(store.listObjectives(listAccess, now).length, 100);
const cappedSessions = store.listSessionStates(listAccess, "u1", now, 600);
assert.equal(cappedSessions.length, 500);
assert.ok(cappedSessions.every((session) => session.deletedAt === null));
assert.equal(store.listObjectives(listAccess, now, 600).length, 500);
assert.equal(store.listSessionStates(listAccess, "u1", now, 2.5).length, 2);
assert.equal(store.listObjectives(listAccess, now, -1).length, 1);
