import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import {
	accountStatus,
	friendlyProviderName,
} from "@/components/account-list-model";

export function summarizeAccounts(rows: readonly ConnectionInventoryRow[]) {
	const accounts = rows
		.map((row) => ({ row, status: accountStatus(row) }))
		.filter(({ status }) => status.kind !== "available");
	const total = accounts.length;
	const attention = accounts.flatMap(({ row, status }) =>
		status.kind === "attention" ? [{ row, status }] : [],
	);
	const unchecked = accounts.filter(
		({ status }) => status.kind === "unchecked",
	).length;
	const uncheckedNote = unchecked
		? ` ${unchecked} ${unchecked === 1 ? "account was" : "accounts were"} not checked.`
		: "";
	const title = attention.length
		? attention.length === 1
			? "1 account needs attention"
			: `${attention.length} accounts need attention`
		: unchecked
			? `${total - unchecked} of ${total} accounts are connected`
			: total === 1
				? "1 account is connected"
				: `All ${total} accounts are connected`;
	return { total, attention, uncheckedNote, title };
}

/**
 * What needs doing on Connections, before the account list: how many accounts
 * need attention and one action for the first of them. When the person cannot
 * change that account, the summary names who can instead of offering a button.
 */
export function ConnectionsStatusSummary({
	rows,
	checking,
	canManage,
	onFix,
}: {
	rows: readonly ConnectionInventoryRow[];
	/** The accounts are listed but their first check is still running. */
	checking: boolean;
	canManage: (row: ConnectionInventoryRow) => boolean;
	onFix: (row: ConnectionInventoryRow, action: "connect" | "reconnect") => void;
}) {
	const { total, attention, uncheckedNote, title } = summarizeAccounts(rows);
	if (total === 0) return null;
	if (checking)
		return (
			<Alert variant="info" aria-label="Account status">
				<Loader aria-hidden="true" />
				<AlertTitle>
					Checking {total} {total === 1 ? "account" : "accounts"}
				</AlertTitle>
			</Alert>
		);

	if (attention.length === 0)
		return (
			<Alert variant="info" aria-label="Account status">
				<CheckCircle aria-hidden />
				<AlertTitle>{title}</AlertTitle>
				{uncheckedNote && (
					<AlertDescription>{uncheckedNote.trim()}</AlertDescription>
				)}
			</Alert>
		);

	const first = attention[0]!;
	const name = friendlyProviderName(first.row.provider);
	const verb = first.status.action === "reconnect" ? "Reconnect" : "Connect";
	const listed = attention
		.slice(0, 3)
		.map(
			({ row, status }) =>
				`${friendlyProviderName(row.provider)}: ${status.label}`,
		)
		.join(" · ");
	const more =
		attention.length > 3 ? ` · and ${attention.length - 3} more` : "";
	const allowed = canManage(first.row);
	return (
		<Alert
			variant="warning"
			aria-label="Account status"
			action={
				allowed ? (
					<Button
						variant="default"
						size="sm"
						onClick={() => onFix(first.row, first.status.action)}
					>
						{verb} {name}
					</Button>
				) : undefined
			}
		>
			<WarningCircle aria-hidden />
			<AlertTitle>{title}</AlertTitle>
			<AlertDescription>
				{listed}
				{more}.{uncheckedNote}
				{allowed
					? ""
					: ` Ask an organization admin to ${verb.toLowerCase()} ${name}.`}
			</AlertDescription>
		</Alert>
	);
}
