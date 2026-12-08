import { CapabilityNavigation } from "@/components/capability-navigation";
import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connections";
import {
	AppWindow,
	DotsThree,
	MagnifyingGlass,
	Plugs,
	Pulse,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Banner, BannerAction } from "@/components/kumo/banner";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { IconFrame } from "@/components/kumo/icon-frame";
import { AppLogo } from "@/components/app-logo";
import {
	Collection,
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageSection,
	PageTitle,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import {
	DisconnectConnectionDialog,
	type DisconnectConnectionTarget,
} from "@/components/connections-disconnect-dialog";
import { ListQueryBoundary } from "@/components/list-query-boundary";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	CONNECTIONS_MANAGE_DENIED_REASON,
	effectiveConnectionScope,
	PERSONAL_OAUTH_MANAGE_DENIED_REASON,
	startOauthConnect,
	useCanManageConnections,
	useCanManagePersonalOauthConnections,
	useConnectionCompleteListener,
	useDisconnectConnection,
} from "@/lib/connections-actions";
import {
	appGatewayMembershipsQueryOptions,
	connectionProvidersQueryOptions,
	installedAppConnectionsQueryOptions,
	installedAppEligibilityQueryOptions,
	installedAppsQueryOptions,
	userConnectionsQueryOptions,
} from "@/lib/os-query-options";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";
import type { AppsSearch } from "@/lib/apps-search";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export type ChipTone = "neutral" | "active" | "blocked" | "done" | "warn";

export type AppServiceCheck = {
	status: "checking" | "passed" | "failed" | "error";
	checkedAt?: string;
	toolCount: number | null;
	detail: string;
};

export function completedServiceCheck(result: {
	allPassed: boolean;
	passCount: number;
	failCount: number;
	toolCount: number | null;
}): AppServiceCheck {
	return {
		status: result.allPassed ? "passed" : "failed",
		checkedAt: new Date().toISOString(),
		toolCount: result.toolCount,
		detail: result.allPassed
			? `${result.passCount} protocol checks passed.`
			: `${result.failCount} of ${result.passCount + result.failCount} protocol checks failed.`,
	};
}

/** Apps have no enabled boolean — visibility "disabled" is the off state. */
export function visibilityTone(
	visibility: AppListItem["visibility"],
): ChipTone {
	switch (visibility) {
		case "public":
			return "done";
		case "private":
			return "active";
		case "disabled":
			return "blocked";
		default:
			return "neutral";
	}
}

export function visibilityLabel(visibility: AppListItem["visibility"]): string {
	return visibility ?? "unknown";
}

export const BADGE_LABELS: Record<EligibilityBadge, string> = {
	ready: "requirements met",
	setup_needed: "setup needed",
	plan_upgrade: "plan upgrade",
};

export function badgeTone(badge: EligibilityBadge): ChipTone {
	return badge === "ready" ? "done" : "warn";
}

/**
 * No contract field carries the MCP URL on list rows; the platform convention
 * is `{slug}.mcp.tedix.dev`, with customMcpDomain overriding when set.
 */
export function appMcpHost(app: AppListItem): string {
	return app.customMcpDomain ?? `${app.slug}.mcp.tedix.dev`;
}

export function filterInstalledApps(
	apps: readonly AppListItem[],
	query: string,
): AppListItem[] {
	const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return [...apps];
	return apps.filter((app) => {
		const text = [
			app.name,
			app.slug,
			app.domain,
			app.description,
			appMcpHost(app),
		]
			.filter(Boolean)
			.join(" ")
			.toLocaleLowerCase();
		return terms.every((term) => text.includes(term));
	});
}

/**
 * Tool counts from the batch eligibility read (one call for every installed
 * app) — availableTools plus gated unavailableTools is the honest total. An
 * empty inventory is unknown, never a verified zero.
 */
export function toolCountLabel(result: EligibilityResult): string {
	const available = result.availableTools.length;
	const gated = result.unavailableTools.length;
	const total = available + gated;
	if (total === 0) return "tool count unavailable";
	const listed = `${total} ${total === 1 ? "tool" : "tools"} listed`;
	return gated > 0 ? `${listed} · ${gated} gated` : listed;
}

export function connectionTone(status: UserConnection["status"]): ChipTone {
	switch (status) {
		case "connected":
			return "done";
		case "expired":
		case "reconnect_needed":
			return "warn";
		case "revoked":
			return "blocked";
	}
}

export function grantedScopesLabel(connection: UserConnection): string {
	const count = connection.scopes.length;
	return `${count} granted ${count === 1 ? "scope" : "scopes"}`;
}

