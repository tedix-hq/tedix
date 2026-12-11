import { formatCount } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import type {
	ConnectionInventoryRow,
	ConnectionProvider,
} from "@tedix/api-contract/schemas/connections";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import {
	CaretDown,
	CheckCircle,
	DotsThree,
	MinusCircle,
	Warning,
} from "@phosphor-icons/react";
import { useId, useRef, useState, type ReactNode } from "react";
import { AppLogo } from "@/components/app-logo";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionHeader,
	SectionHeading,
	SectionTitle,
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
import { normalizeConsentPermissions } from "@/shared/consent-permissions";
import { missingGoogleConsentLines } from "@/shared/google-consent-wording";

type Reference = ConnectionInventoryRow["references"][number];
export type AccountOwner = "organization" | "personal";

export type ServiceHealth = {
	status: "checking" | "healthy" | "unhealthy" | "error";
	detail: string;
	appSlug: string;
	toolCount: number | null;
	checkedAt?: string;
};

export type AccountStatus =
	| { kind: "connected"; label: string }
	| { kind: "unchecked"; label: string; reason: string }
	| {
			kind: "attention";
			label: string;
			action: "connect" | "reconnect";
	  }
	| { kind: "available"; label: string; action: "connect" };

/** Presentation names only: providers remain separate authorization boundaries. */
export function friendlyProviderName(
	provider: Pick<ConnectionProvider, "appId" | "name">,
): string {
	if (/^Microsoft Graph Calendar(?: OAuth)?$/i.test(provider.name))
		return "Outlook Calendar";
	if (/^Microsoft Graph Mail(?: OAuth)?$/i.test(provider.name))
		return "Outlook Mail";
	if (/^Google Gmail(?: OAuth)?$/i.test(provider.name)) return "Gmail";
	return provider.name.replace(/ OAuth$/i, "");
}

/** A readable fallback when the API sent no app name: never the raw slug. */
function humanizeAppSlug(slug: string): string {
	const words = slug
		.replace(/-[0-9a-f]{8,}$/i, "")
		.replace(/-tedix$/i, "")
		.split(/[-_]+/)
		.filter(Boolean);
	const text = words.join(" ");
	return text ? text[0]!.toUpperCase() + text.slice(1) : slug;
}

/** Distinct apps by id, with human names. */
export function appNames(references: readonly Reference[]): string[] {
	const byId = new Map<string, string>();
	for (const reference of references)
		if (!byId.has(reference.appId))
			byId.set(
				reference.appId,
				reference.appName?.trim() || humanizeAppSlug(reference.appSlug),
			);
	return [...new Set(byId.values())].sort((a, b) => a.localeCompare(b));
}

function missingPermissions(row: ConnectionInventoryRow) {
	return (row.capabilities ?? []).filter(
		(capability) =>
			capability.verified &&
			(capability.state === "not_configured" ||
				capability.state === "needs_reauth"),
	);
}

function isGoogleProvider(provider: ConnectionProvider): boolean {
	return /google|gmail/i.test(`${provider.appId} ${provider.name}`);
}

/** Google's own consent-screen lines for what is missing; empty elsewhere. */
function consentLines(
	row: ConnectionInventoryRow,
	missing: readonly ConnectionInventoryRow["capabilities"][number][],
): string[] {
	if (!isGoogleProvider(row.provider)) return [];
	return missingGoogleConsentLines(
		missing.flatMap((capability) => capability.requiredScopes),
		row.connection?.scopes ?? [],
	);
}

