import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { accountLabel as accountDisplayLabel } from "@/components/account-list-model";
import { ConnectionConsumerGrantsEditor } from "@/components/connection-consumer-grants";
import { ConnectionResourceLimitsEditor } from "@/components/connection-resource-limits";

export function renderAccountGrants({
	scope,
	canManageConnections,
	canManagePersonalOauthConnections,
}: {
	scope: "organization" | "personal";
	canManageConnections: boolean;
	canManagePersonalOauthConnections: boolean;
}) {
	return scope === "organization"
		? (row: ConnectionInventoryRow) => (
				<div className="grid gap-4">
					<ConnectionConsumerGrantsEditor
						providerId={row.provider.appId}
						connectionInstanceId={row.connectionInstanceId}
						accountLabel={accountDisplayLabel(row)}
						canManage={canManageConnections}
					/>
					<ConnectionResourceLimitsEditor
						row={row}
						canManage={canManageConnections}
					/>
				</div>
			)
		: (row: ConnectionInventoryRow) =>
				row.scope === "user" ? (
					<ConnectionConsumerGrantsEditor
						scope="user"
						providerId={row.provider.appId}
						connectionInstanceId={row.connectionInstanceId}
						accountLabel={accountDisplayLabel(row)}
						canManage={canManagePersonalOauthConnections}
					/>
				) : null;
}
