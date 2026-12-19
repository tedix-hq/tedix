import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import {
	accountStatus,
	friendlyProviderName,
} from "@/components/account-list-model";
import type { ConnectionStatusFilter } from "@/lib/admin-connections-search";

export function connectionInventoryCountLabel(
	shown: number,
	loaded: number,
	hasMore: boolean,
) {
	return `${shown} of ${hasMore ? `first ${loaded}` : loaded} shown`;
}

/** Search and status tabs over exact account rows, in either owner scope. */
export function filterAccountRows(
	rows: ConnectionInventoryRow[],
	q: string,
	status: ConnectionStatusFilter,
) {
	const query = q.trim().toLowerCase();
	return rows.filter((row) => {
		if (
			query &&
			!`${row.provider.name} ${friendlyProviderName(row.provider)} ${row.instanceLabel ?? ""}`
				.toLowerCase()
				.includes(query)
		)
			return false;
		const kind = accountStatus(row).kind;
		if (status === "attention") return kind === "attention";
		if (status === "connected") return kind === "connected";
		if (status === "not_connected") return kind === "available";
		if (status === "used") return row.references.length > 0;
		if (status === "unused")
			return row.referencesComplete && row.references.length === 0;
		return true;
	});
}
