import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import {
	accountLabel,
	friendlyProviderName,
	type AccountStatus,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import { Button } from "@/components/kumo/button";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
} from "@/components/kumo/dropdown-menu";

export function PrimaryAction({
	row,
	status,
	props,
}: {
	row: ConnectionInventoryRow;
	status: AccountStatus;
	props: AccountListProps;
}) {
	if (status.kind === "connected" || status.kind === "unchecked") return null;
	const allowed = props.canManage(row);
	const label = status.action === "connect" ? "Connect" : "Reconnect";
	return (
		<Button
			size="sm"
			variant={status.kind === "available" ? "outline" : "default"}
			className="shrink-0"
			aria-label={`${label} ${friendlyProviderName(row.provider)}${status.kind === "available" ? "" : ` ${accountLabel(row)}`}`}
			disabled={!allowed || props.isConnecting}
			title={allowed ? undefined : props.deniedReason(row)}
			onClick={() =>
				status.action === "connect"
					? props.onConnect(row)
					: props.onReconnect(row)
			}
		>
			{label}
		</Button>
	);
}

export function AccountActions({
	row,
	status,
	props,
}: {
	row: ConnectionInventoryRow;
	status: AccountStatus;
	props: AccountListProps;
}) {
	return (
		<RowActionsMenu
			label={`Actions for ${friendlyProviderName(row.provider)} ${accountLabel(row)}`}
		>
			<AccountActionItems row={row} status={status} props={props} />
		</RowActionsMenu>
	);
}

/** The items of an account's '⋯' menu. */
export function AccountActionItems({
	row,
	status,
	props,
}: {
	row: ConnectionInventoryRow;
	status: AccountStatus;
	props: AccountListProps;
}) {
	const allowed = props.canManage(row);
	const connect = status.kind === "attention" && status.action === "connect";
	const canAdd =
		connectionAccountMode(row.provider).mode === "multiple" &&
		props.canAdd(row.provider);
	const canDisconnect = Boolean(row.connection || row.connectionInstanceId);
	return (
		<DropdownMenuGroup>
			{!allowed && (
				<DropdownMenuLabel>{props.deniedReason(row)}</DropdownMenuLabel>
			)}
			<DropdownMenuItem disabled={props.isChecking} onClick={props.onCheck}>
				Refresh account list
			</DropdownMenuItem>
			{canAdd && (
				<DropdownMenuItem
					disabled={props.isConnecting}
					onClick={() => props.onAdd(row.provider)}
				>
					Add account
				</DropdownMenuItem>
			)}
			<DropdownMenuItem
				disabled={!allowed || props.isConnecting}
				onClick={() =>
					connect ? props.onConnect(row) : props.onReconnect(row)
				}
			>
				{connect ? "Connect" : "Reconnect"}
			</DropdownMenuItem>
			{row.connectionInstanceId && (
				<DropdownMenuItem
					disabled={!allowed}
					onClick={() => props.onRename(row)}
				>
					Rename
				</DropdownMenuItem>
			)}
			{canDisconnect && (
				<DropdownMenuItem
					variant="destructive"
					disabled={!allowed || props.isDisconnecting}
					onClick={() => props.onDisconnect(row)}
				>
					Disconnect
				</DropdownMenuItem>
			)}
		</DropdownMenuGroup>
	);
}
