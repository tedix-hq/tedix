import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import {
	accountStatus,
	friendlyProviderName,
} from "@/components/account-list-model";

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
	const used = rows.filter((row) => accountStatus(row).kind !== "available");
	if (used.length === 0) return null;
	if (checking)
		return (
			<Alert variant="info" aria-label="Account status">
				<Loader aria-hidden="true" />
				<AlertTitle>
					Checking {used.length} {used.length === 1 ? "account" : "accounts"}
				</AlertTitle>
			</Alert>
		);
	const attention = used.flatMap((row) => {
		const status = accountStatus(row);
		return status.kind === "attention" ? [{ row, status }] : [];
	});
	const unchecked = used.filter(
		(row) => accountStatus(row).kind === "unchecked",
	).length;
	const uncheckedNote =
		unchecked > 0
			? ` ${unchecked} ${unchecked === 1 ? "account was" : "accounts were"} not checked.`
			: "";

	if (attention.length === 0)
		return (
			<Alert variant="info" aria-label="Account status">
				<CheckCircle aria-hidden />
				<AlertTitle>
					{unchecked === 0
						? used.length === 1
							? "1 account is connected"
							: `All ${used.length} accounts are connected`
						: `${used.length - unchecked} of ${used.length} accounts are connected`}
				</AlertTitle>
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
			<AlertTitle>
				{attention.length === 1
					? "1 account needs attention"
					: `${attention.length} accounts need attention`}
			</AlertTitle>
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
