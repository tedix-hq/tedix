import {
	DECISION_AUTHORITY_ACTOR_TYPES,
	ENTRUSTMENT_LEVELS,
	ENTRUSTMENT_STATUSES,
} from "@tedix/api-contract/schemas/earned-delegation";
import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import { TEDI_CAREER_STAGES } from "@tedix/api-contract/schemas/tedi-career-stage";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { ActiveDelegationEntrustmentProjection } from "@tedix/db/queries/earned-delegation/entrustment-projections";
import type { TediEntrustmentRow } from "@tedix/db/schema/earned-delegation-authority";
import type { TediRoleAssignmentRow } from "@tedix/db/schema/earned-delegation-roles";
import type { DoSqlRunner } from "./brain-bridge-do";
import type { SessionObjectiveAccess } from "./session-objective-store-do";

type Owner = Pick<SessionObjectiveAccess, "orgId" | "tediId">;
type Storage = DoSqlRunner & Pick<DurableObjectStorage, "transactionSync">;

type RowsByKind = { role: TediRoleAssignmentRow; grant: TediEntrustmentRow };
type PrivateRecord =
	| { kind: "role"; row: RowsByKind["role"] }
	| { kind: "grant"; row: RowsByKind["grant"] };
type Change = PrivateRecord & { expectedRevision: number | null };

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

function deny(code: Denial): never {
	throw new DelegationStateDeniedError(code);
}

/**
 * Owner-local storage for private role assignments and earned grants. The
 * caller must already have checked the shared activity, decision, evidence
 * and control policy. This store has no transport or live routing.
 */
export class DoDelegationStateStore {
	private readonly owner: Owner;

	constructor(
		private readonly storage: Storage,
		owner: Owner,
	) {
		this.owner = { ...owner };
		storage.transactionSync(() => {
			storage.sql`
				CREATE TABLE IF NOT EXISTS agent_delegation_owner (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					org_id TEXT NOT NULL,
					tedi_id TEXT NOT NULL,
					entitlement_epoch INTEGER NOT NULL,
					state_revision INTEGER
				)
			`;
			storage.sql`
				INSERT OR IGNORE INTO agent_delegation_owner
					(id, org_id, tedi_id, entitlement_epoch)
				VALUES (1, ${owner.orgId}, ${owner.tediId}, 0)
			`;
			const [bound] = storage.sql<{ org_id: string; tedi_id: string }>`
				SELECT org_id, tedi_id FROM agent_delegation_owner WHERE id = 1
			`;
			this.assertOwner({ orgId: bound!.org_id, tediId: bound!.tedi_id });
			storage.sql`
				CREATE TABLE IF NOT EXISTS agent_delegation_records (
					kind TEXT NOT NULL CHECK (kind IN ('role', 'grant')),
					id TEXT NOT NULL,
					record_key TEXT NOT NULL,
					status TEXT NOT NULL,
					role_assignment_id TEXT,
					body TEXT NOT NULL,
					PRIMARY KEY (kind, id),
					UNIQUE (kind, record_key)
				)
			`;
			storage.sql`
				CREATE UNIQUE INDEX IF NOT EXISTS agent_delegation_one_active_role
					ON agent_delegation_records (kind)
					WHERE kind = 'role' AND status = 'active'
			`;
			storage.sql`
				CREATE TABLE IF NOT EXISTS agent_delegation_operations (
					id TEXT PRIMARY KEY NOT NULL,
					fingerprint TEXT NOT NULL
				)
			`;
		});
	}

	private assertOwner(owner: Owner): void {
		if (owner.orgId !== this.owner.orgId || owner.tediId !== this.owner.tediId)
			deny("wrong_owner");
	}

	/** Persist the admission floor before opening a rollbackable state transaction. */
	private admit(access: SessionObjectiveAccess, now: number): void {
		this.assertOwner(access);
		const { entitlementEpoch, entitlementExpiresAt } = access;
		if (
			!Number.isSafeInteger(entitlementEpoch) ||
			entitlementEpoch < 0 ||
			!Number.isSafeInteger(entitlementExpiresAt)
		)
			deny("invalid_entitlement");
		if (entitlementExpiresAt <= now) deny("expired_entitlement");
		const [owner] = this.storage.sql<{ entitlement_epoch: number }>`
			SELECT entitlement_epoch FROM agent_delegation_owner WHERE id = 1
		`;
		if (entitlementEpoch < owner!.entitlement_epoch) deny("stale_entitlement");
		if (entitlementEpoch > owner!.entitlement_epoch)
			this.setFloor(entitlementEpoch);
	}