/** A failed status check proves neither a fault nor an absent account. */
export function accountStatus(row: ConnectionInventoryRow): AccountStatus {
	const attention = (
		label: string,
		action: "connect" | "reconnect" = "reconnect",
	): AccountStatus => ({
		kind: "attention",
		label,
		action,
	});
	const unchecked = (reason: string): AccountStatus => ({
		kind: "unchecked",
		label: "Status not checked",
		reason,
	});
	const isApiKey = row.provider.connectionType === "api_key";
	if (row.accountState === "unknown")
		return unchecked("Couldn't check this account");
	if (row.accountState === "restricted")
		return unchecked("Provider didn't allow a status check");
	if (row.accountState === "expired" || row.connection?.status === "expired")
		return attention(isApiKey ? "Key stopped working" : "Sign-in expired");
	if (row.connection?.status === "reconnect_needed")
		return attention("Sign-in required");
	if (row.connection?.status === "revoked") return attention("Access revoked");
	if (row.accountState === "present" && row.connection) {
		if (missingPermissions(row).length)
			return attention("Connected · Limited access");
		return { kind: "connected", label: "Connected" };
	}
	// A named slot whose sign-in was never finished is an account the person
	// started; it belongs with the accounts, not with the catalog.
	if (row.connectionInstanceId)
		return attention("Sign-in not finished", "connect");
	return { kind: "available", label: "Not connected", action: "connect" };
}

export type AccountGroup = {
	provider: ConnectionProvider;
	accounts: ConnectionInventoryRow[];
	status: AccountStatus;
};

/** The provider account address when known, else the slot name. */
export function accountLabel(row: ConnectionInventoryRow): string {
	return (
		row.accountEmail?.trim() || row.instanceLabel?.trim() || "Default account"
	);
}

/** The slot name, when the address is shown and the name says something else. */
function accountName(row: ConnectionInventoryRow): string | null {
	const name = row.instanceLabel?.trim();
	const email = row.accountEmail?.trim();
	return name && email && name.toLowerCase() !== email.toLowerCase()
		? name
		: null;
}

/** Group by provider: attention, connected, unchecked; unconnected apps last. */
export function groupAccounts(
	rows: readonly ConnectionInventoryRow[],
): AccountGroup[] {
	const byProvider = new Map<string, ConnectionInventoryRow[]>();
	for (const row of rows) {
		const list = byProvider.get(row.provider.appId) ?? [];
		list.push(row);
		byProvider.set(row.provider.appId, list);
	}
	const rank = {
		attention: 0,
		connected: 1,
		unchecked: 2,
		available: 3,
	} as const;
	return [...byProvider.values()]
		.map((list) => {
			const used = list.filter(
				(row) => accountStatus(row).kind !== "available",
			);
			const accounts = used.length ? used : list.slice(0, 1);
			const statuses = accounts.map(accountStatus);
			const status = statuses.reduce((first, next) =>
				rank[next.kind] < rank[first.kind] ? next : first,
			);
			const count = statuses.filter((item) => item.kind === status.kind).length;
			const label =
				accounts.length > 1 && status.kind === "attention"
					? `${count} ${count === 1 ? "needs" : "need"} attention`
					: status.kind === "connected" && count < accounts.length
						? `${count} connected`
						: status.label;
			return {
				provider: list[0]!.provider,
				accounts,
				status: { ...status, label },
			};
		})
		.sort(
			(a, b) =>
				rank[a.status.kind] - rank[b.status.kind] ||
				friendlyProviderName(a.provider).localeCompare(
					friendlyProviderName(b.provider),
				),
		);
}

function connectionServiceSummary(
	serviceHealth: ServiceHealth | undefined,
): string {
	if (!serviceHealth) return "MCP service not checked";
	if (serviceHealth.status === "checking") return "Checking MCP service…";
	if (serviceHealth.status === "error") {
		return `MCP check unavailable${serviceHealth.checkedAt ? ` · Checked ${formatDateTime(new Date(serviceHealth.checkedAt))}` : ""}`;
	}
	const status =
		serviceHealth.status === "healthy" ? "MCP healthy" : "MCP service issue";
	const inventory =
		serviceHealth.toolCount == null
			? "tool inventory unavailable"
			: `${formatCount(serviceHealth.toolCount)} live ${serviceHealth.toolCount === 1 ? "tool" : "tools"}`;
	return `${status} · ${inventory}${serviceHealth.checkedAt ? ` · Checked ${formatDateTime(new Date(serviceHealth.checkedAt))}` : ""}`;
}

