import "./tedis.css";
import { TediPermissionToggles } from "@/components/tedi-permission-toggles";
import { TediSetupChip } from "@/components/tedi-setup";
import { tediRoleLabel } from "@/lib/tedi-description";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	ArrowRight,
	CaretDown,
	CaretRight,
	MagnifyingGlass,
	UsersThree,
} from "@phosphor-icons/react";
import type { TediOperationsSummary } from "@tedix/api-contract/contracts/tedis";
import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { useQuery } from "@tanstack/react-query";
import { getOsSurface } from "@/lib/os-navigation";
import type { ComponentType, ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Pagination } from "@/components/kumo/pagination";
import { OsRouterLink } from "@/components/kumo/link-provider";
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
} from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListQueryBoundary } from "@/components/list-query-boundary";
import { ListSkeleton } from "@/components/list-skeleton";
import { TeamMembersPanel } from "@/components/team-members";
import { TeamRolesPanel } from "@/components/team-roles";
import {
	useOsFormattingPreferences,
	formatCount,
	humanize,
	sentenceCase,
} from "@/lib/format";
import { TEAM_TABS, type TeamTab } from "@/lib/team-tabs";
import {
	TEDI_ROSTER_LIMIT,
	earnedDelegationProfileQueryOptions,
	runtimeEntitlementsQueryOptions,
	tediOperationsSummariesQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

type ChipTone = "neutral" | "active" | "blocked" | "done" | "warn";

export function tediStatusTone(status: TediType["status"]): ChipTone {
	switch (status) {
		case "active":
			return "done";
		case "provisioning":
			return "active";
		case "paused":
			return "warn";
		case "error":
			return "blocked";
		default:
			return "neutral";
	}
}

/** The contract allows a null status; label it honestly instead of hiding it. */
export function tediStatusLabel(status: TediType["status"]): string {
	return status ?? "unknown";
}

type TediRosterStatusFilter =
	| "all"
	| NonNullable<TediType["status"]>
	| "unknown";

type EntrustmentEffectiveStatus =
	| "active"
	| "restricted"
	| "expired"
	| "revoked";

const ENTRUSTMENT_STATUS_ORDER: readonly EntrustmentEffectiveStatus[] = [
	"active",
	"restricted",
	"expired",
	"revoked",
];

/** "2 active · 1 restricted entrustments" — null when there are none. */
export function entrustmentSummary(
	entrustments: readonly { effectiveStatus: EntrustmentEffectiveStatus }[],
): string | null {
	if (entrustments.length === 0) return null;
	const parts: string[] = [];
	for (const status of ENTRUSTMENT_STATUS_ORDER) {
		const count = entrustments.filter(
			(entrustment) => entrustment.effectiveStatus === status,
		).length;
		if (count > 0) parts.push(`${formatCount(count)} ${status}`);
	}
	const noun = entrustments.length === 1 ? "entrustment" : "entrustments";
	return `${parts.join(" · ")} ${noun}`;
}

/**
 * Structural subset of `TediOperationsSummary` the detail panel reads — the
 * full contract row assigns to it, and tests can build small fixtures.
 */
type TediPermissions = {
	activeRole: { roleName: string; careerStage: string } | null;
	entrustments: readonly (Pick<
		DelegationProfile["entrustments"][number],
		"effectiveStatus" | "level"
	> & { activity: { name: string } })[];
	/** Permissions in force only because an owner turned them on. */
	ownerGrants?: readonly {
		activity: { name: string };
		level: DelegationProfile["entrustments"][number]["level"];
	}[];
};

export interface TediOperationsDetail {
	delegationProfile: TediPermissions;
	objectives: readonly { id: string; status: string }[];
	completedObjectives: number;
	muscleCount: number;
	pulse: {
		decisionsLast24h: number;
		factsLearnedLast24h: number;
		lastRationale: { action: string; createdAt: string } | null;
	};
	approvalFatigueSignal: {
		type: string;
		evidence: readonly string[];
	} | null;
}

const PERMISSION_LABELS: Record<
	TediPermissions["entrustments"][number]["level"],
	string
> = {
	observe: "observe only",
	recommend: "make recommendations",
	execute_preapproved: "act with prior approval",
	execute_reviewed: "act with review",
	autonomous: "act independently",
	delegate: "may delegate",
};

export function TediIdentitySummary({
	tedi,
	profile,
	lookupPermissions = false,
	permissionsPending = false,
}: {
	tedi: TediType;
	profile?: TediPermissions;
	lookupPermissions?: boolean;
	permissionsPending?: boolean;
}) {
	return (
		<span className="grid min-w-0 gap-1">
			<Text as="span" role="label" tone="secondary" className="break-words">
				Role: {tediRoleLabel(tedi)}
			</Text>
			<Text as="span" role="label" tone="secondary" className="break-words">
				Primary model:{" "}
				{tedi.primaryModel?.label ??
					(tedi.primaryModel === null ? "Runtime default" : "Unavailable")}
			</Text>
			{!profile && !permissionsPending && lookupPermissions ? (
				<TediPermissionsLookup tediId={tedi.id} />
			) : (
				<TediPermissionSummary profile={profile} pending={permissionsPending} />
			)}
		</span>
	);
}

function TediPermissionsLookup({ tediId }: { tediId: string }) {
	const query = useQuery(earnedDelegationProfileQueryOptions(tediId));
	return (
		<TediPermissionSummary profile={query.data} pending={query.isPending} />
	);
}

function TediPermissionSummary({
	profile,
	pending,
}: {
	profile?: TediPermissions;
	pending?: boolean;
}) {
	if (!profile && pending) return null;
	const grants = [
		...new Set([
			...(profile?.entrustments ?? [])
				.filter((grant) => grant.effectiveStatus === "active")
				.map(
					(grant) =>
						`${grant.activity.name} (${PERMISSION_LABELS[grant.level]})`,
				),
			...(profile?.ownerGrants ?? []).map(
				(grant) =>
					`${grant.activity.name} (${PERMISSION_LABELS[grant.level]}, granted by owner)`,
			),
		]),
	];
	const track = profile?.activeRole;
	return (
		<>
			<Text as="span" role="label" tone="secondary" className="break-words">
				What it may do:{" "}
				{grants.length > 0
					? `${grants.slice(0, 3).join("; ")}${grants.length > 3 ? `; ${grants.length - 3} more in Authority` : ""}.`
					: profile
						? "No active permissions."
						: "Permissions unavailable."}
			</Text>
			{track && (
				<Text as="span" role="label" tone="secondary" className="break-words">
					Earned-authority stage: {sentenceCase(track.careerStage)} (
					{track.roleName})
				</Text>
			)}
		</>
	);
}

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

export function TediAvatar({
	tedi,
}: {
	tedi: Pick<TediType, "id" | "avatar" | "displayName" | "name" | "slug">;
}) {
	return (
		<EntityAvatar
			id={tedi.id}
			name={tedi.displayName || tedi.name || tedi.slug}
			image={tedi.avatar}
			kind="tedi"
			className="size-9"
		/>
	);
}

export function TediDetailPanel({ detail }: { detail: TediOperationsDetail }) {
	useOsFormattingPreferences();
	const entrustments = entrustmentSummary(
		detail.delegationProfile.entrustments,
	);
	const pulse = detail.pulse;
	const ownerGranted = detail.delegationProfile.ownerGrants?.length ?? 0;
	return (
		<Surface className="grid gap-3 px-4 py-3 sm:ml-12">
			<div className="grid gap-1">
				<Text as="span" tone="secondary" role="caption" weight="semibold">
					Earned authority
				</Text>
				<Text as="span" role="label" tone="secondary">
					{entrustments ?? "No earned permissions."}
					{ownerGranted > 0
						? ` ${formatCount(ownerGranted)} granted by owner.`
						: ""}
				</Text>
			</div>

			<div className="grid gap-1">
				<Text as="span" tone="secondary" role="caption" weight="semibold">
					Workload
				</Text>
				<Text as="span" role="label" className="text-kumo-default">
					{formatCount(detail.objectives.length)} current{" "}
					{detail.objectives.length === 1 ? "objective" : "objectives"} ·{" "}
					{formatCount(detail.completedObjectives)} completed
				</Text>
			</div>

			<div className="grid gap-1">
				<Text as="span" tone="secondary" role="caption" weight="semibold">
					Pulse
				</Text>
				<Text as="span" role="label" tone="secondary">
					{formatCount(pulse.decisionsLast24h)}{" "}
					{pulse.decisionsLast24h === 1 ? "decision" : "decisions"} ·{" "}
					{formatCount(pulse.factsLearnedLast24h)}{" "}
					{pulse.factsLearnedLast24h === 1 ? "fact" : "facts"} learned in the
					last 24h · {formatCount(detail.muscleCount)}{" "}
					{detail.muscleCount === 1 ? "muscle memory" : "muscle memories"}
				</Text>
				{pulse.lastRationale ? (
					<Text as="span" role="label" tone="secondary" className="break-words">
						Last decision:{" "}
						<span className="text-kumo-default">
							{pulse.lastRationale.action}
						</span>{" "}
						<time
							dateTime={pulse.lastRationale.createdAt}
							title={absoluteTime(pulse.lastRationale.createdAt)}
						>
							{relativeTime(pulse.lastRationale.createdAt)}
						</time>
					</Text>
				) : null}
				{detail.approvalFatigueSignal ? (
					<Text as="span" role="label" tone="warning">
						Approval fatigue signal:{" "}
						{humanize(detail.approvalFatigueSignal.type)}
					</Text>
				) : null}
			</div>
		</Surface>
	);
}

/**
 * The operations read silently drops archived/paused/errored/provisioning
 * tedis — absence is exclusion, not failure, unless the whole read failed.
 */
export function TediDetailUnavailable({
	readFailed = false,
}: {
	readFailed?: boolean;
}) {
	return (
		<Surface className="m-0 border-dashed px-4 py-3 sm:ml-12" render={<p />}>
			<Text as="span" role="label" tone="secondary">
				{readFailed
					? "Operations detail is unavailable right now — the delegation and workload read failed."
					: "No operations summary for this tedi — paused, provisioning, errored, or archived tedis are excluded from the operations read."}
			</Text>
		</Surface>
	);
}

/** Injectable-link seam for tests that render without a RouterProvider. */
export type TediDetailLinkProps = {
	to: "/team/$tediId";
	params: { tediId: string };
	className?: string;
	"aria-label"?: string;
	children?: ReactNode;
};
const DefaultTediDetailLink: ComponentType<TediDetailLinkProps> = OsRouterLink;

/**
 * The link into a tedi's full evidence page. A sibling of the roster row's
 * expand button, never nested inside it — an anchor inside a button is invalid
 * HTML and swallows one of the two activations.
 */
export function TediDetailLink({
	tediId,
	LinkComponent = DefaultTediDetailLink,
	tediName,
}: {
	tediId: string;
	LinkComponent?: ComponentType<TediDetailLinkProps>;
	tediName?: string;
}) {
	return (
		<Button
			size="sm"
			variant="outline"
			aria-label={tediName ? `Open ${tediName} details` : undefined}
			render={<LinkComponent to="/team/$tediId" params={{ tediId }} />}
		>
			Open details
			<ArrowRight size={12} />
		</Button>
	);
}

export function TediRow({
	tedi,
	summary,
	summaryPending = false,
	summaryFailed = false,
	expanded = false,
	onToggle,
	LinkComponent,
	setupChip,
	lookupPermissions,
	permissionControls,
}: {
	tedi: TediType;
	summary?: TediOperationsDetail;
	summaryPending?: boolean;
	summaryFailed?: boolean;
	expanded?: boolean;
	onToggle?: () => void;
	LinkComponent?: ComponentType<TediDetailLinkProps>;
	setupChip?: ReactNode;
	lookupPermissions?: boolean;
	/** The permission toggles, shown first when the row is expanded. */
	permissionControls?: ReactNode;
}) {
	useOsFormattingPreferences();
	const seenAt = tedi.lastActivityAt ?? tedi.lastSeenAt;
	const runtime =
		tedi.runtimeStatus && tedi.runtimeStatus !== "unknown"
			? sentenceCase(tedi.runtimeStatus)
			: null;
	return (
		<li className="grid gap-1">
			<div className="flex min-w-0 flex-col sm:flex-row sm:items-center">
				<Button
					aria-expanded={expanded}
					aria-label={`${expanded ? "Collapse" : "Expand"} ${tedi.displayName ?? tedi.name} details`}
					onClick={onToggle}
					className="tedi-row-toggle min-h-16 w-full min-w-0 items-start gap-3 rounded-md px-3 py-3 text-left sm:flex-1"
					multiline
					variant="ghost"
				>
					<TediAvatar tedi={tedi} />
					<span className="flex min-w-0 flex-1 flex-col gap-1">
						<span className="flex flex-wrap items-center gap-2">
							<Text
								as="strong"
								role="body"
								tone="strong"
								weight="medium"
								className="min-w-0 break-words"
							>
								{tedi.displayName ?? tedi.name}
							</Text>
						</span>
						<TediIdentitySummary
							tedi={tedi}
							profile={summary?.delegationProfile}
							lookupPermissions={lookupPermissions}
							permissionsPending={summaryPending}
						/>
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="tedi-row-meta"
						>
							<span data-tone={tediStatusTone(tedi.status)}>
								{sentenceCase(tediStatusLabel(tedi.status))}
							</span>
							{tedi.scope === "personal" ? " · Personal" : ""}
							{" · "}
							{runtime ?? "No runtime signal"}
							{seenAt ? (
								<>
									{" · "}
									<time dateTime={seenAt} title={absoluteTime(seenAt)}>
										{relativeTime(seenAt)}
									</time>
								</>
							) : (
								" · no recorded activity"
							)}
						</Text>
					</span>
					<span className="self-center text-kumo-subtle" aria-hidden>
						{expanded ? <CaretDown size={14} /> : <CaretRight size={14} />}
					</span>
				</Button>
				<div className="tedi-row-actions flex items-center gap-2 pr-3 pb-2 pl-13 sm:self-center sm:pb-0 sm:pl-0">
					{setupChip}
					<TediDetailLink
						tediId={tedi.id}
						tediName={tedi.displayName ?? tedi.name}
						LinkComponent={LinkComponent}
					/>
				</div>
			</div>
			{expanded && permissionControls}
			{expanded &&
				(summary ? (
					<TediDetailPanel detail={summary} />
				) : summaryPending ? (
					<ListSkeleton rows={1} rowClassName="h-24" />
				) : (
					<TediDetailUnavailable readFailed={summaryFailed} />
				))}
		</li>
	);
}

export function TeamEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<UsersThree size={20} />
				</EmptyMedia>
				<EmptyTitle>No tedis yet</EmptyTitle>
				<EmptyDescription>
					A tedi is an assistant that works with your team. Add one to help with
					recurring tasks.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function TeamPage({
	tab = "tedis",
	page = 1,
	onTabChange,
	onPageChange,
}: {
	/** URL-validated tab from the route's search — never component state. */
	tab?: TeamTab;
	/** 1-based roster or members page from the route's search. */
	page?: number;
	onTabChange?: (tab: TeamTab) => void;
	onPageChange?: (page: number) => void;
}) {
	const surface = getOsSurface("team");

	return (
		<Page width="full" className="tedis-page">
			<Tabs
				className="gap-8"
				value={tab}
				onValueChange={(value) => {
					const next = TEAM_TABS.find((entry) => entry.id === value);
					if (next) onTabChange?.(next.id);
				}}
			>
				<div className="grid min-w-0 gap-4">
					<PageHeader className="font-normal">
						<PageHeading>
							<PageTitle>{surface.label}</PageTitle>
							<PageDescription>{surface.description}</PageDescription>
						</PageHeading>
						{tab === "tedis" ? (
							<PageActions>
								<Button
									render={
										<OsRouterLink
											to="/team/new"
											search={{ channel: "telegram", mode: "basic" }}
										/>
									}
								>
									Add a tedi
								</Button>
							</PageActions>
						) : null}
					</PageHeader>
					<TabsList aria-label="Team sections" variant="line">
						{TEAM_TABS.map((entry) => (
							<TabsTrigger key={entry.id} value={entry.id}>
								{entry.label}
							</TabsTrigger>
						))}
					</TabsList>
				</div>
				<TabsContent value={tab}>
					{tab === "members" ? (
						<TeamMembersPanel
							page={page}
							onPageChange={(nextPage) => onPageChange?.(nextPage)}
						/>
					) : tab === "roles" ? (
						<TeamRolesPanel />
					) : (
						<TediRosterPanel page={page} onPageChange={onPageChange} />
					)}
				</TabsContent>
			</Tabs>
		</Page>
	);
}

/** The tedi roster — the surface /team has always rendered — as the first tab. */
function TediRosterPanel({
	page = 1,
	onPageChange,
}: {
	page?: number;
	onPageChange?: (page: number) => void;
}) {
	useOsFormattingPreferences();
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [status, setStatus] = useState<TediRosterStatusFilter>("all");
	useEffect(() => {
		const timeout = setTimeout(() => setDebouncedSearch(search.trim()), 250);
		return () => clearTimeout(timeout);
	}, [search]);

	const tedis = useQuery(
		tediRosterQueryOptions(TEDI_ROSTER_LIMIT, {
			offset: (page - 1) * TEDI_ROSTER_LIMIT,
			includePrimaryModel: true,
			...(debouncedSearch ? { search: debouncedSearch } : {}),
			...(status !== "all" ? { status } : {}),
		}),
	);
	const total = tedis.data?.pagination.total ?? 0;
	useEffect(() => {
		if (tedis.data && page > 1 && (page - 1) * TEDI_ROSTER_LIMIT >= total) {
			onPageChange?.(1);
		}
	}, [tedis.data, onPageChange, page, total]);

	const roster = tedis.data?.data ?? [];
	// Request one bounded read for this page's eligible rows. The operations
	// endpoint excludes archived, paused, errored and provisioning tedis; never
	// pass those ids because it rejects an excluded id rather than omitting it.
	const summaryIds = roster
		.filter(
			(tedi) =>
				tedi.runtimeState !== "archived" &&
				!["paused", "error", "provisioning"].includes(tedi.status ?? ""),
		)
		.map((tedi) => tedi.id);
	const summaries = useQuery({
		...tediOperationsSummariesQueryOptions(summaryIds),
		enabled: summaryIds.length > 0,
		staleTime: 60_000,
	});

	const summariesByTediId = useMemo(() => {
		const map: Record<string, TediOperationsSummary> = {};
		for (const summary of summaries.data?.data ?? []) {
			map[summary.tediId] = summary;
		}
		return map;
	}, [summaries.data]);

	const hasFilters = Boolean(search.trim()) || status !== "all";

	return (
		<div className="grid min-w-0 gap-8">
			<RuntimeGateNotice />

			<PageSection>
				<PageToolbar
					appearance="inline"
					className="grid grid-cols-[minmax(0,1fr)_8.5rem] items-center gap-2 lg:flex"
				>
					<SearchInput
						aria-label="Search tedis"
						placeholder="Search tedis"
						maxLength={200}
						containerClassName="w-full lg:max-w-md"
						value={search}
						onChange={(event) => {
							setSearch(event.target.value);
							setExpandedId(null);
							onPageChange?.(1);
						}}
					/>
					<Select
						value={status}
						onValueChange={(value) => {
							setStatus(value as TediRosterStatusFilter);
							setExpandedId(null);
							onPageChange?.(1);
						}}
					>
						<SelectTrigger
							aria-label="Filter tedi status"
							className="w-full lg:w-44"
						>
							<SelectValue>
								{status === "all" ? "All statuses" : sentenceCase(status)}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all">All statuses</SelectItem>
							<SelectItem value="active">Active</SelectItem>
							<SelectItem value="provisioning">Provisioning</SelectItem>
							<SelectItem value="paused">Paused</SelectItem>
							<SelectItem value="error">Error</SelectItem>
							<SelectItem value="unknown">Unknown</SelectItem>
						</SelectContent>
					</Select>
				</PageToolbar>
				<ListQueryBoundary
					query={tedis}
					errorTitle="The tedi roster is unavailable"
				/>
				{tedis.data && total === 0 && !hasFilters && <TeamEmpty />}
				{tedis.data && total === 0 && hasFilters ? (
					<Empty
						appearance="quiet"
						icon={<MagnifyingGlass size={20} />}
						title="No tedis match"
						description="Try another name, slug, role, or status."
						contents={
							<Button
								variant="outline"
								onClick={() => {
									setSearch("");
									setStatus("all");
									onPageChange?.(1);
								}}
							>
								Clear filters
							</Button>
						}
					/>
				) : null}
				{summaryIds.length > 0 && summaries.isPending && (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						Loading roster permissions…
					</Text>
				)}
				{tedis.data && roster.length > 0 && (
					<>
						<Collection className="tedi-roster">
							{roster.map((tedi) => (
								<TediRow
									key={tedi.id}
									tedi={tedi}
									setupChip={<TediSetupChip tediId={tedi.id} />}
									summary={summariesByTediId[tedi.id]}
									lookupPermissions
									permissionControls={
										<TediPermissionToggles
											tediId={tedi.id}
											tediName={tedi.displayName ?? tedi.name}
										/>
									}
									summaryPending={
										summaries.isPending && summaryIds.includes(tedi.id)
									}
									summaryFailed={summaries.isError}
									expanded={expandedId === tedi.id}
									onToggle={() =>
										setExpandedId((current) =>
											current === tedi.id ? null : tedi.id,
										)
									}
								/>
							))}
						</Collection>
						<div aria-live="polite">
							<Pagination
								className="flex-col items-stretch gap-3 border-kumo-hairline border-t pt-3 sm:flex-row sm:items-center"
								page={page}
								perPage={TEDI_ROSTER_LIMIT}
								totalCount={total}
								setPage={(nextPage) => onPageChange?.(nextPage)}
							>
								<Pagination.Info>
									{() => (
										<>
											Showing {formatCount((page - 1) * TEDI_ROSTER_LIMIT + 1)}–
											{formatCount(
												(page - 1) * TEDI_ROSTER_LIMIT + roster.length,
											)}{" "}
											of {formatCount(total)} tedis
										</>
									)}
								</Pagination.Info>
								<Pagination.Controls controls="simple" />
							</Pagination>
						</div>
					</>
				)}
				{summaries.isError && roster.length > 0 && (
					<Text role="body" tone="secondary" className="m-0">
						Operations detail is unavailable right now — tedis are listed
						without their delegation and workload.
					</Text>
				)}
			</PageSection>
		</div>
	);
}

/** The roster only needs to interrupt the operator when tedis cannot run. */
function RuntimeGateNotice() {
	const runtime = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
	});
	if (runtime.isError) {
		return (
			<LoadError
				title={<>Runtime status unavailable</>}
				error={runtime.error}
				onRetry={() => {
					void runtime.refetch();
				}}
				retrying={runtime.isFetching}
				help={
					<>
						Inference access could not be checked.{" "}
						<OsRouterLink to="/usage">View usage</OsRouterLink>
					</>
				}
			/>
		);
	}
	const plan = runtime.data?.entitlement;
	if (!runtime.data || plan?.active) return null;

	return (
		<Alert variant="destructive">
			<AlertTitle>Tedis cannot run</AlertTitle>
			<AlertDescription>
				{plan
					? `${plan.planName} is inactive. Runtime inference is blocked for this workspace.`
					: "This organization has no runtime plan. Runtime inference is blocked for this workspace."}{" "}
				<OsRouterLink to="/admin/billing">Review billing</OsRouterLink>
			</AlertDescription>
		</Alert>
	);
}
