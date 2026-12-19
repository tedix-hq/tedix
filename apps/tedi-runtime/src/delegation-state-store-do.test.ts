import { Database } from "bun:sqlite";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import type { TediEntrustmentRow } from "@tedix/db/schema/earned-delegation-authority";
import type { TediRoleAssignmentRow } from "@tedix/db/schema/earned-delegation-roles";
import assert from "node:assert/strict";
import {
	DelegationStateDeniedError,
	DoDelegationStateStore,
} from "./delegation-state-store-do";

const owner = { orgId: "org-a", tediId: "tedi-a" };
const now = Date.parse("2026-12-01T10:00:00Z");
const at = new Date(now).toISOString();
const expiresAt = new Date(now + 20_000).toISOString();
const access = {
	...owner,
	entitlementEpoch: 5,
	entitlementExpiresAt: now + 60_000,
};
const rowOwner = { organizationId: owner.orgId, tediId: owner.tediId };
const role: TediRoleAssignmentRow = {
	...rowOwner,
	id: "role-1",
	roleTemplateId: "template-1",
	roleKey: "billing",
	roleName: "Billing",
	status: "active",
	careerStage: "shadow",
	assignedAt: at,
	stageChangedAt: at,
	endedAt: null,
	revision: 1,
	lastDecisionId: null,
	evidenceSnapshotHash: null,
	metadata: { source: "fixture" },
	createdAt: at,
	updatedAt: at,
};
const grant: TediEntrustmentRow = {
	...rowOwner,
	id: "grant-1",
	roleAssignmentId: role.id,
	activityId: "activity-1",
	level: "delegate",
	status: "active",
	scope: {
		actions: ["read"],
		toolIds: ["billing.list"],
		environments: ["sandbox"],
		spendPermission: "none",
		budgetPolicyId: null,
		constraints: {},
	},
	revision: 1,
	lastCertifiedAt: at,
	expiresAt,
	nextReviewAt: expiresAt,
	restrictedAt: null,
	reason: null,
	lastDecisionId: "decision-grant",
	activityVersion: 3,
	rubricHash: "rubric-sha",
	evidencePolicyHash: "policy-sha",
	evidenceSnapshotHash: "snapshot-sha",
	grantedByType: "user",
	grantedById: "reviewer",
	createdAt: at,
	updatedAt: at,
};
const envelope: DelegationAuthorityEnvelope = {
	version: "earned-delegation.v1",
	grantId: grant.id,
	grantRevision: grant.revision,
	decisionId: grant.lastDecisionId,
	activityId: grant.activityId,
	activityVersion: grant.activityVersion,
	taskFamily: "billing",
	riskLevel: "low",
	environment: "sandbox",
	allowedToolIds: grant.scope.toolIds,
	expiresAt,
};
const rotationDecision = "decision-rotate";
const endedRole: TediRoleAssignmentRow = {
	...role,
	status: "ended",
	endedAt: at,
	revision: 2,
	lastDecisionId: rotationDecision,
	evidenceSnapshotHash: "rotation-sha",
};
const nextRole: TediRoleAssignmentRow = {
	...role,
	id: "role-2",
	roleKey: "support",
	roleName: "Support",
	lastDecisionId: rotationDecision,
	evidenceSnapshotHash: "rotation-sha",
};
const revokedGrant: TediEntrustmentRow = {
	...grant,
	status: "revoked",
	restrictedAt: at,
	revision: 2,
	lastDecisionId: rotationDecision,
};
const deny = (fn: () => unknown, code: string) =>
	assert.throws(
		fn,
		(error) =>
			error instanceof DelegationStateDeniedError && error.code === code,
	);

function sqliteStorage(db: Database) {
	return {
		sql<T>(
			query: TemplateStringsArray,
			...values: (string | number | boolean | null)[]
		): T[] {
			return db.query(query.join("?")).all(...values) as T[];
		},
		transactionSync<T>(operation: () => T): T {
			return db.transaction(operation)();
		},
	};
}

const db = new Database(":memory:");
const storage = sqliteStorage(db);
let store = new DoDelegationStateStore(storage, owner);
const provision = {
	operationId: "initial-role",
	decisionId: null,
	changes: [{ kind: "role" as const, row: role, expectedRevision: null }],
};
const issueGrant = {
	operationId: "issue-grant",
	decisionId: grant.lastDecisionId,
	changes: [{ kind: "grant" as const, row: grant, expectedRevision: null }],
};
assert.deepEqual(store.apply(access, provision, now), { replayed: false });
assert.deepEqual(store.apply(access, issueGrant, now), { replayed: false });
const initial = store.read(access, now);
assert.deepEqual(initial, {
	owner,
	entitlementEpoch: 5,
	revision: 2,
	roles: [role],
	grants: [grant],
});
assert.equal(store.isCurrentGrant(access, envelope, now), true);
assert.equal(
	store.isCurrentGrant(access, { ...envelope, activityVersion: 2 }, now),
	false,
);
assert.equal(
	store.isCurrentGrant(access, envelope, Date.parse(expiresAt)),
	false,
);

