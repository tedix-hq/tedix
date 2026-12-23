import { Database } from "bun:sqlite";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import type { TediEntrustmentRow } from "@tedix/db/schema/earned-delegation-entrustments";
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
const store = new DoDelegationStateStore(storage, owner);
store.apply(
	access,
	{
		operationId: "initial-role",
		decisionId: null,
		changes: [{ kind: "role", row: role, expectedRevision: null }],
	},
	now,
);
const issueGrant = {
	operationId: "issue-grant",
	decisionId: grant.lastDecisionId,
	changes: [{ kind: "grant" as const, row: grant, expectedRevision: null }],
};
store.apply(access, issueGrant, now);
const initial = store.read(access, now);
assert.deepEqual(initial, {
	owner,
	entitlementEpoch: access.entitlementEpoch,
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
for (const invalidPermission of [
	{ ...permission, orgId: "org-b" },
	{ ...permission, projection: { ...projection, activityVersion: 4 } },
	{ ...permission, projection: { ...projection, tediId: "tedi-b" } },
]) {
	assert.equal(
		store.isCurrentGrant(access, ownerEnvelope, now, invalidPermission),
		false,
	);
}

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

const incompleteRotation = {
	operationId: "rotate",
	decisionId: rotationDecision,
	changes: [
		{ kind: "role" as const, row: nextRole, expectedRevision: null },
		{ kind: "role" as const, row: endedRole, expectedRevision: 1 },
	],
};
const rotate = {
	...incompleteRotation,
	changes: [
		...incompleteRotation.changes,
		{ kind: "grant" as const, row: revokedGrant, expectedRevision: 1 },
	],
};
// Ending the role without revoking its grant rolls back the entire operation.
deny(() => store.apply(access, incompleteRotation, now), "invalid_transition");
assert.deepEqual(store.read(access, now), initial);
store.apply(access, rotate, now);
deny(
	() => store.restore(access, initial, initial.revision, now),
	"restore_conflict",
);

const lateCertification = {
	operationId: "late-certification",
	decisionId: "decision-late",
	changes: [
		{
			kind: "grant" as const,
			expectedRevision: grant.revision,
			row: { ...grant, revision: 2, lastDecisionId: "decision-late" },
		},
	],
};
const fresh = { ...access, entitlementEpoch: 6 };
// A rejected write still advances the persisted entitlement floor.
deny(() => store.apply(fresh, incompleteRotation, now), "operation_conflict");
const reopened = new DoDelegationStateStore(storage, owner);
deny(() => reopened.apply(access, rotate, now), "stale_entitlement");
deny(() => reopened.read(access, now), "stale_entitlement");
deny(
	() => reopened.restore(access, initial, initial.revision, now),
	"stale_entitlement",
);
deny(() => reopened.apply(fresh, lateCertification, now), "revision_conflict");
assert.deepEqual(reopened.apply(fresh, issueGrant, now), { replayed: true });
assert.equal(reopened.isCurrentGrant(fresh, envelope, now), false);
const revoked = reopened.read(fresh, now);
assert.deepEqual(revoked, {
	owner,
	entitlementEpoch: fresh.entitlementEpoch,
	revision: 3,
	roles: [endedRole, nextRole],
	grants: [revokedGrant],
});
reopened.raiseEntitlementFloor(owner, 7);
deny(() => reopened.read(fresh, now), "stale_entitlement");

const restoreDb = new Database(":memory:");
const restored = new DoDelegationStateStore(sqliteStorage(restoreDb), owner);
deny(
	() => restored.restore(access, initial, revoked.revision, now),
	"restore_conflict",
);
deny(
	() => restored.restore(fresh, initial, initial.revision, now),
	"restore_conflict",
);
const foreignGrantSnapshot = {
	...revoked,
	grants: [{ ...revokedGrant, tediId: "tedi-b" }],
};
deny(
	() => restored.restore(fresh, foreignGrantSnapshot, revoked.revision, now),
	"wrong_owner",
);
restored.restore(fresh, revoked, revoked.revision, now);
restored.restore(
	fresh,
	{ ...revoked, roles: [...revoked.roles].reverse() },
	revoked.revision,
	now,
);
assert.deepEqual(restored.read(fresh, now), revoked);
restoreDb.close();
db.close();