	private setFloor(epoch: number): void {
		this.storage.sql`
			UPDATE agent_delegation_owner SET entitlement_epoch = MAX(entitlement_epoch, ${epoch})
			WHERE id = 1
		`;
	}

	/** Called by the trusted owner control path when it invalidates admission. */
	raiseEntitlementFloor(owner: Owner, epoch: number): void {
		this.assertOwner(owner);
		if (!Number.isSafeInteger(epoch) || epoch < 0) deny("invalid_entitlement");
		this.setFloor(epoch);
	}

	private readRecord<K extends keyof RowsByKind>(
		kind: K,
		id: string,
	): RowsByKind[K] | undefined {
		const [record] = this.storage.sql<{ body: string }>`
			SELECT body FROM agent_delegation_records WHERE kind = ${kind} AND id = ${id}
		`;
		return record && (JSON.parse(record.body) as RowsByKind[K]);
	}

	private readSnapshot(entitlementEpoch: number): DelegationStateSnapshot {
		const roles: TediRoleAssignmentRow[] = [];
		const grants: TediEntrustmentRow[] = [];
		const records = this.storage.sql<{
			kind: PrivateRecord["kind"];
			body: string;
		}>`
			SELECT kind, body FROM agent_delegation_records ORDER BY id
		`;
		for (const { kind, body } of records) {
			if (kind === "role")
				roles.push(JSON.parse(body) as TediRoleAssignmentRow);
			else grants.push(JSON.parse(body) as TediEntrustmentRow);
		}
		return {
			owner: { ...this.owner },
			entitlementEpoch,
			revision: this.stateRevision() ?? 0,
			roles,
			grants,
		};
	}

	read(
		access: SessionObjectiveAccess,
		now = Date.now(),
	): DelegationStateSnapshot {
		this.admit(access, now);
		return this.readSnapshot(access.entitlementEpoch);
	}

	/**
	 * Check the grant revision after shared policy has approved the envelope.
	 * For an owner grant, the trusted caller must supply the matching projection
	 * from a fresh getActiveDelegationEntrustmentProjections read for this owner.
	 * The dispatch-time envelope alone cannot prove the setting is still on.
	 */
	isCurrentGrant(
		access: SessionObjectiveAccess,
		envelope: DelegationAuthorityEnvelope,
		now = Date.now(),
		currentOwnerPermission?: {
			orgId: string;
			projection: ActiveDelegationEntrustmentProjection;
		},
	): boolean {
		this.admit(access, now);
		if (envelope.decisionId === `owner-permission:${envelope.grantId}`) {
			if (currentOwnerPermission?.orgId !== this.owner.orgId) return false;
			const { projection } = currentOwnerPermission;
			return (
				projection.tediId === this.owner.tediId &&
				projection.level === "autonomous" &&
				projection.grantId === envelope.grantId &&
				projection.grantRevision === envelope.grantRevision &&
				projection.decisionId === envelope.decisionId &&
				projection.activityId === envelope.activityId &&
				projection.activityVersion === envelope.activityVersion &&
				projection.expiresAt === null &&
				envelope.expiresAt === null
			);
		}
		const grant = this.readRecord("grant", envelope.grantId);
		const at = new Date(now).toISOString();
		return (
			grant?.status === "active" &&
			(grant.level === "autonomous" || grant.level === "delegate") &&
			grant.revision === envelope.grantRevision &&
			grant.lastDecisionId === envelope.decisionId &&
			grant.activityId === envelope.activityId &&
			grant.activityVersion === envelope.activityVersion &&
			(grant.expiresAt === null || grant.expiresAt > at) &&
			(envelope.expiresAt === null || envelope.expiresAt > at) &&
			(grant.roleAssignmentId === null ||
				this.readRecord("role", grant.roleAssignmentId)?.status === "active")
		);
	}

