import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { type ReactNode, useRef, useState } from "react";
import { AccountActions, PrimaryAction } from "@/components/account-actions";
import { AccountDetails } from "@/components/account-details";
import {
	accountLabel,
	accountStatus,
	appNames,
	friendlyProviderName,
	type AccountGroup,
} from "@/components/account-list-model";
import type { AccountListProps } from "@/components/account-list-props";
import { ProviderLogo, StatusLine } from "@/components/account-status-line";
import { Button } from "@/components/kumo/button";
import {
	SectionActions,
	SectionHeader,
	SectionHeading,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";

function listNames(names: readonly string[], max = 3): string {
	if (names.length <= max) return names.join(", ");
	return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

export function usedByLine(group: AccountGroup): string {
	const references = group.accounts.flatMap((row) => row.references);
	const names = appNames(references);
	if (names.length) return `Used by ${listNames(names)}`;
	return group.accounts.every((row) => row.referencesComplete)
		? "Not used by any app yet"
		: "Apps using it could not be loaded";
}

export function AvailableRow({
	group,
	...props
}: AccountListProps & { group: AccountGroup }) {
	const name = friendlyProviderName(group.provider);
	const row = group.accounts[0]!;
	return (
		<li data-account-group={group.provider.appId} className="px-3 py-2.5">
			<SectionHeader className="items-center">
				<SectionHeading>
					<StatusLine status={group.status} />
					<div className="flex items-start gap-2">
						<ProviderLogo provider={group.provider} />
						<div className="min-w-0">
							<Text className="wrap-anywhere">{name}</Text>
							<Text role="label" tone="secondary" className="wrap-anywhere">
								{usedByLine(group)}
							</Text>
						</div>
					</div>
				</SectionHeading>
				<SectionActions>
					<PrimaryAction row={row} status={group.status} props={props} />
				</SectionActions>
			</SectionHeader>
		</li>
	);
}

function accountUsage(row: ConnectionInventoryRow): string | null {
	const count = new Set(row.references.map((reference) => reference.appId))
		.size;
	if (row.referencesComplete) return `${count} ${count === 1 ? "app" : "apps"}`;
	return count ? `${count}+ apps` : null;
}

export function AccountUsage({ row }: { row: ConnectionInventoryRow }) {
	const usage = accountUsage(row);
	return usage ? (
		<>
			<span className="sr-only">Used by </span>
			{usage}
		</>
	) : (
		<span title="App usage unknown">Unknown</span>
	);
}

/**
 * Opens one account's details in a side panel; the list stays visible.
 * `children` is the visible label of the opening button.
 */
export function AccountDetailsButton({
	group,
	row,
	className,
	children,
	...props
}: AccountListProps & {
	group: AccountGroup;
	row: ConnectionInventoryRow;
	className?: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [selectedId, setSelectedId] = useState(row.connectionInstanceId ?? "");
	const trigger = useRef<HTMLButtonElement>(null);
	const { provider, accounts } = group;
	const name = friendlyProviderName(provider);
	const label = accountLabel(row);
	const status = accountStatus(row, props.isChecking);
	const usage = accountUsage(row);
	const selected =
		accounts.find(
			(account) => (account.connectionInstanceId ?? "") === selectedId,
		) ?? row;

	return (
		<>
			<Button
				ref={trigger}
				variant="ghost"
				multiline
				className={className}
				aria-label={
					accounts.length > 1 ? `${name} ${label} details` : `${name} details`
				}
				aria-description={`${label}. ${status.label}. ${usage ? `Used by ${usage}` : "App usage unknown"}.`}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => {
					setSelectedId(row.connectionInstanceId ?? "");
					setOpen(true);
				}}
			>
				{children}
			</Button>
			<Sheet open={open} onOpenChange={setOpen}>
				<SheetContent size="lg" finalFocus={trigger}>
					<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
						<div className="flex min-w-0 items-center gap-3">
							<ProviderLogo provider={provider} />
							<div className="min-w-0">
								<SheetTitle className="wrap-anywhere">{name}</SheetTitle>
								<SheetDescription className="wrap-anywhere">
									{accountLabel(selected)}
								</SheetDescription>
							</div>
						</div>
					</SheetHeader>
					<div className="grid gap-4 px-4 py-4 sm:px-6 sm:py-5">
						{accounts.length > 1 && (
							<div className="flex min-w-0 items-center gap-2">
								<Select
									value={selected.connectionInstanceId ?? ""}
									onValueChange={(id) => {
										if (id !== null) setSelectedId(id);
									}}
								>
									<SelectTrigger
										aria-label="Choose an account"
										className="min-w-0 flex-1"
									>
										<SelectValue>{accountLabel(selected)}</SelectValue>
									</SelectTrigger>
									<SelectContent>
										{accounts.map((account) => (
											<SelectItem
												key={account.connectionInstanceId ?? ""}
												value={account.connectionInstanceId ?? ""}
											>
												{accountLabel(account)}
												{(account.isDefault ?? !account.connectionInstanceId) &&
												accountLabel(account) !== "Default account"
													? " (default)"
													: ""}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<AccountActions
									row={selected}
									status={accountStatus(selected, props.isChecking)}
									props={props}
								/>
							</div>
						)}
						<AccountDetails
							key={selected.connectionInstanceId ?? ""}
							row={selected}
							accounts={accounts}
							props={props}
						/>
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}

/** The account's name and label, as the opening button shows them. */
export function AccountName({
	group,
	row,
}: {
	group: AccountGroup;
	row: ConnectionInventoryRow;
}) {
	const name = friendlyProviderName(group.provider);
	const label = accountLabel(row);
	const onlyDefault =
		group.accounts.length === 1 && label === "Default account";
	return (
		<>
			<span className="shrink-0">
				<ProviderLogo provider={group.provider} className="max-sm:size-5" />
			</span>
			<span className="flex min-w-0 flex-1 items-baseline gap-1.5 sm:gap-3">
				<span
					className={cn(
						"min-w-0 truncate font-normal",
						!onlyDefault && "max-w-[60%] shrink-0",
					)}
					title={name}
				>
					{name}
				</span>
				{onlyDefault ? null : (
					<span
						className="min-w-0 truncate font-normal text-kumo-subtle type-tedix-label"
						title={label}
					>
						{label}
					</span>
				)}
			</span>
		</>
	);
}

/** One connected account on phones: the same name, status, usage and menu as the table. */
export function AccountGroupRow({
	group,
	row,
	...props
}: AccountListProps & { group: AccountGroup; row: ConnectionInventoryRow }) {
	return (
		<li
			data-account-group={group.provider.appId}
			data-account-row={row.connectionInstanceId ?? "default"}
			className="flex items-center gap-1 p-1 sm:gap-2"
		>
			<AccountDetailsButton
				{...props}
				group={group}
				row={row}
				className="min-w-0 flex-1 justify-start gap-1.5 px-1.5 sm:gap-3 sm:px-2"
			>
				<AccountName group={group} row={row} />
				<StatusLine status={accountStatus(row, props.isChecking)} compact />
				<span className="shrink-0 whitespace-nowrap font-normal text-kumo-subtle type-tedix-caption sm:min-w-24 sm:text-right">
					<AccountUsage row={row} />
				</span>
			</AccountDetailsButton>
			<AccountActions
				row={row}
				status={accountStatus(row, props.isChecking)}
				props={props}
			/>
		</li>
	);
}
