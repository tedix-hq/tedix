import { CONNECTION_ACCESS_LIST_NAMES } from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import {
	accountLabel as accountDisplayLabel,
	friendlyProviderName,
} from "@/components/account-list-model";
import { Text } from "@/components/kumo/text";
import { ConnectionConsumerGrantsEditor } from "@/components/connection-consumer-grants";
import { ConnectionResourceLimitsEditor } from "@/components/connection-resource-limits";

/** Both lists that can refuse an account, each with its own switch. */
function AccountLists({
	row,
	canManage,
	scope,
}: {
	row: ConnectionInventoryRow;
	canManage: boolean;
	scope: "tenant" | "user";
}) {
	const app = (label: string) => (
		<ConnectionConsumerGrantsEditor
			scope={scope}
			providerId={row.provider.appId}
			accountLabel={label}
			canManage={canManage}
		/>
	);
	if (!row.connectionInstanceId) return app(accountDisplayLabel(row));
	return (
		<div className="grid gap-4">
			<Text tone="secondary">
				A tedi or skill needs to be allowed in both lists.
			</Text>
			<section className="grid gap-2">
				<Text as="h4" role="label" weight="medium" className="m-0">
					{CONNECTION_ACCESS_LIST_NAMES.account}
				</Text>
				<ConnectionConsumerGrantsEditor
					scope={scope}
					providerId={row.provider.appId}
					connectionInstanceId={row.connectionInstanceId}
					accountLabel={accountDisplayLabel(row)}
					canManage={canManage}
				/>
			</section>
			<section className="grid gap-2">
				<Text as="h4" role="label" weight="medium" className="m-0">
					{CONNECTION_ACCESS_LIST_NAMES.app}
				</Text>
				{app(`all ${friendlyProviderName(row.provider)} accounts`)}
			</section>
		</div>
	);
}

export function renderAccountGrants({
	scope,
	canManageConnections,
	canManagePersonalConnections,
}: {
	scope: "organization" | "personal";
	canManageConnections: boolean;
	canManagePersonalConnections: boolean;
}) {
	return scope === "organization"
		? (row: ConnectionInventoryRow) => (
				<div className="grid gap-4">
					<AccountLists
						row={row}
						scope="tenant"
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
					<AccountLists
						row={row}
						scope="user"
						canManage={canManagePersonalConnections}
					/>
				) : null;
}