/** Recent real calls, as the gateway saw them; "" when none were recorded. */
export function upstreamCallSummary(
	health: NonNullable<Reference["upstreamHealth"]> | undefined,
): string {
	if (!health || health.state === "unknown") return "No calls yet";
	const when = (iso: string | null) => {
		const date = iso ? new Date(iso) : null;
		return date && !Number.isNaN(date.getTime()) ? formatDateTime(date) : null;
	};
	const parts = [
		health.state === "failing" ? "Failing" : "Working",
		health.lastSuccessAt
			? `last success ${when(health.lastSuccessAt) ?? "unknown"}`
			: "no success yet",
		health.medianLatencyMs == null
			? null
			: `median ${formatCount(health.medianLatencyMs)} ms over ${formatCount(health.sampleCount)} ${health.sampleCount === 1 ? "call" : "calls"}`,
	];
	if (health.lastError)
		parts.push(
			`last error: ${health.lastError}${when(health.lastErrorAt) ? ` (${when(health.lastErrorAt)})` : ""}`,
		);
	return parts.filter(Boolean).join(" · ");
}

function formatChecked(iso: string | undefined): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	return formatDateTime(date, {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

function listNames(names: readonly string[], max = 3): string {
	if (names.length <= max) return names.join(", ");
	return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

interface AccountListProps {
	owner: AccountOwner;
	groups: AccountGroup[];
	/** Search and status filters affect the list while details use the full groups. */
	visibleGroups?: AccountGroup[];
	/** When the inventory was read; the result of each row's last check. */
	checkedAt?: string;
	isChecking: boolean;
	onCheck: () => void;
	canManage: (row: ConnectionInventoryRow) => boolean;
	deniedReason: (row: ConnectionInventoryRow) => string;
	canAdd: (provider: ConnectionProvider) => boolean;
	canBind: boolean;
	isConnecting: boolean;
	isDisconnecting: boolean;
	isBinding: boolean;
	onConnect: (row: ConnectionInventoryRow) => void;
	onReconnect: (row: ConnectionInventoryRow) => void;
	onDisconnect: (row: ConnectionInventoryRow) => void;
	onRename: (row: ConnectionInventoryRow) => void;
	onAdd: (provider: ConnectionProvider) => void;
	onAccountModeChange?: (
		provider: ConnectionProvider,
		accountMode: "single" | "multiple",
	) => void;
	isAccountModePending?: boolean;
	onBind: (row: ConnectionInventoryRow, reference: Reference) => void;
	/** Org admin override; null returns the account to its provider default. */
	onSetAccessCheck?: (
		row: ConnectionInventoryRow,
		checkEachPersonsAccess: boolean | null,
	) => void;
	isSettingAccessCheck?: boolean;
	renderConsumerGrants?: (row: ConnectionInventoryRow) => ReactNode;
	serviceHealth: Record<string, ServiceHealth | undefined>;
	onCheckService: (appSlugs: string[]) => void;
	/** Open "Available to connect" without a click (search, filters, empty list). */
	availableOpen?: boolean;
}

export function AccountList(props: AccountListProps) {
	const connectedHeading = useId();
	const visibleGroups = props.visibleGroups ?? props.groups;
	const active = visibleGroups.filter(
		(group) => group.status.kind !== "available",
	);
	const available = visibleGroups.filter(
		(group) => group.status.kind === "available",
	);
	const groupsByProvider = new Map(
		props.groups.map((group) => [group.provider.appId, group]),
	);
	const [showAvailable, setShowAvailable] = useState(false);
	const availableOpen =
		showAvailable || props.availableOpen || active.length === 0;
	return (
		<>
			{active.length > 0 && (
				<PageSection aria-labelledby={connectedHeading}>
					<SectionTitle id={connectedHeading}>Connected accounts</SectionTitle>
					<Collection aria-labelledby={connectedHeading}>
						{active.flatMap((group) =>
							group.accounts.map((row) => (
								<AccountGroupRow
									key={JSON.stringify([
										group.provider.appId,
										row.connectionInstanceId,
									])}
									{...props}
									group={groupsByProvider.get(group.provider.appId) ?? group}
									row={row}
								/>
							)),
						)}
					</Collection>
				</PageSection>
			)}
			{available.length > 0 && (
				<PageSection aria-label="Available to connect">
					<Collapsible open={availableOpen} onOpenChange={setShowAvailable}>
						<CollapsibleDefaultTrigger>
							Available to connect
							<span className="ms-1.5 text-kumo-subtle tabular-nums">
								{" "}
								{available.length}
							</span>
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<Collection aria-label="Available to connect" className="mt-2">
								{available.map((group) => (
									<AvailableRow
										key={group.provider.appId}
										{...props}
										group={group}
									/>
								))}
							</Collection>
						</CollapsibleDefaultContent>
					</Collapsible>
				</PageSection>
			)}
		</>
	);
}

function ProviderLogo({
	provider,
	className,
}: {
	provider: ConnectionProvider;
	className?: string;
}) {
	return (
		<AppLogo
			id={provider.appId}
			name={friendlyProviderName(provider)}
			providerLogoUrl={provider.logoUrl}
			size="sm"
			className={className}
			decorative
		/>
	);
}

const statusStyle = {
	connected: { icon: CheckCircle, variant: "success" },
	attention: { icon: Warning, variant: "warning" },
	unchecked: { icon: MinusCircle, variant: "secondary" },
	available: { icon: MinusCircle, variant: "secondary" },
} as const;

const compactStatusLabels: Record<string, string> = {
	"Connected · Limited access": "Limited",
	"Status not checked": "Unchecked",
	"Sign-in expired": "Expired",
	"Sign-in required": "Sign in",
	"Sign-in not finished": "Incomplete",
	"Key stopped working": "Key invalid",
	"Access revoked": "Revoked",
};

export function StatusLine({
	status,
	compact = false,
}: {
	status: AccountStatus;
	compact?: boolean;
}) {
	const { icon: Icon, variant } = statusStyle[status.kind];
	return (
		<Badge
			data-account-status={status.kind}
			variant={variant}
			className={
				compact
					? "shrink-0 gap-1 max-sm:px-1.5"
					: "max-w-full gap-1 whitespace-normal text-left"
			}
			title={status.kind === "unchecked" ? status.reason : status.label}
		>
			<Icon
				aria-hidden
				className={
					compact ? "hidden size-3.5 shrink-0 sm:block" : "size-3.5 shrink-0"
				}
			/>
			{compact ? (
				<>
					<span className="hidden sm:inline">{status.label}</span>
					<span className="type-tedix-caption sm:hidden">
						{compactStatusLabels[status.label] ?? status.label}
					</span>
				</>
			) : (
				<span>{status.label}</span>
			)}
		</Badge>
	);
}

function usedByLine(group: AccountGroup): string {
	const references = group.accounts.flatMap((row) => row.references);
	const names = appNames(references);
	if (names.length) return `Used by ${listNames(names)}`;
	return group.accounts.every((row) => row.referencesComplete)
		? "Not used by any app yet"
		: "Apps using it could not be loaded";
}

function PrimaryAction({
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

function AvailableRow({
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
							<Text weight="medium" className="wrap-anywhere">
								{name}
							</Text>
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

function AccountGroupRow({
	group,
	row,
	...props
}: AccountListProps & { group: AccountGroup; row: ConnectionInventoryRow }) {
	const [open, setOpen] = useState(false);
	const [selectedId, setSelectedId] = useState(row.connectionInstanceId ?? "");
	const trigger = useRef<HTMLButtonElement>(null);
	const { provider, accounts } = group;
	const name = friendlyProviderName(provider);
	const label = accountLabel(row);
	const status = accountStatus(row);
	const count = new Set(row.references.map((reference) => reference.appId))
		.size;
	const usage = row.referencesComplete
		? `${count} ${count === 1 ? "app" : "apps"}`
		: count
			? `${count}+ apps`
			: null;
	const selected =
		accounts.find(
			(account) => (account.connectionInstanceId ?? "") === selectedId,
		) ?? row;

	return (
		<li
			data-account-group={provider.appId}
			data-account-row={row.connectionInstanceId ?? "default"}
			className="flex items-center gap-1 p-1 sm:gap-2"
		>
			<Button
				ref={trigger}
				variant="ghost"
				multiline
				className="min-w-0 flex-1 justify-start gap-1.5 px-1.5 sm:gap-3 sm:px-2"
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
				<span className="shrink-0">
					<ProviderLogo provider={provider} className="max-sm:size-5" />
				</span>
				<span className="flex min-w-0 flex-1 items-baseline gap-1.5 sm:gap-3">
					<span className="min-w-0 shrink-0 truncate max-w-[60%]" title={name}>
						{name}
					</span>
					<span
						className="min-w-0 truncate font-normal text-kumo-subtle type-tedix-label"
						title={label}
					>
						{label}
					</span>
				</span>
				<StatusLine status={status} compact />
				<span className="shrink-0 whitespace-nowrap font-normal text-kumo-subtle type-tedix-caption sm:min-w-24 sm:text-right">
					{usage ? (
						<>
							<span className="max-sm:sr-only">Used by </span>
							{usage}
						</>
					) : (
						<span title="App usage unknown">Unknown</span>
					)}
				</span>
			</Button>
			<AccountActions row={row} status={status} props={props} />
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
									status={accountStatus(selected)}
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
		</li>
	);
}

function AccountActions({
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
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={`Actions for ${friendlyProviderName(row.provider)} ${accountLabel(row)}`}
					/>
				}
			>
				<DotsThree aria-hidden weight="bold" className="size-5" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuGroup>
					{!allowed && (
						<DropdownMenuLabel>{props.deniedReason(row)}</DropdownMenuLabel>
					)}
					<DropdownMenuItem disabled={props.isChecking} onClick={props.onCheck}>
						Check now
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
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function DetailRow({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
			<dt className="text-kumo-subtle type-tedix-label">{term}</dt>
			<dd className="m-0 min-w-0 break-words text-kumo-default type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

function permissionState(
	capability: ConnectionInventoryRow["capabilities"][number],
): string {
	if (!capability.verified) return "Couldn't check";
	if (capability.state === "connected") return "Granted";
	if (capability.state === "needs_reauth") return "Sign-in needed";
	if (capability.state === "not_supported") return "Not available here";
	return "Not granted";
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

function AccountDetails({
	row,
	accounts,
	props,
}: {
	row: ConnectionInventoryRow;
	accounts: ConnectionInventoryRow[];
	props: AccountListProps;
}) {
	const status = accountStatus(row);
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
							Check now
						</Button>
					</div>
				</div>
				<Text role="label" tone="secondary">
					{checked ? `Last checked ${checked}` : "Not checked yet"}
				</Text>
				{status.kind === "unchecked" && (
					<Text tone="secondary">{status.reason}</Text>
				)}
				<PermissionDetails row={row} />
			</DetailSection>
			<DetailSection title="Used by">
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
					<Text tone="secondary">Some app usage could not be checked.</Text>
				) : apps.size === 0 ? (
					<Text tone="secondary">No apps use this account.</Text>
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

function AccountAppSelection({
	accounts,
	props,
}: {
	accounts: ConnectionInventoryRow[];
	props: AccountListProps;
}) {
	const [selection, setSelection] = useState<{
		row: ConnectionInventoryRow;
		app: Reference;
	} | null>(null);
	if (!props.canBind) return null;
	const eligibleAccounts = accounts.filter(
		(row) => row.connectionInstanceId && row.bindingTargets?.length,
	);
	const apps = new Map(
		eligibleAccounts
			.flatMap((row) => row.bindingTargets ?? [])
			.map((app) => [app.appId, app] as const),
	);
	if (!apps.size) return null;
	const referencesComplete = accounts.every((row) => row.referencesComplete);
	return (
		<section className="grid gap-2 py-2" aria-label="App account assignment">
			<Text weight="medium">App account assignment</Text>
			{[...apps.values()].map((app) => {
				const name = appNames([app])[0];
				const current = accounts.find((row) =>
					row.references.some((reference) => reference.appId === app.appId),
				);
				return (
					<div
						key={app.appId}
						data-app-account={app.appSlug}
						className="grid gap-1"
					>
						<Text role="body">
							{current
								? `${name} uses ${accountLabel(current)}`
								: referencesComplete
									? `${name} uses no account yet`
									: `Couldn't check which account ${name} uses`}
						</Text>
						<div className="flex flex-wrap gap-2">
							{eligibleAccounts
								.filter(
									(row) =>
										row !== current &&
										row.bindingTargets?.some(
											(target) => target.appId === app.appId,
										),
								)
								.map((row) => (
									<Button
										key={row.connectionInstanceId}
										size="sm"
										variant="outline"
										multiline
										className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
										disabled={props.isBinding || row.accountState !== "present"}
										onClick={() => setSelection({ row, app })}
									>
										Use {accountLabel(row)} for {name}
									</Button>
								))}
						</div>
					</div>
				);
			})}
			<Dialog
				open={selection !== null}
				onOpenChange={(open) => {
					if (!open) setSelection(null);
				}}
			>
				{selection && (
					<DialogContent>
						<DialogHeader>
							<DialogTitle>
								Change the account for {appNames([selection.app])[0]}?
							</DialogTitle>
							<DialogDescription>
								{appNames([selection.app])[0]} will use{" "}
								{accountLabel(selection.row)}. This changes the account for
								future calls to that app.
							</DialogDescription>
						</DialogHeader>
						<DialogFooter>
							<Button variant="outline" onClick={() => setSelection(null)}>
								Cancel
							</Button>
							<Button
								disabled={props.isBinding}
								onClick={() => {
									props.onBind(selection.row, selection.app);
									setSelection(null);
								}}
							>
								Use this account
							</Button>
						</DialogFooter>
					</DialogContent>
				)}
			</Dialog>
		</section>
	);
}

function PermissionDetails({ row }: { row: ConnectionInventoryRow }) {
	const capabilities = row.capabilities ?? [];
	if (
		!capabilities.length ||
		(capabilities.length === 1 &&
			capabilities[0]?.id === "access" &&
			capabilities[0].state === "connected" &&
			capabilities[0].verified)
	)
		return null;
	const lines = consentLines(row, missingPermissions(row));
	return (
		<Collapsible>
			<CollapsibleTrigger className="group w-fit">
				Permissions
				<CaretDown
					aria-hidden
					className="size-3.5 shrink-0 group-aria-expanded:rotate-180"
				/>
			</CollapsibleTrigger>
			<CollapsibleContent className="text-kumo-default type-tedix-label">
				<div className="ms-1 grid gap-2 border-s-2 border-kumo-line pb-1 ps-3">
					<PermissionList capabilities={capabilities} />
					{lines.length > 0 && (
						<div className="grid gap-1">
							<Text role="label" tone="secondary">
								On Google's consent screen, allow:
							</Text>
							<ul className="m-0 list-disc ps-4">
								{lines.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</div>
					)}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function PermissionList({
	capabilities,
}: {
	capabilities: ConnectionInventoryRow["capabilities"];
}) {
	return (
		<ul className="m-0 grid list-none gap-1 p-0">
			{capabilities.map((capability) => (
				<li
					key={capability.id}
					data-connection-capability={capability.id}
					className="flex flex-wrap items-center gap-x-2"
				>
					<span>{capability.label}</span>
					<span className="text-kumo-subtle">
						{permissionState(capability)}
					</span>
					{(capability.state === "not_configured" ||
						capability.state === "needs_reauth") && (
						<Link
							href={capability.setupUrl}
							aria-label={`Set up ${capability.label}`}
							className="inline-flex min-h-8 items-center max-sm:min-h-11"
						>
							Grant access
						</Link>
					)}
				</li>
			))}
		</ul>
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
						onClick={() => props.onSetAccessCheck?.(row, null)}
					>
						Use default
					</Button>
				)}
			</div>
		</div>
	);
}

function MoreDetails({
	row,
	props,
}: {
	row: ConnectionInventoryRow;
	props: AccountListProps;
}) {
	const { provider } = row;
	const mode = connectionAccountMode(provider);
	const scopes = normalizeConsentPermissions(
		row.connection?.scopes ?? [],
		provider.credentialProfile?.scopeGroups ?? [],
	);
	const appsBySlug = new Map(
		row.references.map((ref) => [
			ref.appSlug,
			ref.appName?.trim() || humanizeAppSlug(ref.appSlug),
		]),
	);
	const slugs = [...appsBySlug.keys()].sort();
	const checking = slugs.some(
		(slug) => props.serviceHealth[slug]?.status === "checking",
	);
	const connectedBy =
		props.owner === "organization" ? row.connection?.connectedByEmail : null;

	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<dl className="m-0 grid gap-3 pt-2">
					<DetailRow term="Sign-in method">
						{provider.connectionType === "api_key"
							? "API key"
							: `OAuth${provider.registrationMode ? ` (${provider.registrationMode})` : ""}`}
					</DetailRow>
					{connectedBy && (
						<DetailRow term="Connected by">{connectedBy}</DetailRow>
					)}
					{accountName(row) && (
						<DetailRow term="Account name">{accountName(row)}</DetailRow>
					)}
					{provider.description && (
						<DetailRow term="Provider note">{provider.description}</DetailRow>
					)}
					<DetailRow term="App">
						<span title={provider.appId}>{friendlyProviderName(provider)}</span>
					</DetailRow>
					{row.connectionInstanceId && (
						<DetailRow term="Connection">
							<span title={row.connectionInstanceId}>{accountLabel(row)}</span>
						</DetailRow>
					)}
					{scopes.length > 0 && (
						<DetailRow term="Granted scopes">
							<div className="flex flex-wrap gap-1">
								{scopes.map(({ name }) => (
									<Badge
										key={name}
										variant="outline"
										className="max-w-full wrap-anywhere whitespace-normal"
									>
										{name}
									</Badge>
								))}
							</div>
						</DetailRow>
					)}
					<DetailRow term="Account policy">
						<div className="grid gap-1.5">
							{props.owner === "organization" &&
							props.onAccountModeChange &&
							provider.availableAccountModes.length > 1 ? (
								<Select
									disabled={!props.canManage(row) || props.isAccountModePending}
									value={mode.mode}
									onValueChange={(value) => {
										if (value && value !== mode.mode)
											props.onAccountModeChange?.(provider, value);
									}}
								>
									<SelectTrigger
										aria-label={`Accounts allowed for ${friendlyProviderName(provider)}`}
									>
										<SelectValue>
											{mode.mode === "single"
												? "Allow one account"
												: "Allow multiple accounts"}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="single">Allow one account</SelectItem>
										<SelectItem value="multiple">
											Allow multiple accounts
										</SelectItem>
									</SelectContent>
								</Select>
							) : (
								<span>
									{mode.mode === "single" ? "One account" : "Multiple accounts"}
								</span>
							)}
							<Text role="label" tone="secondary">
								{mode.reason}
							</Text>
						</div>
					</DetailRow>
					{slugs.length > 0 && (
						<>
							<DetailRow term="App identifiers">
								<span
									data-connection-app-identifiers
									className="block min-w-0 wrap-anywhere"
								>
									{slugs.join(", ")}
								</span>
							</DetailRow>
							<DetailRow term="MCP services">
								<div
									data-connection-service-health
									className="grid min-w-0 gap-2 wrap-anywhere"
								>
									<Button
										size="sm"
										variant="outline"
										className="w-fit"
										loading={checking}
										disabled={checking}
										onClick={() => props.onCheckService(slugs)}
									>
										Check MCP services
									</Button>
									<Text role="label" tone="secondary">
										This checks the MCP protocol only.
									</Text>
									{slugs.map((slug) => {
										const health = props.serviceHealth[slug];
										return (
											<div key={slug}>
												<Text role="label" weight="medium">
													{appsBySlug.get(slug)}
												</Text>
												<Text role="label" tone="secondary">
													{connectionServiceSummary(health)}
												</Text>
												<Text role="label" tone="secondary">
													{upstreamCallSummary(
														row.references.find((ref) => ref.appSlug === slug)
															?.upstreamHealth,
													)}
												</Text>
												{health?.detail && (
													<Text role="label" tone="secondary">
														{health.detail}
													</Text>
												)}
											</div>
										);
									})}
								</div>
							</DetailRow>
						</>
					)}
				</dl>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
