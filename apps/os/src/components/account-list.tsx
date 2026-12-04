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
	Plus,
	Warning,
} from "@phosphor-icons/react";
import { useId, useState, type ReactNode } from "react";
import { AppLogo } from "@/components/app-logo";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { cn } from "@/components/kumo/cn";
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
import { Collection, PageSection } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { normalizeConsentPermissions } from "@/shared/consent-permissions";
import { missingGoogleConsentLines } from "@/shared/google-consent-wording";
import { ConnectionToolSummary } from "@/components/connection-tool-summary";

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
export function humanizeAppSlug(slug: string): string {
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

function accountFacts(row: ConnectionInventoryRow): string {
	const apps = appNames(row.references);
	return [
		accountName(row),
		apps.length
			? `Used by ${listNames(apps)}`
			: row.referencesComplete
				? "No apps assigned"
				: null,
	]
		.filter(Boolean)
		.join(" · ");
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

export function connectionServiceSummary(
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

export interface AccountListProps {
	owner: AccountOwner;
	groups: AccountGroup[];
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
	onCheckService: (providerId: string, appSlug: string) => void;
	/** Open "Available to connect" without a click (search, filters, empty list). */
	availableOpen?: boolean;
}

export function AccountList(props: AccountListProps) {
	const active = props.groups.filter(
		(group) => group.status.kind !== "available",
	);
	const available = props.groups.filter(
		(group) => group.status.kind === "available",
	);
	const [showAvailable, setShowAvailable] = useState(false);
	const availableOpen =
		showAvailable || props.availableOpen || active.length === 0;
	return (
		<>
			{active.length > 0 && (
				<PageSection aria-label="Connected accounts">
					<Collection aria-label="Connected accounts">
						{active.map((group) => (
							<AccountGroupRow
								key={group.provider.appId}
								{...props}
								group={group}
							/>
						))}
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

function ProviderLogo({ provider }: { provider: ConnectionProvider }) {
	return (
		<AppLogo
			id={provider.appId}
			name={friendlyProviderName(provider)}
			providerLogoUrl={provider.logoUrl}
			size="sm"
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

export function StatusLine({ status }: { status: AccountStatus }) {
	const { icon: Icon, variant } = statusStyle[status.kind];
	return (
		<Badge
			data-account-status={status.kind}
			variant={variant}
			className="max-w-full gap-1 whitespace-normal text-left"
			title={status.kind === "unchecked" ? status.reason : undefined}
		>
			<Icon aria-hidden className="size-3.5 shrink-0" />
			<span>{status.label}</span>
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

const providerRowColumns =
	"grid grid-cols-[2rem_minmax(0,1fr)_6rem_2rem] items-center gap-x-2 px-3 sm:grid-cols-[2rem_minmax(0,1fr)_12rem_6rem_2rem] sm:gap-x-3";

function AvailableRow({
	group,
	...props
}: AccountListProps & { group: AccountGroup }) {
	const name = friendlyProviderName(group.provider);
	const row = group.accounts[0]!;
	return (
		<li
			data-account-group={group.provider.appId}
			className={cn(providerRowColumns, "py-2.5")}
		>
			<ProviderLogo provider={group.provider} />
			<div className="min-w-0">
				<Text weight="medium" className="wrap-anywhere">
					{name}
				</Text>
				<Text role="label" tone="secondary" className="wrap-anywhere">
					{usedByLine(group)}
				</Text>
			</div>
			<div className="col-start-3 justify-self-end sm:col-start-4">
				<PrimaryAction row={row} status={group.status} props={props} />
			</div>
		</li>
	);
}

function AccountGroupRow({
	group,
	...props
}: AccountListProps & { group: AccountGroup }) {
	const [open, setOpen] = useState(false);
	const descriptionId = useId();
	const { provider, accounts, status } = group;
	const name = friendlyProviderName(provider);
	const single = accounts.length === 1 ? accounts[0]! : null;
	const showStatus = single !== null || !open;
	return (
		<li data-account-group={provider.appId}>
			<Collapsible open={open} onOpenChange={setOpen}>
				{/* The trigger is the row's hover surface: -mx-3 px-3 stretches it
				    to the Collection's edges with the row inset inside, as Kumo's
				    Table rows do, while the subgrid tracks stay unchanged. */}
				<div className={providerRowColumns}>
					<CollapsibleTrigger
						className="col-span-full row-start-1 -mx-3 grid min-w-0 grid-cols-subgrid items-center gap-y-0.5 rounded-none px-3 py-2.5 text-left text-kumo-default"
						aria-label={`${name} details`}
						aria-describedby={`${descriptionId}-count${showStatus ? ` ${descriptionId}-status` : ""}`}
					>
						<span className="col-start-1 row-start-1 row-span-2 sm:row-span-1">
							<ProviderLogo provider={provider} />
						</span>
						<span className="col-start-2 row-start-1 grid min-w-0">
							<Text as="span" weight="medium" className="wrap-anywhere">
								{name}
							</Text>
							<Text
								id={`${descriptionId}-count`}
								as="span"
								role="label"
								tone="secondary"
							>
								{!single && `${accounts.length} accounts`}
							</Text>
						</span>
						{showStatus && (
							<span
								id={`${descriptionId}-status`}
								className="col-start-2 row-start-2 min-w-0 justify-self-start max-sm:col-end-4 sm:col-start-3 sm:row-start-1"
							>
								<StatusLine status={status} />
							</span>
						)}
						<CaretDown
							aria-hidden
							className={cn(
								"col-start-4 row-start-1 row-span-2 size-4 justify-self-center text-kumo-subtle transition-transform motion-reduce:transition-none sm:col-start-5 sm:row-span-1",
								open && "rotate-180",
							)}
						/>
					</CollapsibleTrigger>
					{single && (
						<div className="pointer-events-none relative col-start-3 row-start-1 justify-self-end sm:col-start-4 [&>button]:pointer-events-auto">
							<PrimaryAction row={single} status={status} props={props} />
						</div>
					)}
				</div>
				<CollapsibleContent>
					<AccountDetails group={group} props={props} />
				</CollapsibleContent>
			</Collapsible>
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
	const reconnect = status.kind === "connected" || status.kind === "unchecked";
	const canDisconnect = Boolean(row.connection || row.connectionInstanceId);
	if (!reconnect && !canDisconnect) return null;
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
					{reconnect && (
						<DropdownMenuItem
							disabled={!allowed || props.isConnecting}
							onClick={() => props.onReconnect(row)}
						>
							Reconnect
						</DropdownMenuItem>
					)}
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

function AccountLine({
	row,
	multiple,
	props,
}: {
	row: ConnectionInventoryRow;
	multiple: boolean;
	props: AccountListProps;
}) {
	const status = accountStatus(row);
	const label = accountLabel(row);
	const facts = accountFacts(row);
	const connectedBy =
		props.owner === "organization" ? row.connection?.connectedByEmail : null;
	const isDefault = row.isDefault ?? !row.connectionInstanceId;
	return (
		<li
			data-account-row={row.connectionInstanceId ?? "default"}
			className="grid gap-1 py-2"
		>
			<div className="grid grid-cols-[minmax(0,1fr)_6rem_2rem] items-center gap-x-2 gap-y-1 sm:grid-cols-[minmax(0,1fr)_12rem_6rem_2rem] sm:gap-x-3">
				<div className="col-start-1 row-start-1 grid min-w-0 gap-0.5">
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						<Text weight="medium" className="min-w-0 wrap-anywhere">
							{label}
						</Text>
						{isDefault && label !== "Default account" && (
							<Badge variant="outline">Default</Badge>
						)}
					</div>
					{facts && (
						<Text
							role="label"
							tone="secondary"
							className="wrap-anywhere"
							data-account-facts
						>
							{facts}
						</Text>
					)}
					{connectedBy && (
						<Text role="label" tone="secondary" className="wrap-anywhere">
							Connected by {connectedBy}
						</Text>
					)}
				</div>
				{multiple && (
					<>
						<div className="col-start-1 row-start-2 min-w-0 justify-self-start max-sm:col-end-3 sm:col-start-2 sm:row-start-1">
							<StatusLine status={status} />
						</div>
						<div className="col-start-2 row-start-1 justify-self-end sm:col-start-3">
							<PrimaryAction row={row} status={status} props={props} />
						</div>
					</>
				)}
				<div className="col-start-3 row-start-1 justify-self-center sm:col-start-4">
					<AccountActions row={row} status={status} props={props} />
				</div>
			</div>
			<PermissionDetails row={row} multiple={multiple} />
		</li>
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

function AccountDetails({
	group,
	props,
}: {
	group: AccountGroup;
	props: AccountListProps;
}) {
	const { provider, accounts } = group;
	const name = friendlyProviderName(provider);
	return (
		<div className="grid gap-1 border-t border-kumo-line px-3 pb-2 sm:ps-14">
			<ul
				aria-label={`${name} accounts`}
				className="m-0 grid list-none divide-y divide-kumo-line p-0"
			>
				{accounts.map((row) => (
					<AccountLine
						key={row.connectionInstanceId ?? "default"}
						row={row}
						multiple={accounts.length > 1}
						props={props}
					/>
				))}
			</ul>
			<AccountAppSelection accounts={accounts} props={props} />
			<ConnectionToolSummary
				providerName={name}
				capabilities={accounts.flatMap((row) => row.toolCapabilities ?? [])}
			/>
			<MoreDetails group={group} props={props} />
		</div>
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
		<section
			className="grid gap-2 py-2"
			aria-label="Which account each app uses"
		>
			<Text weight="medium">Which account each app uses</Text>
			<Text role="body" tone="secondary">
				Choose the account an app should use. To change who can use the account,
				open Details.
			</Text>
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

function PermissionDetails({
	row,
	multiple,
}: {
	row: ConnectionInventoryRow;
	multiple: boolean;
}) {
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
			<CollapsibleTrigger
				className="group w-fit"
				aria-label={
					multiple ? `Permissions for ${accountLabel(row)}` : undefined
				}
			>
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

function MoreDetails({
	group,
	props,
}: {
	group: AccountGroup;
	props: AccountListProps;
}) {
	const { provider, accounts, status } = group;
	const name = friendlyProviderName(provider);
	const mode = connectionAccountMode(provider);
	const multiple = accounts.length > 1;
	const single = accounts[0]!;
	const names = appNames(accounts.flatMap((row) => row.references));
	const allowed = props.canManage(single);
	const checked = formatChecked(props.checkedAt);
	const renamable = accounts.filter((row) => row.connectionInstanceId);
	const accessChecked = accounts.filter((row) => row.accessCheck);
	const renderConsumerGrants = props.renderConsumerGrants;
	const health = props.serviceHealth[provider.appId];
	const slugs = [
		...new Set(
			accounts.flatMap((row) => row.references.map((ref) => ref.appSlug)),
		),
	].sort();
	const permissions = [
		...new Set(
			accounts.flatMap((row) =>
				normalizeConsentPermissions(
					row.connection?.scopes ?? [],
					provider.credentialProfile?.scopeGroups ?? [],
				).map((permission) => permission.name),
			),
		),
	];
	return (
		<Collapsible>
			<div className="-ms-2 flex flex-wrap items-center gap-x-2">
				{mode.mode === "multiple" && props.canAdd(provider) && (
					<Button
						variant="ghost"
						size="sm"
						disabled={props.isConnecting}
						onClick={() => props.onAdd(provider)}
					>
						<Plus aria-hidden className="size-4" />
						Add account
					</Button>
				)}
				<CollapsibleDefaultTrigger>Details</CollapsibleDefaultTrigger>
			</div>
			<CollapsibleDefaultContent>
				<div className="grid gap-4 pt-2">
					<dl className="m-0 grid gap-3">
						{renderConsumerGrants
							? accounts.map((row) => {
									const grants = renderConsumerGrants(row);
									return grants == null ? null : (
										<DetailRow
											key={row.connectionInstanceId ?? "default"}
											term={
												multiple
													? `Who can use ${accountLabel(row)}`
													: "Who can use this"
											}
										>
											{grants}
										</DetailRow>
									);
								})
							: null}
						<DetailRow term="Last checked">
							<div className="flex flex-wrap items-center gap-2">
								<span>
									{checked ?? "Not checked yet"}
									{!multiple &&
										status.kind === "unchecked" &&
										` · ${status.reason}`}
								</span>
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
						</DetailRow>
						<DetailRow term="Used by">
							{names.length ? names.join(", ") : usedByLine(group)}
						</DetailRow>
						<DetailRow term="Accounts">
							{props.owner === "organization" &&
							props.onAccountModeChange &&
							provider.availableAccountModes.length > 1 ? (
								<div className="grid gap-1.5">
									<Select
										disabled={!allowed || props.isAccountModePending}
										value={mode.mode}
										onValueChange={(value) => {
											if (!value || value === mode.mode) return;
											props.onAccountModeChange?.(
												provider,
												value as "single" | "multiple",
											);
										}}
									>
										<SelectTrigger aria-label={`Accounts allowed for ${name}`}>
											<SelectValue>
												{mode.mode === "single"
													? "One account"
													: "Several accounts"}
											</SelectValue>
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="single">One account</SelectItem>
											<SelectItem value="multiple">Several accounts</SelectItem>
										</SelectContent>
									</Select>
									<span>{mode.reason}</span>
								</div>
							) : (
								<>
									{mode.mode === "single"
										? "One account. "
										: "Multiple accounts. "}
									{mode.reason}
								</>
							)}
						</DetailRow>
						{accessChecked.length > 0 && (
							<DetailRow term="Check each person's access">
								<div className="grid gap-2">
									<span className="text-kumo-subtle">
										When on, an app shows something read through this account
										only if the reader's own {name} account can open it too.
									</span>
									{accessChecked.map((row) => {
										const check = row.accessCheck!;
										const manageable = props.canManage(row);
										return (
											<div
												key={row.connectionInstanceId}
												className="flex flex-wrap items-center gap-2"
												data-access-check={
													check.checkEachPersonsAccess ? "on" : "off"
												}
											>
												<span>
													{multiple ? `${accountLabel(row)}: ` : ""}
													{check.checkEachPersonsAccess ? "On" : "Off"}
													<span className="text-kumo-subtle">
														{check.source === "admin"
															? " · set by an admin"
															: ` · default for ${name}`}
													</span>
												</span>
												<Button
													size="sm"
													variant="outline"
													disabled={!manageable || props.isSettingAccessCheck}
													title={
														manageable ? undefined : props.deniedReason(row)
													}
													onClick={() =>
														props.onSetAccessCheck?.(
															row,
															!check.checkEachPersonsAccess,
														)
													}
												>
													{check.checkEachPersonsAccess
														? "Turn off"
														: "Turn on"}
												</Button>
												{check.source === "admin" && (
													<Button
														size="sm"
														variant="ghost"
														disabled={!manageable || props.isSettingAccessCheck}
														onClick={() => props.onSetAccessCheck?.(row, null)}
													>
														Use default
													</Button>
												)}
											</div>
										);
									})}
								</div>
							</DetailRow>
						)}
						<DetailRow term="Sign-in method">
							{provider.connectionType === "api_key"
								? "API key"
								: `OAuth${provider.registrationMode ? ` (${provider.registrationMode})` : ""}`}
						</DetailRow>
						{provider.description && (
							<DetailRow term="Provider note">{provider.description}</DetailRow>
						)}
						{permissions.length > 0 && (
							<DetailRow term="Granted scopes">
								{permissions.join(", ")}
							</DetailRow>
						)}
						<DetailRow term="Provider ID">
							<code className="type-tedix-label">{provider.appId}</code>
						</DetailRow>
						{renamable.length > 0 && (
							<DetailRow term="Account IDs">
								{renamable
									.map(
										(row) =>
											`${accountLabel(row)}: ${row.connectionInstanceId}`,
									)
									.join(", ")}
							</DetailRow>
						)}
						{slugs.length > 0 && (
							<DetailRow term="App identifiers">
								<span
									data-connection-app-identifiers
									className="block min-w-0 [overflow-wrap:anywhere]"
								>
									{slugs.join(", ")}
								</span>
							</DetailRow>
						)}
						{slugs.length > 0 && (
							<DetailRow term="App service">
								<div
									data-connection-service-health
									className="grid min-w-0 gap-2 [overflow-wrap:anywhere]"
								>
									<span>{connectionServiceSummary(health)}</span>
									<div className="flex flex-wrap gap-2">
										{slugs.map((slug) => (
											<Button
												key={slug}
												multiline
												size="sm"
												variant="outline"
												className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
												loading={
													health?.status === "checking" &&
													health.appSlug === slug
												}
												disabled={health?.status === "checking"}
												onClick={() =>
													props.onCheckService(provider.appId, slug)
												}
											>
												{slugs.length === 1
													? "Check app service"
													: `Check ${slug}`}
											</Button>
										))}
									</div>
									<span className="text-kumo-subtle type-tedix-label">
										{health?.detail ??
											"Checks the app's MCP service. It does not test the account or the provider's API."}
									</span>
								</div>
							</DetailRow>
						)}
					</dl>
				</div>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
