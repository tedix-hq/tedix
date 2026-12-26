import type {
	WorkItem,
	WorkItemAcceptanceContract,
} from "../../schema/work-items";

function normalizeWorkItemAcceptanceContract(
	value: WorkItemAcceptanceContract | null,
): WorkItemAcceptanceContract | null {
	if (value === null) return null;
	// Older accepted rows carry the retired `claims[]` shape; the
	// contract is what done looks like, so the legacy key is dropped on read.
	const { claims: _legacyClaims, ...contract } = value as unknown as Record<
		string,
		unknown
	>;
	return contract as unknown as WorkItemAcceptanceContract;
}

/** Drop retired fields before rows cross the DB boundary. */
export function normalizeWorkItemRow(
	item: WorkItem & {
		reviewerLeaseExpiresAt?: unknown;
	},
): WorkItem {
	// Keep historical leases in storage without exposing them as current authority.
	const { reviewerLeaseExpiresAt: _reviewerLeaseExpiresAt, ...current } = item;
	return {
		...current,
		acceptanceContract: normalizeWorkItemAcceptanceContract(
			item.acceptanceContract,
		),
	};
}
