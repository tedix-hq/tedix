import type { WorkspaceStorage } from "./runtime";

export interface CalendarOwnerConfiguration {
	id: string;
	ownerUserId: string;
	revision: number;
	mode: "preview" | "active";
	configuration: string;
	updatedAt: string;
}

/** Owner consent details only; never credentials or provider tokens. */
export interface CalendarOwnerDelegation {
	id: string;
	ownerUserId: string;
	tediId: string;
	skillId: string;
	resourceId: string;
	operations: string[];
	expiresAt: string;
	revokedAt: string | null;
}

export interface CalendarOwnerDeliveryInput {
	deliveryId: string;
	configurationId: string;
	delegationId: string;
	ownerUserId: string;
	operation: string;
	dueAt: string;
}

export type CalendarClaimResult =
	| { status: "claimed"; fence: number; replay: boolean }
	| { status: "held" }
	| { status: "delivered"; result: string | null }
	| { status: "unknown" }
	| { status: "refused"; reason: CalendarRefusal };

export type CalendarRefusal =
	| "delegation_missing"
	| "delegation_revoked"
	| "delegation_expired"
	| "wrong_user"
	| "operation_not_granted"
	| "wrong_resource";

interface DelegationRow extends Record<string, unknown> {
	id: string;
	owner_user_id: string;
	tedi_id: string;
	skill_id: string;
	resource_id: string;
	operations: string;
	expires_at: string;
	revoked_at: string | null;
}

interface DeliveryRow extends Record<string, unknown> {
	delivery_id: string;
	configuration_id: string;
	delegation_id: string;
	owner_user_id: string;
	operation: string;
	due_at: string;
	state: "scheduled" | "claimed" | "delivered";
	claim_id: string | null;
	claim_until: number;
	fence: number;
	result: string | null;
}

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
		if (!row) return "delegation_missing";
		if (
			row.owner_user_id !== actorUserId ||
			delivery.owner_user_id !== actorUserId
		)
			return "wrong_user";
		if (row.revoked_at) return "delegation_revoked";
		if (row.expires_at <= nowIso) return "delegation_expired";
		const operations = JSON.parse(row.operations) as string[];
		if (!operations.includes(delivery.operation))
			return "operation_not_granted";
		return null;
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
		if (delivery.state === "claimed" && delivery.claim_until > now) {
			if (delivery.claim_id === claimant.claimId)
				return { status: "claimed", fence: delivery.fence, replay: true };
			return { status: "held" };
		}
		const fence = delivery.fence + 1;
		this.storage.run(
			"UPDATE calendar_owner_delivery SET state = 'claimed', claim_id = ?, claim_until = ?, fence = ? WHERE delivery_id = ?",
			claimant.claimId,
			now + leaseMs,
			fence,
			deliveryId,
		);
		return { status: "claimed", fence, replay: false };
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
		const delivery = this.#delivery(deliveryId);
		if (!delivery) return "unknown";
		if (delivery.state === "delivered")
			return delivery.claim_id === claim.claimId &&
				delivery.fence === claim.fence
				? "replayed"
				: "stale";
		if (
			delivery.state !== "claimed" ||
			delivery.claim_id !== claim.claimId ||
			delivery.fence !== claim.fence
		)
			return "stale";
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
		coreConfigurations: readonly Pick<
			CalendarOwnerConfiguration,
			"id" | "ownerUserId" | "revision" | "mode"
		>[],
		coreDelegations: readonly Pick<
			CalendarOwnerDelegation,
			"id" | "ownerUserId" | "revokedAt" | "expiresAt"
		>[],
	): CalendarOwnerReadout {
		const differences: string[] = [];
		const own = new Map(this.configurations().map((c) => [c.id, c]));
		for (const core of coreConfigurations) {
			const mine = own.get(core.id);
			if (
				!mine ||
				mine.revision !== core.revision ||
				mine.mode !== core.mode ||
				mine.ownerUserId !== core.ownerUserId
			)
				differences.push(`configuration:${core.id}`);
			own.delete(core.id);
		}
		for (const id of own.keys()) differences.push(`configuration:${id}`);
		const mineDelegations = new Map(this.delegations().map((d) => [d.id, d]));
		for (const core of coreDelegations) {
			const mine = mineDelegations.get(core.id);
			if (
				!mine ||
				mine.ownerUserId !== core.ownerUserId ||
				mine.revokedAt !== core.revokedAt ||
				mine.expiresAt !== core.expiresAt
			)
				differences.push(`delegation:${core.id}`);
			mineDelegations.delete(core.id);
		}
		for (const id of mineDelegations.keys())
			differences.push(`delegation:${id}`);
		return {
			configurations: this.configurations().length,
			delegations: this.delegations().length,
			parity: differences.length === 0,
			differences: differences.slice(0, 20),
		};
	}
}

export interface CalendarOwnerReadout {
	configurations: number;
	delegations: number;
	parity: boolean;
	differences: string[];
}
