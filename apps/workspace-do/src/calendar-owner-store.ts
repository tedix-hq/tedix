import {
	calendarOwnerReadout,
	claimDelivery,
	completeDelivery,
	deliveryRefusal,
	type CalendarClaimResult,
	type CalendarOwnerConfiguration,
	type CalendarOwnerDelegation,
	type CalendarOwnerDeliveryInput,
	type CalendarOwnerReadout,
	type CalendarRefusal,
	type ConfigurationSummary,
	type DelegationRow,
	type DelegationSummary,
	type DeliveryRow,
} from "./calendar-owner-delivery";
import type { WorkspaceStorage } from "./runtime";

export type {
	CalendarClaimResult,
	CalendarOwnerConfiguration,
	CalendarOwnerDelegation,
	CalendarOwnerDeliveryInput,
	CalendarOwnerReadout,
	CalendarRefusal,
} from "./calendar-owner-delivery";

/**
 * The workspace's own calendar coordinator configurations, the owner's
 * delegations for this workspace, and the delivery claim ledger. Methods are
 * synchronous so the caller can wrap one call in `transactionSync`.
 *
 * A delivery is sent only by the holder of a live claim, and a claim is only
 * given to the delegation's own owner while that delegation is unrevoked,
 * unexpired and grants the operation. Replaying a claim with the same claim id
 * returns the same fence; a second claimant is held until the lease expires;
 * a delivered delivery is never claimed again.
 */