	private write(record: PrivateRecord): void {
		const { row } = record;
		this.assertOwner({ orgId: row.organizationId, tediId: row.tediId });
		if (!Number.isSafeInteger(row.revision) || row.revision < 1)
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
		const recordKey =
			record.kind === "role"
				? stableStringify([record.row.roleKey, record.row.assignedAt])
				: record.row.activityId;
		const roleId = record.kind === "grant" ? record.row.roleAssignmentId : null;
		const inserted = this.storage.sql<{ id: string }>`
			INSERT INTO agent_delegation_records (kind, id, record_key, status, role_assignment_id, body)
			VALUES (${record.kind}, ${row.id}, ${recordKey}, ${row.status}, ${roleId}, ${stableStringify(row)})
			ON CONFLICT DO NOTHING
			RETURNING id
		`;
		if (inserted.length === 0) deny("revision_conflict");
	}

	private checkRoleLinks(): void {
		const invalid = this.storage.sql`
			SELECT grant_row.id FROM agent_delegation_records AS grant_row
			LEFT JOIN agent_delegation_records AS role
				ON role.kind = 'role' AND role.id = grant_row.role_assignment_id
			WHERE grant_row.kind = 'grant' AND grant_row.role_assignment_id IS NOT NULL
				AND (role.id IS NULL OR (role.status = 'ended' AND grant_row.status <> 'revoked'))
			LIMIT 1
		`;
		if (invalid.length > 0) deny("invalid_transition");
	}

	private stateRevision(): number | null {
		const [owner] = this.storage.sql<{ state_revision: number | null }>`
			SELECT state_revision FROM agent_delegation_owner WHERE id = 1
		`;
		return owner!.state_revision;
	}

	/** Apply one already-authorized decision, or provision the initial shadow role. */
	apply(
		access: SessionObjectiveAccess,
		input: {
			operationId: string;
			decisionId: string | null;
			changes: Change[];
		},
		now = Date.now(),
	): { replayed: boolean } {
		this.admit(access, now);
		return this.storage.transactionSync(() => {
			const { operationId, decisionId, changes } = input;
			const fingerprint = stableStringify({ decisionId, changes });
			const [prior] = this.storage.sql<{ fingerprint: string }>`
				SELECT fingerprint FROM agent_delegation_operations WHERE id = ${operationId}
			`;
			if (prior) {
				if (prior.fingerprint !== fingerprint) deny("operation_conflict");
				return { replayed: true };
			}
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

			for (const change of changes) {
				const { kind, row, expectedRevision } = change;
				this.assertOwner({ orgId: row.organizationId, tediId: row.tediId });
				const old = this.readRecord(kind, row.id);
				if (
					(old?.revision ?? null) !== expectedRevision ||
					row.revision !== (expectedRevision ?? 0) + 1
				)
					deny("revision_conflict");
				if (
					row.lastDecisionId !== decisionId ||
					old?.lastDecisionId === decisionId
				)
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
				this.storage.sql`
					DELETE FROM agent_delegation_records WHERE kind = ${kind} AND id = ${row.id}
				`;
			}
			for (const change of changes) this.write(change);
			this.checkRoleLinks();
			this.storage.sql`
				UPDATE agent_delegation_owner
				SET state_revision = COALESCE(state_revision, 0) + 1 WHERE id = 1
			`;
			this.storage.sql`
				INSERT INTO agent_delegation_operations (id, fingerprint)
				VALUES (${operationId}, ${fingerprint})
			`;
			return { replayed: false };
		});
	}

	/**
	 * Seed from a verified owner snapshot. The guarded migration supplies the
	 * current revision from its independent checkpoint, including on an empty
	 * replacement object. An initialized object only accepts identical state.
	 */
	restore(
		access: SessionObjectiveAccess,
		snapshot: DelegationStateSnapshot,
		currentRevision: number,
		now = Date.now(),
	): void {
		this.admit(access, now);
		this.storage.transactionSync(() => {
			this.assertOwner(snapshot.owner);
			if (
				snapshot.entitlementEpoch !== access.entitlementEpoch ||
				snapshot.revision !== currentRevision ||
				!Number.isSafeInteger(currentRevision) ||
				currentRevision < 0
			)
				deny("restore_conflict");
			if (this.stateRevision() !== null) {
				const current = this.readSnapshot(access.entitlementEpoch);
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
				return;
			}
			for (const row of snapshot.roles) this.write({ kind: "role", row });
			for (const row of snapshot.grants) this.write({ kind: "grant", row });
			this.checkRoleLinks();
			this.storage.sql`
				UPDATE agent_delegation_owner SET state_revision = ${currentRevision} WHERE id = 1
			`;
		});
	}
}