export function connectionFailureMessage(localEvaluation: boolean): string {
	return localEvaluation
		? "Production OAuth connections and grants are intentionally absent from this isolated local environment."
		: "Connection grants are unavailable right now. Apps still follow their grants; this view simply cannot display them.";
}

export type AppStatus = { label: string; tone: ChipTone };

function needsAccountSetup(row: ConnectionInventoryRow): boolean {
	return (
		["missing", "expired"].includes(row.accountState) ||
		row.connection?.status === "expired" ||
		row.connection?.status === "reconnect_needed" ||
		row.connection?.status === "revoked"
	);
}

export function appConnectionStatus(
	rows: readonly ConnectionInventoryRow[],
	complete: boolean,
	loading = false,
): AppStatus {
	if (rows.some(needsAccountSetup))
		return { label: "Needs setup", tone: "warn" };
	if (
		rows.some(
			(row) =>
				row.accountState === "present" &&
				row.connection?.status === "connected",
		)
	)
		return { label: "Connected", tone: "done" };
	return {
		label: rows.length
			? "Account not confirmed"
			: complete
				? "No account linked"
				: loading
					? "Checking accounts…"
					: "Status unavailable",
		tone: "neutral",
	};
}

export function appGatewayStatus(
	state?: "gateway" | "enabled" | "disabled" | "unavailable",
): AppStatus {
	switch (state) {
		case "gateway":
			return { label: "Unified gateway", tone: "active" };
		case "enabled":
			return { label: "Included", tone: "done" };
		case "disabled":
			return { label: "Not included", tone: "neutral" };
		case "unavailable":
			return { label: "No gateway", tone: "neutral" };
		default:
			return { label: "Unavailable", tone: "neutral" };
	}
}

export function appServiceStatus(check?: AppServiceCheck): AppStatus {
	switch (check?.status) {
		case "checking":
			return { label: "Checking", tone: "active" };
		case "passed":
			return { label: "Passed", tone: "done" };
		case "failed":
			return { label: "Issue found", tone: "warn" };
		case "error":
			return { label: "Check unavailable", tone: "neutral" };
		default:
			return { label: "Not checked", tone: "neutral" };
	}
}

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Governance-chip tones as tinted Kumo Badge variants — intent stays in the
 * tint, not solid brand color, per the design brief's accent discipline.
 */
const CHIP_VARIANTS: Record<ChipTone, BadgeVariant> = {
	neutral: "outline",
	active: "info",
	blocked: "error",
	done: "success",
	warn: "warning",
};

function AppChip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
	// Sentence-case is applied by callers (string labels run through
	// sentenceCase) — no CSS `capitalize`, which title-cases every word.
	return (
		<Badge variant={CHIP_VARIANTS[tone]} data-tone={tone}>
			{children}
		</Badge>
	);
}

function InstalledAppLogo({
	app,
	providerLogoUrl,
}: {
	app: AppListItem;
	providerLogoUrl: string | null;
}) {
	return (
		<AppLogo
			id={app.slug}
			name={app.name}
			logoUrl={app.logoUrl}
			inheritedLogoUrl={app.inheritedLogoUrl}
			providerLogoUrl={providerLogoUrl}
			domain={app.domain}
			decorative
		/>
	);
}

export function AppRowMain({
	app,
	eligibility,
}: {
	app: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
}) {
	return (
		<span className="grid min-w-0 gap-1">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="strong" weight="medium" truncate>
					{app.name}
				</Text>
				{app.visibility === "disabled" ? (
					<span className="shrink-0 max-sm:sr-only">
						<AppChip tone="blocked">Turned off</AppChip>
					</span>
				) : null}
				{eligibility && eligibility.badge !== "ready" ? (
					<span className="shrink-0 max-sm:hidden">
						<AppChip tone={badgeTone(eligibility.badge)}>
							{sentenceCase(BADGE_LABELS[eligibility.badge])}
						</AppChip>
					</span>
				) : null}
			</span>
			{app.description ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					truncate
					className="max-sm:hidden"
				>
					{app.description}
				</Text>
			) : null}
		</span>
	);
}

function AppServiceDetail({ check }: { check?: AppServiceCheck }) {
	if (!check) return null;
	return (
		<Text as="p" role="caption" tone="secondary" className="m-0">
			{check.detail} Provider API health and credential usability were not
			tested.
			{check.toolCount != null
				? ` ${check.toolCount} live ${check.toolCount === 1 ? "tool" : "tools"}.`
				: ""}
		</Text>
	);
}

