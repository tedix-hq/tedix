import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import type { osApi } from "@/lib/api";
import { absoluteTime } from "@/lib/time";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";
import { ConsentPermissionGroups } from "./consent-permission-groups";
import { McpAccessDetails, organizationList } from "./mcp-access-details";

export type McpAuthorization = Awaited<
	ReturnType<typeof osApi.organizations.listMcpAuthorizations>
>["items"][number];

export function authorizationClientName(item: McpAuthorization) {
	return item.clientName ?? "Unnamed application";
}

function authorizationStatus(item: McpAuthorization): string {
	if (item.status === "revoked") return "Access disabled";
	switch (item.providerStatus) {
		case "present":
			return "Permission recorded";
		case "missing":
			return "Reconnect needed";
		default:
			return "Connection not verified";
	}
}

function authorizationBadgeVariant(item: McpAuthorization) {
	if (item.status === "revoked") return "secondary" as const;
	if (item.providerStatus === "present") return "success" as const;
	if (item.providerStatus === "missing") return "warning" as const;
	return "outline" as const;
}

export function McpAuthorizationCard({
	item,
	onDisable,
	pending,
	organizationNames = {},
}: {
	item: McpAuthorization;
	onDisable: () => void;
	pending: boolean;
	organizationNames?: Record<string, string>;
}) {
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<Text weight="medium">{authorizationClientName(item)}</Text>
					<Badge variant={authorizationBadgeVariant(item)}>
						{authorizationStatus(item)}
					</Badge>
				</div>
				{item.status === "active" ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={pending}
						aria-label={`Disable Tedix access for ${authorizationClientName(item)}`}
						onClick={onDisable}
					>
						Disable Tedix access
					</Button>
				) : null}
			</div>
			<Text role="caption" tone="secondary">
				Organizations:{" "}
				{organizationList(item.selectedTenantIds, organizationNames)}
			</Text>
			<ConsentPermissionGroups
				expandHighRisk={false}
				permissions={normalizeConsentPermissions(
					item.approvedScopes.map((name) => ({ name })),
				)}
			/>
			<McpAccessDetails
				label="Connection details"
				clientId={item.clientId}
				mcpServerId={item.mcpServerId}
			>
				<Text role="caption">
					Updated:{" "}
					<time dateTime={item.updatedAt}>{absoluteTime(item.updatedAt)}</time>
				</Text>
				<Text role="caption" tone="secondary">
					{item.status === "revoked"
						? "Tedix access is off. The sign-in provider may still store this connection."
						: "A recorded permission does not confirm that the application is currently connected."}
				</Text>
			</McpAccessDetails>
		</div>
	);
}