const ownerEnvelope: DelegationAuthorityEnvelope = {
	...envelope,
	grantId: "owner-setting-1",
	grantRevision: 2,
	decisionId: "owner-permission:owner-setting-1",
	environment: "production",
	expiresAt: null,
};
const projection = {
	grantId: ownerEnvelope.grantId,
	grantRevision: ownerEnvelope.grantRevision,
	decisionId: ownerEnvelope.decisionId,
	activityId: ownerEnvelope.activityId,
	activityVersion: ownerEnvelope.activityVersion,
	taskFamily: ownerEnvelope.taskFamily,
	riskLevel: ownerEnvelope.riskLevel,
	expiresAt: null,
	level: "autonomous",
	tediId: owner.tediId,
	actionPatterns: grant.scope.actions,
	activityToolIds: grant.scope.toolIds,
	scope: { ...grant.scope, environments: ["production"] },
};
const permission = { orgId: owner.orgId, projection };
assert.equal(
	store.isCurrentGrant(access, ownerEnvelope, now, permission),
	true,
);
// A removed setting has no active projection. A changed setting or replaced
// activity cannot validate an envelope issued for its old revision.
assert.equal(store.isCurrentGrant(access, ownerEnvelope, now), false);
for (const changed of [
	{ ...projection, grantRevision: 3 },
	{ ...projection, activityVersion: 4 },
	{ ...projection, tediId: "tedi-b" },
]) {
	assert.equal(
		store.isCurrentGrant(access, ownerEnvelope, now, {
			...permission,
			projection: changed,
		}),
		false,
	);
}
assert.equal(
	store.isCurrentGrant(access, ownerEnvelope, now, {
		...permission,
		orgId: "org-b",
	}),
	false,
);

deny(() => store.read({ ...access, tediId: "tedi-b" }, now), "wrong_owner");
deny(
	() => store.isCurrentGrant({ ...access, orgId: "org-b" }, envelope, now),
	"wrong_owner",
);
deny(
	() => new DoDelegationStateStore(storage, { ...owner, tediId: "tedi-b" }),
	"wrong_owner",
);
deny(
	() => store.read({ ...access, entitlementExpiresAt: now }, now),
	"expired_entitlement",
);

const rotate = {
	operationId: "rotate",
	decisionId: rotationDecision,
	changes: [
		{ kind: "role" as const, row: nextRole, expectedRevision: null },
		{ kind: "role" as const, row: endedRole, expectedRevision: 1 },
		{ kind: "grant" as const, row: revokedGrant, expectedRevision: 1 },
	],
};
// Ending the role without revoking its grant rolls back the entire operation.
deny(
	() =>
		store.apply(
			access,
			{ ...rotate, changes: rotate.changes.slice(0, 2) },
			now,
		),
	"invalid_transition",
);
assert.deepEqual(store.read(access, now), initial);
assert.deepEqual(store.apply(access, rotate, now), { replayed: false });
const staleWriter = new DoDelegationStateStore(storage, owner);
deny(
	() =>
		staleWriter.apply(
			access,
			{
				...issueGrant,
				operationId: "late-certification",
				decisionId: "decision-late",
				changes: [
					{
						kind: "grant",
						expectedRevision: 1,
						row: { ...grant, revision: 2, lastDecisionId: "decision-late" },
					},
				],
			},
			now,
		),
	"revision_conflict",
);
assert.equal(staleWriter.isCurrentGrant(access, envelope, now), false);
assert.deepEqual(staleWriter.apply(access, issueGrant, now), {
	replayed: true,
});
assert.equal(staleWriter.isCurrentGrant(access, envelope, now), false);
deny(
	() =>
		store.apply(
			access,
			{ ...rotate, changes: rotate.changes.slice(0, 2) },
			now,
		),
	"operation_conflict",
);
const rotated = store.read(access, now);
assert.equal(rotated.revision, 3);
deny(
	() => store.restore(access, initial, initial.revision, now),
	"restore_conflict",
);

const restoreDb = new Database(":memory:");
const restored = new DoDelegationStateStore(sqliteStorage(restoreDb), owner);
deny(
	() => restored.restore(access, initial, rotated.revision, now),
	"restore_conflict",
);

const fresh = { ...access, entitlementEpoch: 6 };
deny(
	() =>
		store.apply(fresh, { ...rotate, changes: rotate.changes.slice(0, 2) }, now),
	"operation_conflict",
);
store = new DoDelegationStateStore(storage, owner);
deny(() => store.apply(access, rotate, now), "stale_entitlement");
deny(() => store.read(access, now), "stale_entitlement");
deny(
	() => store.restore(access, initial, initial.revision, now),
	"stale_entitlement",
);
const revoked = store.read(fresh, now);
assert.deepEqual(revoked.roles, [endedRole, nextRole]);
assert.deepEqual(revoked.grants, [revokedGrant]);
store.raiseEntitlementFloor(owner, 7);
deny(() => store.read(fresh, now), "stale_entitlement");

deny(
	() => restored.restore(fresh, initial, initial.revision, now),
	"restore_conflict",
);
deny(() => restored.read(access, now), "stale_entitlement");
deny(
	() =>
		restored.restore(
			fresh,
			{
				...revoked,
				grants: [{ ...revokedGrant, tediId: "tedi-b" }],
			},
			revoked.revision,
			now,
		),
	"wrong_owner",
);
assert.deepEqual(restored.read(fresh, now).roles, []);
restored.restore(fresh, revoked, revoked.revision, now);
restored.restore(
	fresh,
	{ ...revoked, roles: [...revoked.roles].reverse() },
	revoked.revision,
	now,
);
assert.deepEqual(restored.read(fresh, now), revoked);
assert.equal(restored.isCurrentGrant(fresh, envelope, now), false);
restoreDb.close();
db.close();