function AppTechnicalDetails({
	app,
	eligibility,
	gateway,
	service,
	check,
	onCheck,
}: {
	app: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
	gateway: AppStatus;
	service: AppStatus;
	check?: AppServiceCheck;
	onCheck: () => void;
}) {
	const checking = check?.status === "checking";
	const facts = [
		["Address", appMcpHost(app)],
		["Identifier", app.slug],
		["Visibility", sentenceCase(visibilityLabel(app.visibility))],
		...(eligibility
			? [
					["Requirements", sentenceCase(BADGE_LABELS[eligibility.badge])],
					["Tools", toolCountLabel(eligibility.result)],
				]
			: []),
		["Gateway", gateway.label],
		["MCP service", service.label],
	];
	return (
		<div className="grid justify-items-start gap-3">
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 type-tedix-control">
				{facts.map(([term, value]) => (
					<Fragment key={term}>
						<dt className="text-kumo-subtle">{term}</dt>
						<dd className="m-0 wrap-anywhere">{value}</dd>
					</Fragment>
				))}
			</dl>
			<AppServiceDetail check={check} />
			<Button
				size="sm"
				variant="outline"
				aria-label={`${checking ? "Checking" : "Check"} MCP service for ${app.name}`}
				disabled={checking}
				onClick={onCheck}
			>
				<Pulse size={15} aria-hidden />
				{checking ? "Checking…" : "Check MCP"}
			</Button>
		</div>
	);
}

function appConnectHref(providerName: string) {
	return `/account/connections?q=${encodeURIComponent(providerName)}&status=all`;
}

