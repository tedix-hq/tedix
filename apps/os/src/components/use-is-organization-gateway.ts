import { useQuery } from "@tanstack/react-query";
import type { App } from "@tedix/api-contract/schemas/app";
import { appGatewayMembershipQueryOptions } from "@/lib/query-options/apps";

/**
 * True when this app is the organization's gateway. The membership read is
 * authoritative; until it answers, an app that aggregates other apps is
 * treated as the gateway so the page does not flash the generic layout.
 */
export function useIsOrganizationGateway(
	app: Pick<App, "id" | "metadata"> | null,
): boolean {
	const membership = useQuery({
		...appGatewayMembershipQueryOptions(app?.id ?? ""),
		enabled: Boolean(app?.id),
	});
	if (!app) return false;
	if (membership.data) return membership.data.gateway?.id === app.id;
	return (app.metadata?.mcpConfig?.aggregateApps?.length ?? 0) > 0;
}
