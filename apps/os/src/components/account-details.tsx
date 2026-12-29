import { formatDateTime } from "@/lib/time";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { useId, useState, type ReactNode } from "react";
import { AccountAppSelection } from "@/components/account-app-selection";
import { MoreDetails } from "@/components/account-advanced-details";
import { PrimaryAction } from "@/components/account-actions";
import {
	accountStatus,
	appNames,
	friendlyProviderName,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import { PermissionDetails } from "@/components/account-permissions";
import { StatusLine } from "@/components/account-status-line";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

function formatChecked(iso: string | undefined): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	return formatDateTime(date, {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

function DetailSection({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<section
			aria-labelledby={id}
			className="grid min-w-0 gap-2 border-b border-kumo-line pb-4"
		>
			<Text as="h3" id={id} weight="medium">
				{title}
			</Text>
			{children}
		</section>
	);
}

export function AccountDetails({
	row,
	accounts,
	props,
}: {
	row: ConnectionInventoryRow;
	accounts: ConnectionInventoryRow[];
	props: AccountListProps;
}) {
	const status = accountStatus(row, props.isChecking);
	const checked = formatChecked(props.checkedAt);
	const apps = new Map(
		row.references.map((reference) => [reference.appId, reference]),
	);
	const grants = props.renderConsumerGrants?.(row);
	const approvals = [
		...new Set(
			(row.toolCapabilities ?? [])
				.filter(
					({ riskTier }) => riskTier !== "read" && riskTier !== "bounded_write",
				)
				.map(({ label }) => label),
		),
	];

	return (
		<>
			<DetailSection title="Status">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<StatusLine status={status} />
					<div className="flex flex-wrap gap-2">
						<PrimaryAction row={row} status={status} props={props} />
						<Button
							size="sm"
							variant="outline"
							loading={props.isChecking}
							disabled={props.isChecking}
							onClick={props.onCheck}
						>
							Refresh account list
						</Button>
					</div>
				</div>
				<Text role="label" tone="secondary">
					{checked
						? `Account list refreshed ${checked}`
						: "Account list not refreshed yet"}
				</Text>
				{status.kind === "unchecked" && (
					<Text tone="secondary">{status.reason}</Text>
				)}
				<PermissionDetails row={row} />
			</DetailSection>
			<DetailSection
				title={status.kind === "unchecked" ? "Apps that can use it" : "Used by"}
			>
				{apps.size > 0 && (
					<ul className="m-0 list-none p-0">
						{[...apps.values()].map((app) => (
							<li key={app.appId}>
								<Link
									href={`/apps/${encodeURIComponent(app.appId)}`}
									className="flex w-fit items-center wrap-anywhere"
								>
									{appNames([app])[0]}
								</Link>
							</li>
						))}
					</ul>
				)}
				{!row.referencesComplete ? (
					<Text tone="secondary">
						{status.kind === "unchecked"
							? "The app list may be incomplete."
							: "Some app usage could not be checked."}
					</Text>
				) : apps.size === 0 ? (
					<Text tone="secondary">
						{status.kind === "unchecked"
							? "No apps listed"
							: "No apps use this account."}
					</Text>
				) : null}
				<AccountAppSelection accounts={accounts} props={props} />
			</DetailSection>
			<DetailSection title="Access">
				{grants != null && (
					<div className="grid min-w-0 gap-2">
						<Text role="label" weight="medium">
							Who can use this account
						</Text>
						{grants}
					</div>
				)}
				{row.accessCheck && (
					<AccessCheck row={row} check={row.accessCheck} props={props} />
				)}
				{grants == null && !row.accessCheck && (
					<Text tone="secondary">No access settings for this account.</Text>
				)}
			</DetailSection>
			<DetailSection title="Approvals">
				<Text tone="secondary">
					{approvals.length
						? `Tedix asks for approval before running ${new Intl.ListFormat(undefined, { type: "conjunction" }).format(approvals)}.`
						: row.toolCapabilitiesComplete
							? "No tools are listed as requiring approval."
							: "Tool approval requirements are unavailable."}
				</Text>
			</DetailSection>
			<MoreDetails row={row} props={props} />
		</>
	);
}

function AccessCheck({
	row,
	check,
	props,
}: {
	row: ConnectionInventoryRow;
	check: NonNullable<ConnectionInventoryRow["accessCheck"]>;
	props: AccountListProps;
}) {
	const allowed = props.canManage(row);
	const disabled = !allowed || props.isSettingAccessCheck;
	return (
		<div
			className="grid gap-2"
			data-access-check={check.checkEachPersonsAccess ? "on" : "off"}
		>
			<Text role="label" weight="medium">
				Check each person's access
			</Text>
			<Text role="label" tone="secondary">
				When on, readers can see data from this account only if their own{" "}
				{friendlyProviderName(row.provider)} account can open it.
			</Text>
			<div className="flex flex-wrap items-center gap-2">
				<Text role="label">
					{check.checkEachPersonsAccess ? "On" : "Off"} ·{" "}
					{check.source === "admin" ? "set by an admin" : "provider default"}
				</Text>
				<Button
					size="sm"
					variant="outline"
					disabled={disabled}
					title={allowed ? undefined : props.deniedReason(row)}
					onClick={() =>
						props.onSetAccessCheck?.(row, !check.checkEachPersonsAccess)
					}
				>
					{check.checkEachPersonsAccess ? "Turn off" : "Turn on"}
				</Button>
				{check.source === "admin" && (
					<Button
						size="sm"
						variant="ghost"
						disabled={disabled}
						title={allowed ? undefined : props.deniedReason(row)}
						onClick={() => props.onSetAccessCheck?.(row, null)}
					>
						Use default
					</Button>
				)}
			</div>
		</div>
	);
}