function AppRowActions({
	app,
	connectQuery,
	onDetails,
}: {
	app: AppListItem;
	connectQuery: string | null;
	onDetails: (check: boolean, trigger: HTMLElement | null) => void;
}) {
	const trigger = useRef<HTMLButtonElement>(null);

	return (
		<div className="relative z-10 inline-flex items-center gap-1">
			{connectQuery != null && (
				<Button
					size="sm"
					role="link"
					aria-label={`Connect an account for ${app.name}`}
					render={
						<KumoLink variant="plain" href={appConnectHref(connectQuery)} />
					}
				>
					Connect
				</Button>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={trigger}
					render={
						<Button
							aria-label={`Actions for ${app.name}`}
							size="icon-sm"
							variant="ghost"
						/>
					}
				>
					<DotsThree size={20} weight="bold" aria-hidden />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuLinkItem href={`/apps/${app.id}`}>
						Open
					</DropdownMenuLinkItem>
					<DropdownMenuItem onClick={() => onDetails(true, trigger.current)}>
						Check MCP
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={async () => {
							try {
								await navigator.clipboard.writeText(appMcpHost(app));
								toast.success("MCP address copied");
							} catch {
								toast.error("Could not copy the MCP address");
							}
						}}
					>
						Copy address
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => onDetails(false, trigger.current)}>
						Technical details
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

export function AppsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<AppWindow size={20} />
				</EmptyMedia>
				<EmptyTitle>No apps yet</EmptyTitle>
				<EmptyDescription>
					Add an app from the App Store, or ask a tedi or the Tedix CLI to set
					one up. It will appear here.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

export function ConnectionRow({
	connection,
	action,
}: {
	connection: UserConnection;
	/** Optional trailing affordances (reconnect/disconnect) on manage surfaces. */
	action?: ReactNode;
}) {
	return (
		<li className="flex min-h-14 items-center gap-3 rounded-lg px-4 py-3">
			<IconFrame>
				<Plugs size={18} />
			</IconFrame>
			<span className="grid min-w-0 flex-1 gap-1">
				<span className="flex flex-wrap items-center gap-2">
					<AppChip tone={connectionTone(connection.status)}>
						{sentenceCase(connection.status)}
					</AppChip>
					<Text as="span" role="label" tone="secondary">
						{connection.tokenScope === "tenant"
							? "org-shared credential"
							: "personal credential"}
					</Text>
				</span>
				<Text as="strong" weight="medium" truncate>
					{connection.providerName}
				</Text>
				<Text as="span" role="label" tone="secondary">
					{grantedScopesLabel(connection)}
					{connection.connectedByEmail
						? ` · connected by ${connection.connectedByEmail}`
						: ""}
				</Text>
			</span>
			{action ? (
				<span className="flex shrink-0 items-center gap-2">{action}</span>
			) : null}
		</li>
	);
}

export function ConnectionsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Plugs size={20} />
				</EmptyMedia>
				<EmptyTitle>No connections granted yet</EmptyTitle>
				<EmptyDescription>
					Apps that need an OAuth provider will show as setup needed until one
					is connected.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const APP_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "setup", label: "Needs setup" },
	{ value: "connected", label: "Connected" },
] as const;
type AppFilter = (typeof APP_FILTERS)[number]["value"];

const APPS_VISIBLE_PAGE_SIZE = 15;
const CONNECTIONS_LIMIT = 20;

export function ConnectionsPanel({
	catalogAction = false,
	contextNote,
	manage = false,
}: {
	/**
	 * Offer the canonical provider catalog from a contextual surface such as a
	 * Workspace. The catalog owns consent and credential scope; this panel never
	 * fabricates a resource binding or copies a token into the current document.
	 */
	catalogAction?: boolean;
	contextNote?: string;
	/**
	 * Render the connect/disconnect affordances (Apps page). The Canvas rail
	 * mount stays read-only. The flows come from `@/lib/connections-actions`,
	 * shared with /connections so the two surfaces cannot drift.
	 */
	manage?: boolean;
}) {
	useOsFormattingPreferences();
	const connections = useQuery({
		...userConnectionsQueryOptions(),
		staleTime: 60_000,
	});
	// Provider metadata (connection type, supported scopes) backs the
	// reconnect affordance; read only on the manage surface.
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		staleTime: 60_000,
		enabled: manage,
	});
	const canManageOrganizationConnections = useCanManageConnections();
	const canManagePersonalOauthConnections =
		useCanManagePersonalOauthConnections();
	useConnectionCompleteListener();
	const [disconnectTarget, setDisconnectTarget] =
		useState<DisconnectConnectionTarget | null>(null);
	const disconnectMutation = useDisconnectConnection({
		onSuccess: () => setDisconnectTarget(null),
	});
	const shownConnections = (connections.data?.data ?? []).slice(
		0,
		CONNECTIONS_LIMIT,
	);

	const rowActions = (connection: UserConnection): ReactNode => {
		if (!manage) return null;
		const provider = providers.data?.data.find(
			(candidate) => candidate.appId === connection.appId,
		);
		const isPersonalOauth =
			connection.tokenScope === "user" && provider?.connectionType === "oauth";
		const canManage = isPersonalOauth
			? canManagePersonalOauthConnections
			: canManageOrganizationConnections;
		const manageDeniedReason = isPersonalOauth
			? PERSONAL_OAUTH_MANAGE_DENIED_REASON
			: CONNECTIONS_MANAGE_DENIED_REASON;
		return (
			<>
				{provider?.connectionType === "oauth" && (
					<Button
						size="sm"
						variant="outline"
						disabled={!canManage}
						title={canManage ? undefined : manageDeniedReason}
						onClick={() =>
							startOauthConnect({
								appId: connection.appId,
								effectiveScope: effectiveConnectionScope(
									provider,
									connection.tokenScope,
								),
								registrationMode: provider.registrationMode,
							})
						}
					>
						Reconnect
					</Button>
				)}
				<Button
					size="sm"
					variant="ghost"
					className="text-kumo-danger hover:text-kumo-danger"
					disabled={
						!canManage ||
						(disconnectMutation.isPending &&
							disconnectTarget?.appId === connection.appId)
					}
					title={canManage ? undefined : manageDeniedReason}
					onClick={() =>
						setDisconnectTarget({
							appId: connection.appId,
							providerName: connection.providerName,
							tokenScope: connection.tokenScope,
						})
					}
				>
					Disconnect
				</Button>
			</>
		);
	};
	const connectionRows = shownConnections.map((connection) => (
		<ConnectionRow
			key={`${connection.appId}:${connection.tokenScope}`}
			connection={connection}
			action={rowActions(connection)}
		/>
	));

	return (
		<div className="grid gap-3" data-connections-panel>
			{manage ? (
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Gateway connections</SectionTitle>
						<SectionDescription>
							Credentials currently available to installed apps.
						</SectionDescription>
					</SectionHeading>
					{connections.data ? (
						<Badge variant="outline">{shownConnections.length}</Badge>
					) : null}
				</SectionHeader>
			) : (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<SectionEyebrow
						title="MCP gateway connections"
						count={connections.data ? shownConnections.length : undefined}
					/>
					{catalogAction ? (
						<Button
							render={<KumoLink href="/account/connections?status=all" />}
							size="sm"
						>
							Connect app
						</Button>
					) : null}
				</div>
			)}
			{contextNote ? (
				<Alert variant="info">
					<AlertDescription>{contextNote}</AlertDescription>
				</Alert>
			) : null}
			<ListQueryBoundary
				query={connections}
				errorTitle="Connections are unavailable"
				rows={2}
				errorDescription={connectionFailureMessage(Boolean(contextNote))}
			/>
			{manage && disconnectMutation.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						The disconnect failed:{" "}
						{(disconnectMutation.error as Error).message ||
							"the credential could not be removed."}
					</AlertDescription>
				</Alert>
			)}
			{connections.data && shownConnections.length === 0 && (
				<ConnectionsEmpty />
			)}
			{connections.data && shownConnections.length > 0 && (
				<>
					{manage ? (
						<Collection aria-label="Gateway connections">
							{connectionRows}
						</Collection>
					) : (
						<ul className="m-0 grid list-none gap-1 p-0">{connectionRows}</ul>
					)}
					{connections.data.data.length > CONNECTIONS_LIMIT && (
						<Text role="body" tone="secondary" className="m-0">
							Showing the first {CONNECTIONS_LIMIT} of{" "}
							{formatCount(connections.data.data.length)} connections.
						</Text>
					)}
				</>
			)}
			{manage && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					<KumoLink href="/account/connections">
						Manage all connections
					</KumoLink>{" "}
					— connect your OAuth providers; organization admins can also manage
					shared credentials and API keys.
				</Text>
			)}
			{manage && (
				<DisconnectConnectionDialog
					target={disconnectTarget}
					isPending={disconnectMutation.isPending}
					error={disconnectMutation.error}
					onCancel={() => setDisconnectTarget(null)}
					onConfirm={(target) =>
						disconnectMutation.mutate({
							appId: target.appId,
							tokenScope: target.tokenScope,
						})
					}
				/>
			)}
		</div>
	);
}

