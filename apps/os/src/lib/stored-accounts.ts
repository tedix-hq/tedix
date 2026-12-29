import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import type { ConnectionInventory } from "@tedix/api-contract/schemas/connection-inventory";
import { installedAppConnectionsQueryOptions } from "@/lib/query-options/connections";

export type StoredAccount = {
	appId: string;
	providerName: string;
	tokenScope: "tenant" | "user";
	connectionInstanceId?: string;
	instanceLabel?: string;
};

/** Share Apps' recorded inventory without starting further pages in the picker. */
export const storedAccountsQueryOptions = (
	scope: "organization" | "personal",
) => ({
	...installedAppConnectionsQueryOptions(scope),
	select: (data: InfiniteData<ConnectionInventory>) => data.pages[0]!,
});

/**
 * The accounts Tedix has recorded as connected. Reading them asks no sign-in
 * provider, so an account may have stopped working since; the request that
 * uses a picked account checks it.
 */
export function useStoredAccounts() {
	const personal = useInfiniteQuery(storedAccountsQueryOptions("personal"));
	const shared = useInfiniteQuery(storedAccountsQueryOptions("organization"));
	const rows = [...(personal.data?.rows ?? []), ...(shared.data?.rows ?? [])];
	const accounts = rows
		.filter((row) =>
			row.scope === "user"
				? row.hasStoredGrant
				: !row.connectionInstanceId &&
					// Absent until the organization's first full check is recorded.
					(row.hasStoredGrant ?? row.references.length > 0),
		)
		.map((row): StoredAccount => ({
			appId: row.provider.appId,
			providerName: row.provider.name,
			tokenScope: row.scope,
			connectionInstanceId: row.connectionInstanceId,
			instanceLabel: row.instanceLabel,
		}));
	const providers = rows.map(({ provider }) => ({
		appId: provider.appId,
		providerName: provider.name,
	}));
	return { personal, shared, accounts, providers };
}
