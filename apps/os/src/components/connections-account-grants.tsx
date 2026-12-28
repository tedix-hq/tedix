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
	const personal = scope === "user";
	const service = friendlyProviderName(row.provider);
	const lists = row.connectionInstanceId
		? (["account", "app"] as const)
		: (["app"] as const);
	return (
		<div className="grid gap-4">
			<Text tone="secondary">
				{personal
					? "You can always use this account yourself, also from your chat and coding apps."
					: "Connected agents can use this account only while it is open to everyone in the organization."}
				{lists.length > 1
					? " A tedi or skill must be allowed in both lists below."
					: null}
			</Text>
			{lists.map((list) => (
				<section
					key={list}
					className="grid gap-3 rounded-lg border border-kumo-line p-4"
				>
					<Text as="h4" weight="medium" className="m-0">
						{CONNECTION_ACCESS_LIST_NAMES[list]}
					</Text>
					<ConnectionConsumerGrantsEditor
						scope={scope}
						providerId={row.provider.appId}
						connectionInstanceId={
							list === "account" ? row.connectionInstanceId : undefined
						}
						accountLabel={
							list === "app"
								? `all ${service} accounts`
								: accountDisplayLabel(row)
						}
						subject={
							list === "account"
								? "this account"
								: `any of ${personal ? "your" : "the organization’s"} ${service} accounts`
						}
						canManage={canManage}
					/>
				</section>
			))}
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
