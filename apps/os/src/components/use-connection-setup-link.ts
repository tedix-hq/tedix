import { useEffect, useRef } from "react";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import {
	missingConnectionScopes,
	withGoogleIdentityScopes,
} from "@tedix/api-contract/utils/connection-scopes";
import type { PendingConnect } from "@/components/connections-pending-connect-dialog";
import type { AdminConnectionsSearch } from "@/lib/admin-connections-search";

/** Review a setup deep link before opening consent or replacing a credential. */
export function useConnectionSetupLink({
	search,
	inventory,
	setActionError,
	setReviewedProvider,
	setPendingConnect,
}: {
	search: AdminConnectionsSearch;
	inventory: ConnectionInventoryRow[];
	setActionError: (message: string | null) => void;
	setReviewedProvider: (provider: ConnectionProvider) => void;
	setPendingConnect: (target: PendingConnect) => void;
}) {
	const autoConnectAppId = search.connect;
	const autoConnectTriggered = useRef<string | null>(null);
	useEffect(() => {
		if (!autoConnectAppId) return;
		const key = `${autoConnectAppId}:${search.connectionInstanceId ?? ""}:${search.capability ?? ""}:${search.scopes ?? ""}`;
		if (autoConnectTriggered.current === key) return;
		const target = inventory.find(
			(row) =>
				row.provider.appId === autoConnectAppId &&
				row.connectionInstanceId === search.connectionInstanceId,
		);
		if (!target) return;
		const capability = target.capabilities?.find(
			(item) => item.id === search.capability,
		);
		if (
			search.capability &&
			(!capability ||
				capability.state === "connected" ||
				capability.state === "not_supported")
		)
			return;
		const requiredScopes =
			capability?.requiredScopes ??
			search.scopes
				?.split(",")
				.map((item) => item.trim())
				.filter(Boolean) ??
			[];
		if (
			!search.capability &&
			target.connection?.status === "connected" &&
			missingConnectionScopes(requiredScopes, target.connection.scopes)
				.length === 0
		)
			return;
		autoConnectTriggered.current = key;
		if (
			requiredScopes.length > 100 ||
			requiredScopes.some((item) => item.length > 500)
		) {
			setActionError(
				"The setup link contains too many or invalid permissions. Open the connection and reconnect from its capability list.",
			);
			return;
		}
		setReviewedProvider(target.provider);
		setPendingConnect({
			...target,
			reconnect: target.accountState === "expired",
			requestedScopes: requiredScopes.length
				? withGoogleIdentityScopes(
						[...(target.connection?.scopes ?? []), ...requiredScopes],
						target.provider,
					)
				: undefined,
		});
	}, [
		autoConnectAppId,
		inventory,
		search.connectionInstanceId,
		search.capability,
		search.scopes,
	]);
}
