import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import type { McpServerSetup } from "@/components/connections-add-mcp-dialog";
import type { AdminConnectionsSearch } from "@/lib/admin-connections-search";
import { connectionProvidersQueryOptions } from "@/lib/query-options/connections";
import { providerForServer } from "@/lib/run-events";

/**
 * Follow a link that names an MCP server: review its existing provider's
 * connection, or fill in the Add dialog. Nothing is added or signed in until
 * the person confirms it there.
 */
export function useMcpServerSetupLink({
	search,
	enabled,
	onSearchChange,
}: {
	search: AdminConnectionsSearch;
	enabled: boolean;
	onSearchChange: (next: Partial<AdminConnectionsSearch>) => void;
}) {
	const server = enabled ? search.server : undefined;
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		enabled: Boolean(server),
	});
	const existing =
		server && providers.data
			? providerForServer(providers.data.data, server)?.appId
			: undefined;
	const connect = (appId: string) =>
		onSearchChange({
			connect: appId,
			eventSource: true,
			server: undefined,
			serverName: undefined,
		});
	useEffect(() => {
		if (existing) connect(existing);
	}, [existing]);
	const setup: McpServerSetup | undefined =
		server && providers.data && !existing
			? {
					url: server,
					name: search.serverName ?? "",
					scopes: (search.scopes ?? "").split(",").filter(Boolean),
				}
			: undefined;
	return {
		setup,
		connect,
		dismiss: () =>
			onSearchChange({
				server: undefined,
				serverName: undefined,
				scopes: undefined,
			}),
		failed: Boolean(server) && providers.isError && !providers.data,
		error: providers.error,
		retry: () => void providers.refetch(),
		retrying: providers.isFetching,
	};
}