function useLoadRemainingPages({
	hasNextPage,
	isFetching,
	isFetchNextPageError,
	fetchNextPage,
}: {
	hasNextPage: boolean;
	isFetching: boolean;
	isFetchNextPageError: boolean;
	fetchNextPage: () => Promise<unknown>;
}) {
	useEffect(() => {
		if (hasNextPage && !isFetching && !isFetchNextPageError)
			void fetchNextPage();
	}, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
}

export function AppsPage({
	search,
	onSearchChange,
}: {
	search: AppsSearch;
	onSearchChange: (query: string) => void;
}) {
	useOsFormattingPreferences();
	const [visibleLimit, setVisibleLimit] = useState(APPS_VISIBLE_PAGE_SIZE);
	const [filter, setFilter] = useState<AppFilter>("all");
	const [details, setDetails] = useState<{
		appId: string;
		open: boolean;
		trigger: HTMLElement | null;
	} | null>(null);

	const apps = useInfiniteQuery(installedAppsQueryOptions());
	useLoadRemainingPages(apps);

	// One batch read ties every installed app to its required grants
	// (connectors/scopes/plan/entitlements) and per-tool availability.
	// Degrades gracefully: the app list renders without badges on failure.
	const eligibility = useQuery({
		...installedAppEligibilityQueryOptions(),
		staleTime: 60_000,
	});
	const gatewayMemberships = useQuery({
		...appGatewayMembershipsQueryOptions(),
		staleTime: 60_000,
	});
	const installedApps = useMemo(
		() =>
			(apps.data?.pages.flatMap((page) => page.data) ?? []).filter(
				(app) => app.id !== gatewayMemberships.data?.gateway?.id,
			),
		[apps.data, gatewayMemberships.data?.gateway?.id],
	);
	const organizationConnections = useInfiniteQuery(
		installedAppConnectionsQueryOptions("organization"),
	);
	const personalConnections = useInfiniteQuery(
		installedAppConnectionsQueryOptions("personal"),
	);
	useLoadRemainingPages(organizationConnections);
	useLoadRemainingPages(personalConnections);
	const connectionsComplete = [
		organizationConnections,
		personalConnections,
	].every(
		(query) =>
			!query.hasNextPage &&
			query.data?.pages.every((page) => page.referencesComplete),
	);
	const connectionsLoading =
		organizationConnections.isFetching || personalConnections.isFetching;
	const [serviceChecks, setServiceChecks] = useState<
		Record<string, AppServiceCheck>
	>({});
	const checkService = async (app: AppListItem) => {
		setServiceChecks((current) => ({
			...current,
			[app.id]: {
				status: "checking",
				toolCount: current[app.id]?.toolCount ?? null,
				detail: `Checking ${app.slug}'s MCP protocol service…`,
			},
		}));
		try {
			const result = await (
				await import("@/lib/api")
			).osDirectReadApi.mcpHealth.run({
				appSlug: app.slug,
				authStrategy: "auto",
				tasksExtension: "ignore",
			});
			setServiceChecks((current) => ({
				...current,
				[app.id]: completedServiceCheck(result),
			}));
		} catch (error) {
			setServiceChecks((current) => ({
				...current,
				[app.id]: {
					status: "error",
					checkedAt: new Date().toISOString(),
					toolCount: null,
					detail:
						error instanceof Error
							? error.message
							: "The MCP service check could not run.",
				},
			}));
		}
	};

	const eligibilityByAppId = useMemo(() => {
		const map: Record<
			string,
			{ badge: EligibilityBadge; result: EligibilityResult }
		> = {};
		for (const entry of eligibility.data ?? []) {
			map[entry.appId] = { badge: entry.badge, result: entry.result };
		}
		return map;
	}, [eligibility.data]);
	const gatewayMembershipByAppId = useMemo(
		() =>
			new Map(
				(gatewayMemberships.data?.memberships ?? []).map((membership) => [
					membership.appId,
					membership.enabled,
				]),
			),
		[gatewayMemberships.data],
	);
	const connectionRowsByApp = useMemo(() => {
		const map = new Map<string, ConnectionInventoryRow[]>();
		for (const row of [
			...(organizationConnections.data?.pages.flatMap((page) => page.rows) ??
				[]),
			...(personalConnections.data?.pages.flatMap((page) => page.rows) ?? []),
		]) {
			for (const reference of row.references) {
				for (const key of [reference.appId, reference.appSlug]) {
					map.set(key, [...(map.get(key) ?? []), row]);
				}
			}
		}
		return map;
	}, [organizationConnections.data, personalConnections.data]);
	const appRows = installedApps.map((app) => {
		const connectionRows = Array.from(
			new Set([
				...(connectionRowsByApp.get(app.id) ?? []),
				...(connectionRowsByApp.get(app.slug) ?? []),
			]),
		);
		const gatewayState = gatewayMemberships.data
			? gatewayMemberships.data.gateway
				? gatewayMembershipByAppId.get(app.id)
					? "enabled"
					: "disabled"
				: "unavailable"
			: undefined;
		return {
			app,
			connection: appConnectionStatus(
				connectionRows,
				connectionsComplete,
				connectionsLoading,
			),
			gateway: appGatewayStatus(gatewayState),
			connectQuery:
				connectionRows.find(needsAccountSetup)?.provider.name ?? null,
			service: appServiceStatus(serviceChecks[app.id]),
			check: serviceChecks[app.id],
			providerLogoUrl:
				connectionRows.find((row) => row.provider.logoUrl)?.provider.logoUrl ??
				null,
		};
	});
	const setupRows = appRows.filter((row) => row.connectQuery != null);
	const setupApp = setupRows[0];
	const searchIds = new Set(
		filterInstalledApps(installedApps, search.q).map((app) => app.id),
	);
	const matchingRows = appRows
		.filter((row) => searchIds.has(row.app.id))
		.sort(
			(a, b) => Number(b.connectQuery != null) - Number(a.connectQuery != null),
		);
	const rowsByFilter = {
		all: matchingRows,
		setup: matchingRows.filter((row) => row.connectQuery != null),
		connected: matchingRows.filter((row) => row.connection.tone === "done"),
	};
	const filteredRows = rowsByFilter[filter];
	const displayedRows = filteredRows.slice(0, visibleLimit);
	const detailRow = appRows.find((row) => row.app.id === details?.appId);
	const gateway = gatewayMemberships.data?.gateway;
	const includedCount = (gatewayMemberships.data?.memberships ?? []).filter(
		(membership) => membership.enabled,
	).length;
	const changeFilter = (value: AppFilter) => {
		setVisibleLimit(APPS_VISIBLE_PAGE_SIZE);
		setFilter(value);
	};
	const changeSearch = (query: string) => {
		setVisibleLimit(APPS_VISIBLE_PAGE_SIZE);
		onSearchChange(query);
	};

	return (
		<Page width="xl" className="max-sm:gap-5">
			<div className="grid min-w-0 gap-4">
				<CapabilityNavigation active="installed" />
				<PageHeader>
					<PageHeading>
						<PageTitle>Installed apps</PageTitle>
						<PageDescription>
							Manage installed apps and their linked accounts.
						</PageDescription>
					</PageHeading>
					<PageActions className="max-sm:ms-0">
						<Button
							role="link"
							render={<KumoLink variant="plain" href="/explore/apps" />}
						>
							Browse apps
						</Button>
					</PageActions>
				</PageHeader>
			</div>

			{setupApp && setupApp.connectQuery != null && (
				<Banner
					variant="alert"
					icon={<Plugs aria-hidden />}
					title={`${setupApp.app.name} needs setup`}
					description={
						setupRows.length > 1
							? `${formatCount(setupRows.length)} apps need an account connection.`
							: "Connect an account to finish setup."
					}
					action={
						<BannerAction
							variant="secondary"
							href={appConnectHref(setupApp.connectQuery)}
						>
							Connect
						</BannerAction>
					}
				/>
			)}

			<div
				className={
					gateway
						? "grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_16rem]"
						: "min-w-0"
				}
			>
				<PageSection>
					{apps.data && installedApps.length > 0 && (
						<PageToolbar appearance="inline">
							<Tabs
								value={filter}
								onValueChange={(value) => changeFilter(value as AppFilter)}
							>
								<TabsList aria-label="Filter installed apps" variant="filter">
									{APP_FILTERS.map(({ value, label }) => (
										<TabsTrigger key={value} value={value} className="group">
											<span className="flex items-center gap-1.5">
												{label}
												<span className="tabular-nums text-kumo-inactive group-aria-selected:text-kumo-subtle">
													{formatCount(rowsByFilter[value].length)}
												</span>
											</span>
										</TabsTrigger>
									))}
								</TabsList>
							</Tabs>
							<SearchInput
								containerClassName="w-full lg:w-64 lg:shrink-0"
								aria-label="Search installed apps"
								placeholder="Search apps"
								value={search.q}
								onChange={(event) => changeSearch(event.target.value)}
								trailing={
									apps.hasNextPage ? undefined : (
										<span
											aria-label={`${filteredRows.length} results`}
											className="whitespace-nowrap tabular-nums text-kumo-subtle type-tedix-label"
										>
											{formatCount(filteredRows.length)}{" "}
											{filteredRows.length === 1 ? "result" : "results"}
										</span>
									)
								}
							/>
						</PageToolbar>
					)}

					<ListQueryBoundary
						query={
							apps.isFetchNextPageError
								? { ...apps, refetch: apps.fetchNextPage }
								: apps
						}
						errorTitle={
							apps.isFetchNextPageError
								? "Some apps could not be loaded"
								: "Apps are unavailable"
						}
					/>
					{apps.hasNextPage && !apps.isFetchNextPageError && (
						<Text as="p" role="label" tone="secondary" className="m-0">
							Loading more apps…
						</Text>
					)}
					{apps.data && !apps.hasNextPage && installedApps.length === 0 && (
						<AppsEmpty />
					)}
					{apps.data &&
					!apps.hasNextPage &&
					installedApps.length > 0 &&
					filteredRows.length === 0 ? (
						<Empty appearance="quiet">
							<EmptyHeader>
								<EmptyMedia variant="icon">
									<MagnifyingGlass size={20} />
								</EmptyMedia>
								<EmptyTitle>
									{filter === "all"
										? "No installed apps match this search"
										: "No apps match this filter"}
								</EmptyTitle>
							</EmptyHeader>
							<EmptyContent>
								{search.q && (
									<Button variant="secondary" onClick={() => changeSearch("")}>
										Clear search
									</Button>
								)}
								{filter !== "all" && (
									<Button
										variant="secondary"
										onClick={() => changeFilter("all")}
									>
										Show all apps
									</Button>
								)}
							</EmptyContent>
						</Empty>
					) : null}
					{apps.data && filteredRows.length > 0 && (
						<>
							<Surface tier="panel" className="overflow-hidden">
								<Table scrollLabel="Installed apps" className="table-fixed">
									<TableHeader className="max-sm:sr-only">
										<TableRow>
											<TableHead>App</TableHead>
											<TableHead className="hidden w-36 sm:table-cell">
												Account
											</TableHead>
											<TableHead className="hidden w-36 sm:table-cell">
												Tools
											</TableHead>
											<TableHead className="w-34">
												<span className="sr-only">Actions</span>
											</TableHead>
										</TableRow>
									</TableHeader>
									<TableBody>
										{displayedRows.map(
											({ app, connection, connectQuery, providerLogoUrl }) => {
												const eligibility = eligibilityByAppId[app.id];
												return (
													<TableRow
														key={app.id}
														data-app-row=""
														className="relative isolate has-[a:focus-visible]:bg-kumo-tint"
													>
														<TableCell className="min-w-0 max-sm:px-2">
															<KumoLink
																href={`/apps/${app.id}`}
																variant="record"
																aria-label={`${app.name}, ${connection.label}`}
																className="static flex min-w-0 items-center gap-2 after:absolute after:inset-0 after:content-[''] focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-kumo-focus sm:gap-3"
															>
																<span className="relative shrink-0">
																	<InstalledAppLogo
																		app={app}
																		providerLogoUrl={providerLogoUrl}
																	/>
																	<span
																		aria-hidden
																		data-tone={connection.tone}
																		className="absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full bg-kumo-line ring-2 ring-kumo-base data-[tone=done]:bg-kumo-success data-[tone=warn]:bg-kumo-warning sm:hidden"
																	/>
																</span>
																<AppRowMain
																	app={app}
																	eligibility={eligibility}
																/>
															</KumoLink>
														</TableCell>
														<TableCell className="hidden sm:table-cell">
															<AppChip tone={connection.tone}>
																{connection.label}
															</AppChip>
														</TableCell>
														<TableCell className="hidden whitespace-normal sm:table-cell">
															<Text as="span" role="label" tone="secondary">
																{eligibility
																	? toolCountLabel(eligibility.result)
																	: "Unavailable"}
															</Text>
														</TableCell>
														<TableCell className="text-right max-sm:w-[7.75rem] max-sm:px-2">
															<AppRowActions
																app={app}
																connectQuery={connectQuery}
																onDetails={(check, trigger) => {
																	setDetails({
																		appId: app.id,
																		open: true,
																		trigger,
																	});
																	if (
																		check &&
																		serviceChecks[app.id]?.status !== "checking"
																	) {
																		void checkService(app);
																	}
																}}
															/>
														</TableCell>
													</TableRow>
												);
											},
										)}
									</TableBody>
								</Table>
							</Surface>
							{filteredRows.length > APPS_VISIBLE_PAGE_SIZE ? (
								<div
									aria-live="polite"
									className="flex flex-col items-center justify-between gap-2 sm:flex-row"
								>
									<Text as="p" role="label" tone="secondary">
										Showing {displayedRows.length} of {filteredRows.length}{" "}
										installed apps
									</Text>
									{displayedRows.length < filteredRows.length ? (
										<Button
											className="w-full sm:w-auto"
											onClick={() =>
												setVisibleLimit((limit) =>
													Math.min(
														limit + APPS_VISIBLE_PAGE_SIZE,
														filteredRows.length,
													),
												)
											}
											variant="outline"
										>
											Show more
										</Button>
									) : null}
								</div>
							) : null}
						</>
					)}
					{eligibility.isError && installedApps.length > 0 && (
						<Text role="body" tone="secondary" className="m-0">
							App permissions could not be checked. The apps are shown without
							permission badges.
						</Text>
					)}
				</PageSection>
				{gateway && (
					<LayerCard render={<aside aria-label="MCP gateway" />}>
						<LayerCardPrimary className="grid gap-1">
							<Text as="p" role="label" tone="secondary" className="m-0">
								MCP gateway
							</Text>
							<SectionTitle className="wrap-anywhere">
								{gateway.name}
							</SectionTitle>
							<Text as="p" role="body" tone="secondary" className="m-0">
								{formatCount(includedCount)}{" "}
								{includedCount === 1 ? "app" : "apps"} included
							</Text>
						</LayerCardPrimary>
						<LayerCardSecondary>
							<KumoLink href={`/apps/${gateway.id}`}>Gateway details</KumoLink>
						</LayerCardSecondary>
					</LayerCard>
				)}
			</div>
			<Dialog
				open={Boolean(details?.open && detailRow)}
				onOpenChange={(open) => {
					setDetails((current) => current && { ...current, open });
				}}
			>
				<DialogContent
					finalFocus={() =>
						details?.trigger?.isConnected ? details.trigger : true
					}
				>
					<DialogHeader>
						<DialogTitle>
							Technical details{detailRow ? ` · ${detailRow.app.name}` : ""}
						</DialogTitle>
					</DialogHeader>
					{detailRow && (
						<AppTechnicalDetails
							app={detailRow.app}
							eligibility={eligibilityByAppId[detailRow.app.id]}
							gateway={detailRow.gateway}
							service={detailRow.service}
							check={detailRow.check}
							onCheck={() => void checkService(detailRow.app)}
						/>
					)}
				</DialogContent>
			</Dialog>
		</Page>
	);
}
