import { tediRoleLabel } from "@/lib/tedi-description";
import { EntityAvatar } from "@/shared/entity-avatar";
import { CaretRight, MagnifyingGlass, UsersThree } from "@phosphor-icons/react";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { useQuery } from "@tanstack/react-query";
import { getOsSurface } from "@/lib/os-navigation";
import { useEffect, useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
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
import { Text } from "@/components/kumo/text";
import { ListQueryBoundary } from "@/components/list-query-boundary";
import { TeamMembersPanel } from "@/components/team-members";
import { TeamRolesPanel } from "@/components/team-roles";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { TEAM_TABS, type TeamTab } from "@/lib/team-tabs";
import {
	TEDI_ROSTER_LIMIT,
	runtimeEntitlementsQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

type TediStatusFilter = "all" | NonNullable<TediType["status"]> | "unknown";

const STATUS_FILTERS: readonly { value: TediStatusFilter; label: string }[] = [
	{ value: "all", label: "All statuses" },
	{ value: "active", label: "Active" },
	{ value: "provisioning", label: "Setting up" },
	{ value: "paused", label: "Paused" },
	{ value: "error", label: "Needs attention" },
	{ value: "unknown", label: "Unknown" },
];

/** The plain status a person reads, with the Kumo badge variant for it. */
export function tediStatusBadge(status: TediType["status"]): {
	label: string;
	variant: "success" | "info" | "warning" | "error" | "secondary";
} {
	switch (status) {
		case "active":
			return { label: "Active", variant: "success" };
		case "provisioning":
			return { label: "Setting up", variant: "info" };
		case "paused":
			return { label: "Paused", variant: "warning" };
		case "error":
			return { label: "Needs attention", variant: "error" };
		default:
			return { label: "Unknown", variant: "secondary" };
	}
}

export function TediStatusBadge({ status }: { status: TediType["status"] }) {
	const badge = tediStatusBadge(status);
	return <Badge variant={badge.variant}>{badge.label}</Badge>;
}

export function TediAvatar({
	tedi,
	className = "size-9",
}: {
	tedi: Pick<TediType, "id" | "avatar" | "displayName" | "name" | "slug">;
	className?: string;
}) {
	return (
		<EntityAvatar
			id={tedi.id}
			name={tedi.displayName || tedi.name || tedi.slug}
			image={tedi.avatar}
			kind="tedi"
			className={className}
		/>
	);
}

/** When a tedi last did something, or null when nothing is recorded. */
export function TediLastActive({ tedi }: { tedi: TediType }) {
	const seenAt = tedi.lastActivityAt ?? tedi.lastSeenAt;
	if (!seenAt) return <>No activity yet</>;
	return (
		<>
			Active{" "}
			<time dateTime={seenAt} title={absoluteTime(seenAt)}>
				{relativeTime(seenAt)}
			</time>
		</>
	);
}

/**
 * One roster row: a single link into the tedi's page. Everything it shows
 * comes from the roster read, so a page of rows renders at once.
 */
export function TediRow({ tedi }: { tedi: TediType }) {
	useOsFormattingPreferences();
	const name = tedi.displayName ?? tedi.name;
	const model = tedi.primaryModel?.label;
	return (
		<li className="min-w-0">
			<Link
				variant="collection"
				href={`/team/${encodeURIComponent(tedi.id)}`}
				className="flex min-h-16 w-full min-w-0 items-start gap-3! px-4 py-3"
			>
				<TediAvatar tedi={tedi} />
				<span className="grid min-w-0 flex-1 gap-1">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="min-w-0 truncate"
						>
							{name}
						</Text>
						<TediStatusBadge status={tedi.status} />
						{tedi.scope === "personal" ? (
							<Badge variant="outline">Personal</Badge>
						) : null}
					</span>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-2 break-words"
					>
						{tediRoleLabel(tedi)}
					</Text>
					<Text as="span" role="label" tone="secondary">
						<TediLastActive tedi={tedi} />
						{model ? ` · ${model}` : ""}
					</Text>
				</span>
				<CaretRight
					size={14}
					aria-hidden
					className="shrink-0 self-center text-kumo-subtle"
				/>
			</Link>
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
					A tedi is an agent that works with your team. Add one to help with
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
		<Page width="full">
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

/** The tedi roster: one bounded read renders every row on the page. */
function TediRosterPanel({
	page = 1,
	onPageChange,
}: {
	page?: number;
	onPageChange?: (page: number) => void;
}) {
	useOsFormattingPreferences();
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [status, setStatus] = useState<TediStatusFilter>("all");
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
	const hasFilters = Boolean(search.trim()) || status !== "all";

	return (
		<div className="grid min-w-0 gap-8">
			<RuntimeGateNotice />

			<PageSection>
				<PageToolbar
					appearance="inline"
					className="grid grid-cols-[minmax(0,1fr)_9.5rem] items-center gap-2 lg:flex"
				>
					<SearchInput
						aria-label="Search tedis"
						placeholder="Search by name or role"
						maxLength={200}
						containerClassName="w-full lg:max-w-md"
						value={search}
						onChange={(event) => {
							setSearch(event.target.value);
							onPageChange?.(1);
						}}
					/>
					<Select
						value={status}
						onValueChange={(value) => {
							setStatus(value as TediStatusFilter);
							onPageChange?.(1);
						}}
					>
						<SelectTrigger
							aria-label="Filter by status"
							className="w-full lg:w-44"
						>
							<SelectValue>
								{STATUS_FILTERS.find((entry) => entry.value === status)?.label}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{STATUS_FILTERS.map((entry) => (
								<SelectItem key={entry.value} value={entry.value}>
									{entry.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</PageToolbar>
				<ListQueryBoundary
					query={tedis}
					rows={4}
					errorTitle="Tedis could not be loaded"
				/>
				{tedis.data && total === 0 && !hasFilters && <TeamEmpty />}
				{tedis.data && total === 0 && hasFilters ? (
					<Empty
						appearance="quiet"
						icon={<MagnifyingGlass size={20} />}
						title="No tedis match"
						description="Try another name, role, or status."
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
				{tedis.data && roster.length > 0 && (
					<>
						<Collection aria-label="Tedis">
							{roster.map((tedi) => (
								<TediRow key={tedi.id} tedi={tedi} />
							))}
						</Collection>
						{total > TEDI_ROSTER_LIMIT ? (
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
												Showing{" "}
												{formatCount((page - 1) * TEDI_ROSTER_LIMIT + 1)}–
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
						) : null}
					</>
				)}
			</PageSection>
		</div>
	);
}

/** Interrupt only when tedis cannot run. */
function RuntimeGateNotice() {
	const runtime = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
	});
	if (runtime.isError) {
		return (
			<LoadError
				title={<>Plan status could not be checked</>}
				error={runtime.error}
				onRetry={() => {
					void runtime.refetch();
				}}
				retrying={runtime.isFetching}
				help={
					<>
						We could not confirm that tedis can run.{" "}
						<OsRouterLink to="/$page/{-$section}" params={{ page: "usage" }}>
							View usage
						</OsRouterLink>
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
					? `${plan.planName} is inactive, so tedis cannot use models.`
					: "This organization has no plan, so tedis cannot use models."}{" "}
				<OsRouterLink to="/admin/billing">Review billing</OsRouterLink>
			</AlertDescription>
		</Alert>
	);
}
