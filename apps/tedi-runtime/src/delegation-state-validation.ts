import {
	DECISION_AUTHORITY_ACTOR_TYPES,
	ENTRUSTMENT_LEVELS,
	ENTRUSTMENT_STATUSES,
} from "@tedix/api-contract/schemas/earned-delegation";
import { TEDI_CAREER_STAGES } from "@tedix/api-contract/schemas/tedi-career-stage";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { TediEntrustmentRow } from "@tedix/db/schema/earned-delegation-entrustments";
import type { TediRoleAssignmentRow } from "@tedix/db/schema/earned-delegation-roles";

export interface Owner {
	orgId: string;
	tediId: string;
}
/** Who is calling, and the entitlement it was admitted under. */
export interface DelegationStateAccess extends Owner {
	/** Monotonic entitlement epoch from the API admission that sent this call. */
	entitlementEpoch: number;
	/** Epoch ms after which the admission no longer holds. */
	entitlementExpiresAt: number;
}
export type RowsByKind = {
	role: TediRoleAssignmentRow;
	grant: TediEntrustmentRow;
};
export type PrivateRecord =
	| { kind: "role"; row: RowsByKind["role"] }
	| { kind: "grant"; row: RowsByKind["grant"] };
export type Change = PrivateRecord & { expectedRevision: number | null };

export interface DelegationStateSnapshot {
	owner: Owner;
	entitlementEpoch: number;
	revision: number;
	roles: TediRoleAssignmentRow[];
	grants: TediEntrustmentRow[];
}

type Denial =
	| "wrong_owner"
	| "stale_entitlement"
	| "expired_entitlement"
	| "invalid_entitlement"
	| "operation_conflict"
	| "revision_conflict"
	| "invalid_transition"
	| "restore_conflict";

export class DelegationStateDeniedError extends Error {
	constructor(readonly code: Denial) {
		super(`Private delegation state access denied: ${code}`);
		this.name = "DelegationStateDeniedError";
	}
}

export function deny(code: Denial): never {
	throw new DelegationStateDeniedError(code);
}

export function assertOwner(expected: Owner, actual: Owner): void {
	if (actual.orgId !== expected.orgId || actual.tediId !== expected.tediId)
		deny("wrong_owner");
}

export function assertEntitlementEpoch(epoch: number): void {
	if (!Number.isSafeInteger(epoch) || epoch < 0) deny("invalid_entitlement");
}

export function assertEntitlement(
	epoch: number,
	expiresAt: number,
	now: number,
): void {
	assertEntitlementEpoch(epoch);
	if (!Number.isSafeInteger(expiresAt)) deny("invalid_entitlement");
	if (expiresAt <= now) deny("expired_entitlement");
}

export function validateRecord(record: PrivateRecord): void {
	if (!Number.isSafeInteger(record.row.revision) || record.row.revision < 1)
		deny("invalid_transition");
	if (record.kind === "role") {
		const role = record.row;
		if (
			!TEDI_CAREER_STAGES.includes(role.careerStage) ||
			(role.status !== "active" && role.status !== "ended") ||
			(role.status === "active") !== (role.endedAt === null) ||
			(role.careerStage !== "shadow" &&
				(!role.lastDecisionId || !role.evidenceSnapshotHash))
		)
			deny("invalid_transition");
	} else {
		const grant = record.row;
		if (
			!ENTRUSTMENT_LEVELS.includes(grant.level) ||
			!ENTRUSTMENT_STATUSES.includes(grant.status) ||
			!DECISION_AUTHORITY_ACTOR_TYPES.includes(grant.grantedByType) ||
			!grant.lastDecisionId ||
			!Number.isSafeInteger(grant.activityVersion) ||
			grant.activityVersion < 1
		)
			deny("invalid_transition");
	}
}

export function validateDecisionChanges(
	decisionId: string | null,
	changes: Change[],
): void {
	if (
		changes.length === 0 ||
		(decisionId === null &&
			(changes.length !== 1 ||
				changes[0]?.kind !== "role" ||
				changes[0].row.status !== "active" ||
				changes[0].row.careerStage !== "shadow" ||
				changes[0].expectedRevision !== null))
	)
		deny("invalid_transition");
}

export function validateChange(
	change: Change,
	old: RowsByKind[keyof RowsByKind] | undefined,
	decisionId: string | null,
): void {
	const { kind, row, expectedRevision } = change;
	if (
		(old?.revision ?? null) !== expectedRevision ||
		row.revision !== (expectedRevision ?? 0) + 1
	)
		deny("revision_conflict");
	if (row.lastDecisionId !== decisionId || old?.lastDecisionId === decisionId)
		deny("invalid_transition");
	if (
		kind === "role" &&
		old &&
		"roleKey" in old &&
		(old.status === "ended" ||
			old.roleKey !== change.row.roleKey ||
			old.assignedAt !== change.row.assignedAt)
	)
		deny("invalid_transition");
	if (
		kind === "grant" &&
		old &&
		"activityId" in old &&
		(old.activityId !== change.row.activityId ||
			old.roleAssignmentId !== change.row.roleAssignmentId)
	)
		deny("invalid_transition");
}

export function validateSnapshotRevision(
	snapshot: DelegationStateSnapshot,
	entitlementEpoch: number,
	currentRevision: number,
): void {
	if (
		snapshot.entitlementEpoch !== entitlementEpoch ||
		snapshot.revision !== currentRevision ||
		!Number.isSafeInteger(currentRevision) ||
		currentRevision < 0
	)
		deny("restore_conflict");
}

export function assertMatchingSnapshot(
	current: DelegationStateSnapshot,
	snapshot: DelegationStateSnapshot,
): void {
	const byId = (a: { id: string }, b: { id: string }) =>
		a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
	if (
		stableStringify(current) !==
		stableStringify({
			...snapshot,
			roles: [...snapshot.roles].sort(byId),
			grants: [...snapshot.grants].sort(byId),
		})
	)
		deny("restore_conflict");
}
