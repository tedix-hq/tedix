import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import {
	AccountActionItems,
	PrimaryAction,
} from "@/components/account-actions";
import {
	accountLabel,
	accountStatus,
	friendlyProviderName,
	type AccountGroup,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import {
	AccountDetailsButton,
	AccountGroupRow,
	AccountName,
	accountUsage,
	AvailableRow,
	compatibleApps,
} from "@/components/account-rows";
import { ProviderLogo, StatusLine } from "@/components/account-status-line";
import { DataTable } from "@/components/kumo/data-table";
import { Text } from "@/components/kumo/text";

export type AccountTableRow = {
	key: string;
	group: AccountGroup;
	row: ConnectionInventoryRow;
};

/** Phones get the same account rows as a list. */
export function AccountRowsTable({
	rows,
	label,
	...props
}: AccountListProps & {
	rows: AccountTableRow[];
	label: string;
}) {
	return (
		<DataTable
			data={rows}
			rowKey={(entry) => entry.key}
			scrollLabel={label}
			columns={[
				{
					header: "Account",
					cellClassName: "whitespace-normal",
					accessor: ({ group, row }) => (
						<span
							data-account-group={group.provider.appId}
							data-account-row={row.connectionInstanceId ?? "default"}
							className="flex min-w-0"
						>
							<AccountDetailsButton
								{...props}
								group={group}
								row={row}
								className="-ms-2 min-w-0 flex-1 justify-start gap-3 px-2"
							>
								<AccountName group={group} row={row} />
							</AccountDetailsButton>
						</span>
					),
				},
				{
					header: "Status",
					width: "13rem",
					accessor: ({ row }) => (
						<StatusLine status={accountStatus(row, props.isChecking)} />
					),
				},
				{
					header: "Apps",
					width: "8rem",
					cellClassName: "whitespace-normal text-kumo-subtle",
					accessor: ({ row }) =>
						accountUsage(row, accountStatus(row, props.isChecking)),
				},
			]}
			rowActions={({ row }) => (
				<AccountActionItems
					row={row}
					status={accountStatus(row, props.isChecking)}
					props={props}
				/>
			)}
			rowActionsLabel={({ row }) =>
				`Actions for ${friendlyProviderName(row.provider)} ${accountLabel(row)}`
			}
			collectionItem={({ group, row }) => (
				<AccountGroupRow {...props} group={group} row={row} />
			)}
			collectionLabel={label}
		/>
	);
}

/** Services an app needs that have no account yet, each with its Connect action. */
export function AvailableAccountsTable({
	available,
	...props
}: AccountListProps & { available: AccountGroup[] }) {
	return (
		<DataTable
			data={available.map((group) => ({ key: group.provider.appId, group }))}
			rowKey={(entry) => entry.key}
			scrollLabel="Available to connect"
			columns={[
				{
					header: "Service",
					cellClassName: "whitespace-normal",
					accessor: ({ group }) => (
						<span
							data-account-group={group.provider.appId}
							className="flex min-w-0 items-center gap-3"
						>
							<ProviderLogo provider={group.provider} />
							<Text className="min-w-0 wrap-anywhere">
								{friendlyProviderName(group.provider)}
							</Text>
						</span>
					),
				},
				{
					header: "Apps that can use it",
					cellClassName: "whitespace-normal text-kumo-subtle",
					accessor: ({ group }) => compatibleApps(group),
				},
				{
					header: <span className="sr-only">Connect</span>,
					width: "8rem",
					align: "right",
					accessor: ({ group }) => (
						<PrimaryAction
							row={group.accounts[0]!}
							status={group.status}
							props={props}
						/>
					),
				},
			]}
			collectionItem={({ group }) => <AvailableRow {...props} group={group} />}
			collectionLabel="Available to connect"
		/>
	);
}