export class CalendarOwnerStore {
	constructor(private readonly storage: WorkspaceStorage) {
		storage.run(
			`CREATE TABLE IF NOT EXISTS calendar_owner_configuration (
				id TEXT PRIMARY KEY,
				owner_user_id TEXT NOT NULL,
				revision INTEGER NOT NULL,
				mode TEXT NOT NULL,
				configuration TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
		);
		storage.run(
			`CREATE TABLE IF NOT EXISTS calendar_owner_delegation (
				id TEXT PRIMARY KEY,
				owner_user_id TEXT NOT NULL,
				tedi_id TEXT NOT NULL,
				skill_id TEXT NOT NULL,
				resource_id TEXT NOT NULL,
				operations TEXT NOT NULL,
				expires_at TEXT NOT NULL,
				revoked_at TEXT
			)`,
		);
		storage.run(
			`CREATE TABLE IF NOT EXISTS calendar_owner_delivery (
				delivery_id TEXT PRIMARY KEY,
				configuration_id TEXT NOT NULL,
				delegation_id TEXT NOT NULL,
				owner_user_id TEXT NOT NULL,
				operation TEXT NOT NULL,
				due_at TEXT NOT NULL,
				state TEXT NOT NULL,
				claim_id TEXT,
				claim_until INTEGER NOT NULL DEFAULT 0,
				fence INTEGER NOT NULL DEFAULT 0,
				result TEXT
			)`,
		);
	}

	/** Replay-safe: an older revision never overwrites a newer one. */
	putConfiguration(row: CalendarOwnerConfiguration): void {
		this.storage.run(
			`INSERT INTO calendar_owner_configuration (id, owner_user_id, revision, mode, configuration, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				mode = excluded.mode,
				configuration = excluded.configuration,
				revision = excluded.revision,
				updated_at = excluded.updated_at
			WHERE excluded.revision > calendar_owner_configuration.revision
				AND excluded.owner_user_id = calendar_owner_configuration.owner_user_id`,
			row.id,
			row.ownerUserId,
			row.revision,
			row.mode,
			row.configuration,
			row.updatedAt,
		);
	}

	/** Replay-safe and monotonic: a stored revocation is never cleared. */
	putDelegation(row: CalendarOwnerDelegation): void {
		this.storage.run(
			`INSERT INTO calendar_owner_delegation (id, owner_user_id, tedi_id, skill_id, resource_id, operations, expires_at, revoked_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				revoked_at = COALESCE(calendar_owner_delegation.revoked_at, excluded.revoked_at)
			WHERE calendar_owner_delegation.owner_user_id = excluded.owner_user_id`,
			row.id,
			row.ownerUserId,
			row.tediId,
			row.skillId,
			row.resourceId,
			JSON.stringify(row.operations),
			row.expiresAt,
			row.revokedAt,
		);
	}

	/** Only the owner revokes; revoking twice keeps the first time. */
	revokeDelegation(id: string, ownerUserId: string, at: string): boolean {
		this.storage.run(
			"UPDATE calendar_owner_delegation SET revoked_at = ? WHERE id = ? AND owner_user_id = ? AND revoked_at IS NULL",
			at,
			id,
			ownerUserId,
		);
		const [row] = this.storage.exec<{ owner_user_id: string }>(
			"SELECT owner_user_id FROM calendar_owner_delegation WHERE id = ?",
			id,
		);
		return row?.owner_user_id === ownerUserId;
	}

	/** Scheduling twice with one delivery id keeps the first. */
	schedule(input: CalendarOwnerDeliveryInput): "created" | "exists" {
		const [before] = this.storage.exec(
			"SELECT 1 AS present FROM calendar_owner_delivery WHERE delivery_id = ?",
			input.deliveryId,
		);
		if (before) return "exists";
		this.storage.run(
			`INSERT INTO calendar_owner_delivery (delivery_id, configuration_id, delegation_id, owner_user_id, operation, due_at, state)
			VALUES (?, ?, ?, ?, ?, ?, 'scheduled')`,
			input.deliveryId,
			input.configurationId,
			input.delegationId,
			input.ownerUserId,
			input.operation,
			input.dueAt,
		);
		return "created";
	}

	#delivery(deliveryId: string): DeliveryRow | undefined {
		return this.storage.exec<DeliveryRow>(
			"SELECT * FROM calendar_owner_delivery WHERE delivery_id = ?",
			deliveryId,
		)[0];
	}

	/** Why this user may not send this delivery now, or `null` when they may. */
	refusal(
		delivery: Pick<
			DeliveryRow,
			"delegation_id" | "operation" | "owner_user_id"
		>,
		actorUserId: string,
		nowIso: string,
	): CalendarRefusal | null {
		const [row] = this.storage.exec<DelegationRow>(
			"SELECT * FROM calendar_owner_delegation WHERE id = ?",
			delivery.delegation_id,
		);
		return deliveryRefusal(row, delivery, actorUserId, nowIso);
	}

	claim(
		deliveryId: string,
		claimant: { userId: string; claimId: string },
		now: number,
		leaseMs = 60_000,
	): CalendarClaimResult {
		const delivery = this.#delivery(deliveryId);
		if (!delivery) return { status: "unknown" };
		if (delivery.state === "delivered")
			return { status: "delivered", result: delivery.result };
		const reason = this.refusal(
			delivery,
			claimant.userId,
			new Date(now).toISOString(),
		);
		if (reason) return { status: "refused", reason };
		const claim = claimDelivery(delivery, claimant.claimId, now);
		if (claim.status === "claimed" && !claim.replay) {
			this.storage.run(
				"UPDATE calendar_owner_delivery SET state = 'claimed', claim_id = ?, claim_until = ?, fence = ? WHERE delivery_id = ?",
				claimant.claimId,
				now + leaseMs,
				claim.fence,
				deliveryId,
			);
		}
		return claim;
	}

	/**
	 * Record the send for the claim that holds the current fence. Completing
	 * twice returns the first result; an expired or superseded claim is stale.
	 */
	complete(
		deliveryId: string,
		claim: { claimId: string; fence: number },
		result: string,
	): "delivered" | "replayed" | "stale" | "unknown" {
		const status = completeDelivery(this.#delivery(deliveryId), claim);
		if (status !== "delivered") return status;
		this.storage.run(
			"UPDATE calendar_owner_delivery SET state = 'delivered', result = ? WHERE delivery_id = ? AND state = 'claimed' AND fence = ?",
			result,
			deliveryId,
			claim.fence,
		);
		return "delivered";
	}

	configurations(): CalendarOwnerConfiguration[] {
		return this.storage
			.exec<{
				id: string;
				owner_user_id: string;
				revision: number;
				mode: "preview" | "active";
				configuration: string;
				updated_at: string;
			}>("SELECT * FROM calendar_owner_configuration ORDER BY id")
			.map((r) => ({
				id: r.id,
				ownerUserId: r.owner_user_id,
				revision: r.revision,
				mode: r.mode,
				configuration: r.configuration,
				updatedAt: r.updated_at,
			}));
	}

	delegations(): CalendarOwnerDelegation[] {
		return this.storage
			.exec<DelegationRow>(
				"SELECT * FROM calendar_owner_delegation ORDER BY id",
			)
			.map((r) => ({
				id: r.id,
				ownerUserId: r.owner_user_id,
				tediId: r.tedi_id,
				skillId: r.skill_id,
				resourceId: r.resource_id,
				operations: JSON.parse(r.operations) as string[],
				expiresAt: r.expires_at,
				revokedAt: r.revoked_at,
			}));
	}

	/** Same configurations at the same revision and the same delegations with the same revocation as core. */
	readout(
		coreConfigurations: readonly ConfigurationSummary[],
		coreDelegations: readonly DelegationSummary[],
	): CalendarOwnerReadout {
		return calendarOwnerReadout(
			this.configurations(),
			this.delegations(),
			coreConfigurations,
			coreDelegations,
		);
	}
}
