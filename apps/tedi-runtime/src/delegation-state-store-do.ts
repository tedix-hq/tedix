import type { DelegationAuthorityEnvelope } from "@tedix/api-contract/schemas/kernel-delegation";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { ActiveDelegationEntrustmentProjection } from "@tedix/db/queries/earned-delegation/entrustment-projections";
import type { TediEntrustmentRow } from "@tedix/db/schema/earned-delegation-entrustments";
import type { TediRoleAssignmentRow } from "@tedix/db/schema/earned-delegation-roles";
import type { DoSqlRunner } from "./brain-bridge-do";
import {
	assertEntitlement,
	assertEntitlementEpoch,
	assertMatchingSnapshot,
	assertOwner,
	type Change,
	type DelegationStateSnapshot,
	deny,
	type Owner,
	type PrivateRecord,
	type RowsByKind,
	validateChange,
	validateDecisionChanges,
	validateRecord,
	validateSnapshotRevision,
} from "./delegation-state-validation";
import type { SessionObjectiveAccess } from "./session-objective-store-do";

export {
	DelegationStateDeniedError,
	type DelegationStateSnapshot,
} from "./delegation-state-validation";

type Storage = DoSqlRunner & Pick<DurableObjectStorage, "transactionSync">;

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
			assertOwner(this.owner, { orgId: bound!.org_id, tediId: bound!.tedi_id });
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

	/** Persist the admission floor before opening a rollbackable state transaction. */
	private admit(access: SessionObjectiveAccess, now: number): void {
		assertOwner(this.owner, access);
		const { entitlementEpoch, entitlementExpiresAt } = access;
		assertEntitlement(entitlementEpoch, entitlementExpiresAt, now);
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
		assertOwner(this.owner, owner);
		assertEntitlementEpoch(epoch);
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
		assertOwner(this.owner, { orgId: row.organizationId, tediId: row.tediId });
		validateRecord(record);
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
			validateDecisionChanges(decisionId, changes);

			for (const change of changes) {
				const { kind, row } = change;
				assertOwner(this.owner, {
					orgId: row.organizationId,
					tediId: row.tediId,
				});
				const old = this.readRecord(kind, row.id);
				validateChange(change, old, decisionId);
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
			assertOwner(this.owner, snapshot.owner);
			validateSnapshotRevision(
				snapshot,
				access.entitlementEpoch,
				currentRevision,
			);
			if (this.stateRevision() !== null) {
				const current = this.readSnapshot(access.entitlementEpoch);
				assertMatchingSnapshot(current, snapshot);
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
