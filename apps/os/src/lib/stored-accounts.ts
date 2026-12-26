import { useQuery } from "@tanstack/react-query";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";

export type StoredAccount = {
	appId: string;
	providerName: string;
	tokenScope: "tenant" | "user";
	connectionInstanceId?: string;
	instanceLabel?: string;
};

/** One owner's accounts as recorded, for pages that must not check them. */
export const storedAccountsQueryOptions = (
	scope: "organization" | "personal",
) =>
	connectionsOverviewQueryOptions({
		...connectionsPageInput(scope),
		accountChecks: "later",
	});

/**
 * The accounts Tedix has recorded as connected. Reading them asks no sign-in
 * provider, so an account may have stopped working since; the request that
 * uses a picked account checks it.
 */
export function useStoredAccounts() {
	const personal = useQuery(storedAccountsQueryOptions("personal"));
	const shared = useQuery(storedAccountsQueryOptions("organization"));
	const rows = [...(personal.data?.rows ?? []), ...(shared.data?.rows ?? [])];
	const accounts = rows
		.filter((row) =>
			row.scope === "user"
				? row.connectionInstanceId && row.hasStoredGrant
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
