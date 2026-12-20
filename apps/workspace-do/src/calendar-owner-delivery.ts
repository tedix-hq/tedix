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

export interface CalendarOwnerReadout {
	configurations: number;
	delegations: number;
	parity: boolean;
	differences: string[];
}

export interface DelegationRow extends Record<string, unknown> {
	id: string;
	owner_user_id: string;
	tedi_id: string;
	skill_id: string;
	resource_id: string;
	operations: string;
	expires_at: string;
	revoked_at: string | null;
}

export interface DeliveryRow extends Record<string, unknown> {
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

export function deliveryRefusal(
	delegation: DelegationRow | undefined,
	delivery: Pick<DeliveryRow, "operation" | "owner_user_id">,
	actorUserId: string,
	nowIso: string,
): CalendarRefusal | null {
	if (!delegation) return "delegation_missing";
	if (
		delegation.owner_user_id !== actorUserId ||
		delivery.owner_user_id !== actorUserId
	)
		return "wrong_user";
	if (delegation.revoked_at) return "delegation_revoked";
	if (delegation.expires_at <= nowIso) return "delegation_expired";
	const operations = JSON.parse(delegation.operations) as string[];
	if (!operations.includes(delivery.operation)) return "operation_not_granted";
	return null;
}

export function claimDelivery(
	delivery: DeliveryRow,
	claimId: string,
	now: number,
): Extract<CalendarClaimResult, { status: "claimed" | "held" }> {
	if (delivery.state === "claimed" && delivery.claim_until > now) {
		if (delivery.claim_id === claimId)
			return { status: "claimed", fence: delivery.fence, replay: true };
		return { status: "held" };
	}
	return { status: "claimed", fence: delivery.fence + 1, replay: false };
}

export function completeDelivery(
	delivery: DeliveryRow | undefined,
	claim: { claimId: string; fence: number },
): "delivered" | "replayed" | "stale" | "unknown" {
	if (!delivery) return "unknown";
	if (delivery.claim_id !== claim.claimId || delivery.fence !== claim.fence)
		return "stale";
	if (delivery.state === "delivered") return "replayed";
	return delivery.state === "claimed" ? "delivered" : "stale";
}

export type ConfigurationSummary = Pick<
	CalendarOwnerConfiguration,
	"id" | "ownerUserId" | "revision" | "mode"
>;

export type DelegationSummary = Pick<
	CalendarOwnerDelegation,
	"id" | "ownerUserId" | "revokedAt" | "expiresAt"
>;

export function calendarOwnerReadout(
	configurations: readonly ConfigurationSummary[],
	delegations: readonly DelegationSummary[],
	coreConfigurations: readonly ConfigurationSummary[],
	coreDelegations: readonly DelegationSummary[],
): CalendarOwnerReadout {
	const differences: string[] = [];
	const own = new Map(configurations.map((c) => [c.id, c]));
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
	const mineDelegations = new Map(delegations.map((d) => [d.id, d]));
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
	for (const id of mineDelegations.keys()) differences.push(`delegation:${id}`);
	return {
		configurations: configurations.length,
		delegations: delegations.length,
		parity: differences.length === 0,
		differences: differences.slice(0, 20),
	};
}
