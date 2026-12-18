import type {
	WorkItem,
	WorkItemAcceptanceContract,
} from "../../schema/work-items";

function normalizeWorkItemAcceptanceContract(
	value: unknown,
): WorkItemAcceptanceContract | null {
	let parsed = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return null;
		}
	}
	if (parsed === null || typeof parsed !== "object") return null;
	const prototype = Object.getPrototypeOf(parsed);
	if (prototype !== Object.prototype && prototype !== null) {
		return null;
	}
	// Older accepted rows carry the retired `claims[]` shape; the
	// contract is what done looks like, so the legacy key is dropped on read.
	const { claims: _legacyClaims, ...contract } = parsed as Record<
		string,
		unknown
	>;
	return contract as unknown as WorkItemAcceptanceContract;
}

/** Normalize SQLite JSON scalar encodings before rows cross the DB boundary. */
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
