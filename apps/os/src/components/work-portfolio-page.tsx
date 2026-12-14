import { LoadingArea } from "@/components/loading-area";
import { LedgerRow, RelativeTime } from "@/components/work-ledger-row";
import type { PortfolioBucket } from "@tedix/api-contract/schemas/organization";
import { factoryHref } from "@/lib/work-display";
import type {
	FactoryScoreboardEntry,
	Project,
	ProjectPortfolioEntry,
} from "@tedix/api-contract/contracts/projects";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import type { WorkCase } from "@tedix/api-contract/schemas/work-cases";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Grid, GridItem } from "@/components/kumo/grid";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Meter } from "@/components/kumo/meter";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Toolbar } from "@/components/kumo/toolbar";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
	WorkActorOwnerContext,
} from "@/components/work-actor-avatar";
import { ProjectRowMenu } from "@/components/project-row-menu";
import {
	DeleteGoalDialog,
	GoalFormDialog,
} from "@/components/work-goal-dialogs";
import { WorkEmpty } from "@/components/work-surface-primitives";
import { sentenceCase, formatPercentPoints } from "@/lib/format";
import { OS_COPY } from "@/shared/os-copy";
import { plainWorkText } from "@/lib/work-detail";
import {
	factoryScoreboardQueryOptions,
	projectPortfolioQueryOptions,
} from "@/lib/query-options/projects";
import { osQuery } from "@/lib/os-query-options";
import {
	goalEpicListQueryOptions,
	goalListQueryOptions,
} from "@/lib/query-options/work";
import { workNeedsYouInteractionsQueryOptions } from "@/lib/query-options/work-operations";
import {
	isProjectOverdue,
	projectTargetLabel,
} from "@/lib/project-target-date";
import { normalizeD1Timestamp } from "@/lib/time";
import { workHref } from "@/lib/work-home-search";
import { useDocumentTitle } from "@/lib/use-document-title";
import { resolveOsTenant } from "@/shared/os-tenant";
import { buildSurfaceUrl } from "@tedix/tenant-directory";

function metadataString(project: Project, key: string): string | null {
	const value = project.metadata?.[key];
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function portfolioBucketOf(
	project: Project,
	buckets: readonly PortfolioBucket[],
): string | null {
	const raw = metadataString(project, "portfolioBucket")?.toLowerCase();
	return buckets.find((bucket) => bucket.key === raw)?.key ?? null;
}

/** One project as the Projects list shows it. */
export type ProjectListEntry = {
	row: ProjectPortfolioEntry;
	project: Project;
	title: string;
	org: string | null;
	section: PortfolioBucket | null;
	brief: string | null;
	/** Work Items still to do: proposed plus accepted. */
	open: number;
	done: number;
	needsYou: number;
	lastActivity: string | null;
};

export const PROJECT_STATUS_GROUPS = [
	{ status: "active", label: "Active", collapsed: false },
	{ status: "paused", label: "Paused", collapsed: false },
	{ status: "done", label: "Done", collapsed: true },
	{ status: "archived", label: "Archived", collapsed: true },
] as const satisfies readonly {
	status: Project["status"];
	label: string;
	collapsed: boolean;
}[];

export type ProjectWhoFilter = "all" | "needs_you" | "mine";

type ProjectListFilter = {
	query: string;
	who: ProjectWhoFilter;
	/** A section key, or null for every section. */
	section: string | null;
};

/** Every portfolio row as a list entry; nothing is dropped or folded away. */
function projectListEntries(
	rows: readonly ProjectPortfolioEntry[],
	buckets: readonly PortfolioBucket[],
	openInteractions: readonly InboxRow[] = [],
): ProjectListEntry[] {
	return rows.map((row) => {
		const { project } = row;
		const sectionKey = portfolioBucketOf(project, buckets);
		const brief = projectBriefLine(project.description);
		return {
			row,
			project,
			title: metadataString(project, "portfolioTitle") ?? project.name,
			org: metadataString(project, "portfolioOrg"),
			section: buckets.find((bucket) => bucket.key === sectionKey) ?? null,
			brief: brief && !isPlaceholderBrief(brief) ? brief : null,
			open:
				(row.byDisposition.proposed ?? 0) + (row.byDisposition.accepted ?? 0),
			done: row.byDisposition.completed ?? 0,
			needsYou: openInteractions.filter(
				(interaction) =>
					interaction.request.projectId === project.id ||
					interaction.workItem?.projectId === project.id,
			).length,
			lastActivity: latestActivity([
				project.updatedAt,
				project.createdAt,
				row.lastActivityAt,
			]),
		};
	});
}

function filterProjects(
	entries: readonly ProjectListEntry[],
	filter: ProjectListFilter,
	currentUserId?: string,
): ProjectListEntry[] {
	const words = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return entries.filter((entry) => {
		if (filter.section && entry.section?.key !== filter.section) return false;
		if (filter.who === "needs_you" && entry.needsYou === 0) return false;
		if (
			filter.who === "mine" &&
			(!currentUserId || entry.project.ownerUserId !== currentUserId)
		)
			return false;
		if (!words.length) return true;
		const haystack = [
			entry.title,
			entry.project.name,
			entry.project.key,
			entry.brief,
			entry.section?.label,
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();
		return words.every((word) => haystack.includes(word));
	});
}

const byRecentActivity = (a: ProjectListEntry, b: ProjectListEntry) =>
	(b.lastActivity ?? "").localeCompare(a.lastActivity ?? "") ||
	a.title.localeCompare(b.title);

/** Status groups in a fixed order, newest activity first; empty groups are left out. */
function groupProjectsByStatus(entries: readonly ProjectListEntry[]) {
	return PROJECT_STATUS_GROUPS.map((group) => ({
		...group,
		entries: entries
			.filter((entry) => entry.project.status === group.status)
			.sort(byRecentActivity),
	})).filter((group) => group.entries.length > 0);
}

/** Sections that hold at least one project, in the owner's configured order. */
function usedSections(
	entries: readonly ProjectListEntry[],
	buckets: readonly PortfolioBucket[],
) {
	return buckets
		.map((bucket) => ({
			...bucket,
			count: entries.filter((entry) => entry.section?.key === bucket.key)
				.length,
		}))
		.filter((bucket) => bucket.count > 0);
}

/** The first line of a description that carries words, without list/heading marks. */
function projectBriefLine(description: string | null): string | null {
	for (const line of description?.split(/\r?\n/) ?? []) {
		const text = line.replace(/^\s*(?:#+|[-*>]|\d+[.)])\s*/, "").trim();
		if (text) return text;
	}
	return null;
}

/** Placeholder briefs (containing "No records yet; owner to define") read as empty. */
function isPlaceholderBrief(brief: string): boolean {
	return /\bno records yet\b/i.test(brief);
}

/** Newest of the given timestamps (D1 or ISO), or null. */
export function latestActivity(
	timestamps: ReadonlyArray<string | null | undefined>,
): string | null {
	let latest: { at: string; ms: number } | null = null;
	for (const at of timestamps) {
		if (!at) continue;
		const iso = normalizeD1Timestamp(at);
		const ms = Date.parse(iso);
		if (!Number.isNaN(ms) && (!latest || ms > latest.ms))
			latest = { at: iso, ms };
	}
	return latest?.at ?? null;
}

const HEALTH_VARIANT = {
	on_track: "success",
	at_risk: "warning",
	off_track: "error",
	paused: "secondary",
} as const;

/**
 * The Projects tab on another organization's OS (`https://<slug>.os.tedix.dev`),
 * on the platform domain this OS runs under. Null when the slug is not a valid
 * tenant hostname label.
 */
function crossOrgPortfolioUrl(slug: string): string | null {
	const hostname =
		typeof window === "undefined" ? "" : window.location.hostname;
	const platformDomain =
		hostname === "os.tedix.tech" || hostname.endsWith(".os.tedix.tech")
			? "tedix.tech"
			: undefined;
	const origin = buildSurfaceUrl(
		"os",
		slug,
		platformDomain ? { platformDomain } : {},
	);
	if (!origin) return null;
	try {
		const url = new URL(workHref({ tab: "planned", plan: "projects" }), origin);
		return resolveOsTenant(url.hostname).kind === "tenant"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

type InboxRow = {
	request: {
		id: string;
		subject: string;
		metadata?: unknown;
		workItemId?: string | null;
		projectId?: string | null;
		requestedAt: string;
	};
	effectiveState: string;
	workItem: { id: string; title: string; projectId: string | null } | null;
};

export type FactoryGroup = {
	tedi: string;
	factories: FactoryScoreboardEntry[];
};

/** Factories grouped by tedi, in the server's order; unassigned ones last. */
function groupFactories(
	rows: readonly FactoryScoreboardEntry[],
): FactoryGroup[] {
	const groups = new Map<string, FactoryScoreboardEntry[]>();
	for (const row of rows) {
		const tedi = row.tediName ?? "No tedi";
		groups.set(tedi, [...(groups.get(tedi) ?? []), row]);
	}
	return [...groups].map(([tedi, factories]) => ({ tedi, factories }));
}

/** A published Template nobody ran this week is a template, not a factory. */
export function isIdleTemplate(row: FactoryScoreboardEntry): boolean {
	return row.kind === "blueprint" && row.runs === 0;
}

/** Phone-only 44px hit area for a short inline link; desktop is unchanged. */
const PHONE_INLINE_LINK =
	"max-sm:inline-flex max-sm:min-h-11 max-sm:items-center";

function counted(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function resultHref(result: NonNullable<FactoryScoreboardEntry["lastResult"]>) {
	return result.kind === "output"
		? `/outputs/${result.id}`
		: `/work/items/${result.id}`;
}

type FactoryVerdict = NonNullable<FactoryScoreboardEntry["verdict"]>;

const VERDICT_BADGES: Record<
	FactoryVerdict,
	{ label: string; variant: BadgeVariant }
> = {
	healthy: { label: "Healthy", variant: "success" },
	idle: { label: "Idle", variant: "warning" },
	failing: { label: "Failing", variant: "error" },
	not_firing: { label: "Not firing", variant: "error" },
	paused: { label: "Paused", variant: "outline" },
	pending: { label: "Waiting for a run", variant: "secondary" },
};

/**
 * A loop shows the inspect_factory_health verdict, the same one the CLI and
 * MCP report. A Template has no verdict, so it keeps the scoreboard's own
 * idle flag.
 */
export function factoryStatus(
	row: FactoryScoreboardEntry,
): { label: string; variant: BadgeVariant } | null {
	if (row.verdict) return VERDICT_BADGES[row.verdict];
	if (row.paused) return VERDICT_BADGES.paused;
	if (row.idle) return VERDICT_BADGES.idle;
	return null;
}

function isBroken(row: FactoryScoreboardEntry): boolean {
	return row.verdict === "failing" || row.verdict === "not_firing";
}

export function factoryFailureHref(row: FactoryScoreboardEntry): string {
	const runId = row.verdictReason?.match(
		/\bRun ([0-9a-f]{8}-[0-9a-f-]{27})\b/i,
	)?.[1];
	return runId ? `/work/runs/${runId}` : factoryHref(row);
}

function FactoryPauseButton({ row }: { row: FactoryScoreboardEntry }) {
	const queryClient = useQueryClient();
	const slug = row.slug;
	const resuming = row.paused;
	const control = useMutation({
		mutationFn: () =>
			resuming
				? osApi.projects.resumeFactory({ factory: slug! })
				: osApi.projects.pauseFactory({ factory: slug! }),
		onError: (error) =>
			toast.error(`Could not ${resuming ? "resume" : "pause"} ${row.name}`, {
				description: errorMessage(error),
			}),
		onSuccess: async () => {
			toast.success(`${resuming ? "Resumed" : "Paused"} ${row.name}`);
			await queryClient.invalidateQueries({
				queryKey: osQuery.projects.getFactoryScoreboard.key(),
			});
		},
	});
	if (!slug) return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			disabled={control.isPending}
			onClick={() => control.mutate()}
		>
			{resuming ? "Resume" : "Pause"}
		</Button>
	);
}

function FactoryRow({
	row,
	canManage,
}: {
	row: FactoryScoreboardEntry;
	canManage: boolean;
}) {
	const status = factoryStatus(row);
	return (
		<LedgerRow
			data-factory={`${row.kind}:${row.id}`}
			title={
				<Link
					variant="record"
					href={factoryHref(row)}
					className="group/factory-name tap-target-y min-w-0 font-medium"
				>
					<span className="line-clamp-1 wrap-anywhere group-hover/factory-name:line-clamp-none group-focus/factory-name:line-clamp-none">
						{row.name}
					</span>
				</Link>
			}
			actions={
				<div className="flex shrink-0 flex-wrap justify-end gap-1">
					{status ? (
						<Badge
							variant={status.variant}
							title={
								row.verdictReason ? plainWorkText(row.verdictReason) : undefined
							}
						>
							{status.label}
						</Badge>
					) : null}
					<Badge variant="outline">
						{row.kind === "blueprint" ? "Template" : "Skill"}
					</Badge>
					{canManage && row.kind === "skill_loop" ? (
						<FactoryPauseButton row={row} />
					) : null}
				</div>
			}
			meta={
				<span className="tabular-nums">
					{counted(row.runs, "run")} · {counted(row.outputs, "result")} ·{" "}
					{row.workClosed} closed
				</span>
			}
			hint={
				<>
					{isBroken(row) && row.verdictReason ? (
						<Text
							as="span"
							role="label"
							tone="error"
							className="block line-clamp-2 max-sm:line-clamp-none"
						>
							<Link
								variant="record"
								href={factoryFailureHref(row)}
								className="tap-target-y inline-block"
							>
								{plainWorkText(row.verdictReason)}
							</Link>
						</Text>
					) : null}
					{row.lastResult ? (
						<span className="flex min-w-0 items-baseline gap-1">
							<span className="shrink-0">Last result:</span>
							<Link
								variant="record"
								href={resultHref(row.lastResult)}
								className="tap-target-y min-w-0 truncate"
							>
								{row.lastResult.title}
							</Link>
							<span className="shrink-0">
								· <RelativeTime at={normalizeD1Timestamp(row.lastResult.at)} />
							</span>
						</span>
					) : (
						OS_COPY.work.nothingProduced
					)}
				</>
			}
		/>
	);
}

export type FactoryStatusFilter = "all" | "problems" | "failing" | "not_firing";

export function factoryStatusFilterOptions(
	rows: readonly FactoryScoreboardEntry[],
): { value: FactoryStatusFilter; label: string }[] {
	const failing = rows.filter((row) => row.verdict === "failing").length;
	const notFiring = rows.filter((row) => row.verdict === "not_firing").length;
	if (!failing && !notFiring) return [];
	const options: { value: FactoryStatusFilter; label: string }[] = [
		{ value: "all", label: "All" },
	];
	if (failing && notFiring) {
		options.push({
			value: "problems",
			label: `Needs attention (${failing + notFiring})`,
		});
	}
	if (failing) {
		options.push({ value: "failing", label: `Failing (${failing})` });
	}
	if (notFiring) {
		options.push({
			value: "not_firing",
			label: `Not firing (${notFiring})`,
		});
	}
	return options;
}

export function filterFactoriesByStatus(
	rows: readonly FactoryScoreboardEntry[],
	filter: FactoryStatusFilter,
): FactoryScoreboardEntry[] {
	switch (filter) {
		case "problems":
			return rows.filter(isBroken);
		case "failing":
			return rows.filter((row) => row.verdict === "failing");
		case "not_firing":
			return rows.filter((row) => row.verdict === "not_firing");
		default:
			return [...rows];
	}
}

function FactoryScoreboard({ canManage }: { canManage: boolean }) {
	const scoreboard = useQuery(factoryScoreboardQueryOptions());
	const [statusFilter, setStatusFilter] = useState<FactoryStatusFilter>("all");
	const rows = scoreboard.data?.data;
	const activeRows = useMemo(
		() => (rows ?? []).filter((row) => !isIdleTemplate(row)),
		[rows],
	);
	const statusOptions = useMemo(
		() => factoryStatusFilterOptions(activeRows),
		[activeRows],
	);
	const effectiveStatusFilter = statusOptions.some(
		(option) => option.value === statusFilter,
	)
		? statusFilter
		: "all";
	const groups = useMemo(
		() =>
			groupFactories(
				filterFactoriesByStatus(activeRows, effectiveStatusFilter),
			),
		[activeRows, effectiveStatusFilter],
	);
	const unusedTemplates = rows?.filter(isIdleTemplate).length ?? 0;
	const failing = activeRows.filter((row) => row.verdict === "failing").length;
	const notFiring = activeRows.filter(
		(row) => row.verdict === "not_firing",
	).length;
	const gridVariant =
		groups.length >= 3 ? "3up" : groups.length === 2 ? "2up" : undefined;
	return (
		<PageSection aria-labelledby="portfolio-factories-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="portfolio-factories-title">Skills</SectionTitle>
					<SectionDescription>
						Runs and results of each scheduled skill and Template over the last
						7 days.
					</SectionDescription>
					{failing || notFiring ? (
						<Text as="p" role="label" tone="error" data-factory-problems="">
							{[
								failing ? `${failing} failing` : null,
								notFiring ? `${notFiring} not firing` : null,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
					) : null}
				</SectionHeading>
				{statusOptions.length > 0 || unusedTemplates ? (
					<SectionActions className="flex flex-wrap items-center gap-2">
						{statusOptions.length > 0 ? (
							<SegmentedControl
								ariaLabel="Filter skills by status"
								value={effectiveStatusFilter}
								onValueChange={setStatusFilter}
								options={statusOptions}
							/>
						) : null}
						{unusedTemplates ? (
							<Link
								variant="section"
								href="/blueprints"
								className={PHONE_INLINE_LINK}
							>
								{counted(unusedTemplates, "Template")} with no runs
							</Link>
						) : null}
					</SectionActions>
				) : null}
			</SectionHeader>
			{scoreboard.isPending ? (
				<LoadingArea className="h-24" label="Loading skills" />
			) : scoreboard.isError ? (
				<LoadError
					title="Skills unavailable"
					error={scoreboard.error}
					onRetry={() => scoreboard.refetch({ cancelRefetch: false })}
					retrying={scoreboard.isFetching}
				/>
			) : groups.length ? (
				<Grid
					variant={gridVariant}
					gap="sm"
					className="items-start"
					data-factory-grid=""
				>
					{groups.map((group) => (
						<GridItem key={group.tedi}>
							<Collection aria-label={`${group.tedi} skills`}>
								<li className="px-4 py-3">
									<Text as="p" role="label" tone="secondary">
										{group.tedi}
									</Text>
								</li>
								{group.factories.map((row) => (
									<FactoryRow
										key={`${row.kind}:${row.id}`}
										row={row}
										canManage={canManage}
									/>
								))}
							</Collection>
						</GridItem>
					))}
				</Grid>
			) : (
				<Text as="p" role="label" tone="secondary">
					{unusedTemplates
						? "No skill or Template ran in the last 7 days"
						: "No scheduled skills or published Templates yet"}
				</Text>
			)}
		</PageSection>
	);
}

function CrossOrgLink({ slug }: { slug: string }) {
	const href = crossOrgPortfolioUrl(slug);
	return href ? (
		<Link href={href} className={`type-tedix-label ${PHONE_INLINE_LINK}`}>
			in {slug}
		</Link>
	) : (
		<Text as="span" role="label" tone="secondary">
			in {slug}
		</Text>
	);
}

function ProjectOwner({
	project,
	leadTediName,
}: {
	project: Project;
	leadTediName: string | null;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const actor = project.ownerUserId
		? { type: "user", id: project.ownerUserId }
		: project.leadTediId
			? { type: "tedi", id: project.leadTediId }
			: null;
	if (!actor) return <span data-project-owner="" />;
	const name =
		directory.get(`${actor.type}:${actor.id}`)?.name ??
		(actor.type === "tedi" ? leadTediName : null);
	// A raw id is never a name: an owner we cannot name is left out.
	if (!name) return <span data-project-owner="" />;
	return (
		<span
			className="inline-flex min-w-0 items-center gap-2"
			data-project-owner={name}
		>
			<WorkActorAvatar actor={actor} name={name} className="shrink-0" />
			<Text as="span" role="label" className="truncate">
				{name}
			</Text>
		</span>
	);
}

function ProjectProgress({ open, done }: { open: number; done: number }) {
	const total = open + done;
	if (total === 0)
		return (
			<Text as="span" role="label" tone="secondary" data-project-progress="">
				No tasks yet
			</Text>
		);
	const percent = Math.round((done / total) * 100);
	return (
		<span className="grid min-w-0 gap-1" data-project-progress={percent}>
			<Text as="span" role="label" className="tabular-nums">
				{open} open · {done} done
			</Text>
			<Meter
				value={percent}
				label={`${formatPercentPoints(percent)} of tasks done`}
				hideLabel
				className="w-full max-w-40"
				trackClassName="h-1"
			/>
		</span>
	);
}

function ProjectRow({
	entry,
	canRestore,
}: {
	entry: ProjectListEntry;
	canRestore: boolean;
}) {
	const { row, project, title, org, section, brief, needsYou, lastActivity } =
		entry;
	const target = projectTargetLabel(project.targetDate);
	const overdue = isProjectOverdue(project);
	return (
		<li
			data-project-row={project.id}
			className="flex flex-col gap-2 px-4 py-3 sm:grid sm:grid-cols-[minmax(0,1fr)_11rem_10rem_6.5rem_2rem] sm:items-center sm:gap-4"
		>
			<div className="grid min-w-0 gap-1">
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
					<Link
						variant="record"
						href={`/work/projects/${project.id}`}
						className="tap-target-y min-w-0 font-medium"
					>
						<span className="line-clamp-2 wrap-anywhere">{title}</span>
					</Link>
					{section ? <Badge variant="outline">{section.label}</Badge> : null}
					{row.health ? (
						<Badge variant={HEALTH_VARIANT[row.health]}>
							{sentenceCase(row.health)}
						</Badge>
					) : null}
					{needsYou ? (
						<Badge variant="warning">
							{needsYou === 1
								? "1 question for you"
								: `${needsYou} questions for you`}
						</Badge>
					) : null}
					{target ? (
						<Badge variant={overdue ? "error" : "secondary"}>
							{overdue ? `Was due ${target}` : `Due ${target}`}
						</Badge>
					) : null}
				</div>
				{brief || org ? (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0 flex min-w-0 items-baseline gap-1"
					>
						{brief ? <span className="min-w-0 truncate">{brief}</span> : null}
						{org ? (
							<span className="shrink-0">
								{brief ? "· " : null}
								<CrossOrgLink slug={org} />
							</span>
						) : null}
					</Text>
				) : null}
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 sm:contents">
				<ProjectOwner project={project} leadTediName={row.leadTediName} />
				<ProjectProgress open={entry.open} done={entry.done} />
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="tabular-nums sm:text-right"
				>
					{lastActivity ? <RelativeTime at={lastActivity} /> : null}
				</Text>
				<ProjectRowMenu
					project={project}
					title={title}
					canRestore={canRestore}
				/>
			</div>
		</li>
	);
}

function ProjectStatusGroup({
	label,
	collapsed,
	entries,
	forceOpen,
	canRestore,
}: {
	label: string;
	collapsed: boolean;
	entries: readonly ProjectListEntry[];
	forceOpen: boolean;
	canRestore: boolean;
}) {
	const id = `projects-${label.toLowerCase()}`;
	const list = (
		<Collection aria-label={`${label} projects`}>
			{entries.map((entry) => (
				<ProjectRow
					key={entry.project.id}
					entry={entry}
					canRestore={canRestore}
				/>
			))}
		</Collection>
	);
	const heading = (
		<>
			{label}{" "}
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{entries.length}
			</Text>
		</>
	);
	if (collapsed && !forceOpen)
		return (
			<Collapsible data-project-group={label.toLowerCase()}>
				<CollapsibleDefaultTrigger>{heading}</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="pt-2">{list}</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		);
	return (
		<section
			aria-labelledby={id}
			className="grid gap-2"
			data-project-group={label.toLowerCase()}
		>
			<Text as="h2" id={id} role="label" weight="medium" className="m-0">
				{heading}
			</Text>
			{list}
		</section>
	);
}

const WHO_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "needs_you", label: "Needs you" },
	{ value: "mine", label: "Mine" },
] as const satisfies readonly { value: ProjectWhoFilter; label: string }[];

const ALL_SECTIONS = "all";

function GoalLinks({
	label,
	items,
}: {
	label: string;
	items: readonly { id: string; title: string; href: string }[];
}) {
	return (
		<div className="grid gap-1">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<dd className="m-0 flex flex-wrap gap-x-3 gap-y-1">
				{items.length
					? items.map((item) => (
							<Link key={item.id} variant="record" href={item.href}>
								{item.title}
							</Link>
						))
					: "None"}
			</dd>
		</div>
	);
}

type GoalDialog =
	| { kind: "create" }
	| { kind: "edit"; goal: Objective }
	| { kind: "delete"; goal: Objective };

function GoalsOverview({
	onRetry,
	retrying,
	goals,
	projects,
	epics,
	pending = false,
	error,
	organizationId,
}: {
	onRetry?: () => unknown;
	retrying?: boolean;
	goals: readonly Objective[];
	projects: readonly ProjectPortfolioEntry[];
	epics: readonly WorkCase[];
	pending?: boolean;
	error?: unknown;
	/** Set for a member who may write goals; it shows create, edit and delete. */
	organizationId?: string;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const [dialog, setDialog] = useState<GoalDialog | null>(null);
	const canManage = Boolean(organizationId);
	// Deleting a goal retires it as failed, so retired goals stay readable here.
	const current = goals.filter((goal) => goal.status !== "failed");
	const retired = goals.filter((goal) => goal.status === "failed");
	const renderGoal = (goal: Objective) => {
		const servingProjects = projects
			.filter((row) => row.project.objectiveId === goal.id)
			.map((row) => ({
				id: row.project.id,
				title: row.project.name,
				href: `/work/projects/${row.project.id}`,
			}));
		const servingEpics = epics
			.filter((epic) => epic.objectiveId === goal.id)
			.map((epic) => ({
				id: epic.id,
				title: epic.title,
				href: `/work/cases/${epic.id}`,
			}));
		const owner =
			directory.get(`${goal.accountableOwnerType}:${goal.accountableOwnerId}`)
				?.name ??
			(goal.accountableOwnerType === "team"
				? goal.accountableOwnerId
				: "Owner name unavailable");
		return (
			<li key={goal.id} className="grid gap-3 py-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<Text as="h3" weight="semibold" className="m-0">
						{goal.title}
					</Text>
					<div className="flex items-center gap-2">
						<Badge variant={goal.status === "active" ? "success" : "outline"}>
							{sentenceCase(goal.status)}
						</Badge>
						{canManage && goal.status !== "failed" ? (
							<>
								<Button
									size="sm"
									variant="outline"
									aria-label={`Edit goal ${goal.title}`}
									onClick={() => setDialog({ kind: "edit", goal })}
								>
									Edit
								</Button>
								<Button
									size="sm"
									variant="outline"
									aria-label={`Delete goal ${goal.title}`}
									onClick={() => setDialog({ kind: "delete", goal })}
								>
									Delete
								</Button>
							</>
						) : null}
					</div>
				</div>
				<Text as="p" className="m-0 whitespace-pre-line">
					{goal.successCriteria?.trim() || "No success statement yet."}
				</Text>
				<dl className="m-0 grid gap-3 sm:grid-cols-3">
					<div>
						<Text as="dt" role="label" tone="secondary">
							Owner
						</Text>
						<dd className="m-0">{owner}</dd>
					</div>
					<GoalLinks label="Projects" items={servingProjects} />
					<GoalLinks label="Work groups" items={servingEpics} />
				</dl>
			</li>
		);
	};
	return (
		<PageSection aria-labelledby="goals-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="goals-title">
						{OS_COPY.work.objectives}
					</SectionTitle>
					<SectionDescription>
						What success means and the projects and work groups serving each
						goal.
					</SectionDescription>
				</SectionHeading>
				{canManage ? (
					<SectionActions>
						<Button size="sm" onClick={() => setDialog({ kind: "create" })}>
							New goal
						</Button>
					</SectionActions>
				) : null}
			</SectionHeader>
			{error ? (
				<LoadError
					title="Goals unavailable"
					error={error}
					onRetry={onRetry}
					retrying={retrying}
				/>
			) : pending ? (
				<LoadingArea label="Loading goals" />
			) : goals.length === 0 ? (
				<WorkEmpty
					title="No goals yet"
					description="Goals describe the success that projects and work groups serve."
				/>
			) : (
				<>
					{current.length ? (
						<Collection
							appearance="inline"
							aria-label={OS_COPY.work.objectives}
						>
							{current.map(renderGoal)}
						</Collection>
					) : (
						<WorkEmpty
							title="No current goals"
							description="Goals describe the success that projects and work groups serve."
						/>
					)}
					{retired.length ? (
						<Collapsible data-goal-group="retired">
							<CollapsibleDefaultTrigger>
								Retired goals ({retired.length})
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<Collection appearance="inline" aria-label="Retired goals">
									{retired.map(renderGoal)}
								</Collection>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
				</>
			)}
			{organizationId && dialog?.kind === "create" ? (
				<GoalFormDialog
					organizationId={organizationId}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{organizationId && dialog?.kind === "edit" ? (
				<GoalFormDialog
					organizationId={organizationId}
					goal={dialog.goal}
					onClose={() => setDialog(null)}
				/>
			) : null}
			{dialog?.kind === "delete" ? (
				<DeleteGoalDialog goal={dialog.goal} onClose={() => setDialog(null)} />
			) : null}
		</PageSection>
	);
}

export function PortfolioApp({
	buckets = OS_COPY.portfolio.defaults,
	isOwner = false,
	canRestore = false,
	lead = "goals",
	goalsOrganizationId,
}: {
	buckets?: readonly PortfolioBucket[];
	isOwner?: boolean;
	/** Owners and admins may restore an archived project. */
	canRestore?: boolean;
	/** The organization when this member may create, edit and delete goals. */
	goalsOrganizationId?: string;
	/** Which list the page is named after and shows first. */
	lead?: "goals" | "projects";
}) {
	const projectsLead = lead === "projects";
	useDocumentTitle(
		projectsLead ? "Projects · Work" : `${OS_COPY.work.objectives} · Work`,
	);
	const currentUserId = useContext(WorkActorOwnerContext);
	const portfolio = useQuery(projectPortfolioQueryOptions());
	const goals = useInfiniteQuery(goalListQueryOptions());
	const goalEpics = useInfiniteQuery(goalEpicListQueryOptions());
	useEffect(() => {
		if (goals.hasNextPage && !goals.isFetchingNextPage && !goals.isError)
			void goals.fetchNextPage();
	}, [
		goals.hasNextPage,
		goals.isFetchingNextPage,
		goals.isError,
		goals.fetchNextPage,
	]);
	useEffect(() => {
		if (
			goalEpics.hasNextPage &&
			!goalEpics.isFetchingNextPage &&
			!goalEpics.isError
		)
			void goalEpics.fetchNextPage();
	}, [
		goalEpics.hasNextPage,
		goalEpics.isFetchingNextPage,
		goalEpics.isError,
		goalEpics.fetchNextPage,
	]);
	const inbox = useQuery({
		...workNeedsYouInteractionsQueryOptions(),
		refetchOnWindowFocus: false,
	});
	const [query, setQuery] = useState("");
	const [who, setWho] = useState<ProjectWhoFilter>("all");
	const [section, setSection] = useState<string>(ALL_SECTIONS);
	const entries = useMemo(
		() =>
			projectListEntries(
				portfolio.data?.data ?? [],
				buckets,
				(inbox.data?.data ?? []).filter((row) => row.effectiveState === "open"),
			),
		[portfolio.data, inbox.data, buckets],
	);
	const sections = useMemo(
		() => usedSections(entries, buckets),
		[entries, buckets],
	);
	const filter: ProjectListFilter = {
		query,
		who,
		section: section === ALL_SECTIONS ? null : section,
	};
	const visible = filterProjects(entries, filter, currentUserId);
	const groups = groupProjectsByStatus(visible);
	const filtering = Boolean(query.trim()) || who !== "all" || filter.section;
	const active = entries.filter((entry) => entry.project.status === "active");
	const projectCount = portfolio.data
		? `All ${counted(entries.length, "project")} in this organization, ${active.length} active.`
		: "Every project in this organization.";
	const goalsOverview = (
		<GoalsOverview
			organizationId={goalsOrganizationId}
			goals={goals.data?.pages.flatMap((page) => page.data) ?? []}
			projects={portfolio.data?.data ?? []}
			epics={goalEpics.data?.pages.flatMap((page) => page.data) ?? []}
			pending={Boolean(
				goals.isPending ||
				goalEpics.isPending ||
				portfolio.isPending ||
				goals.hasNextPage ||
				goalEpics.hasNextPage,
			)}
			error={goals.error ?? goalEpics.error}
			onRetry={() =>
				Promise.all([
					...(goals.isError ? [goals.refetch({ cancelRefetch: false })] : []),
					...(goalEpics.isError
						? [goalEpics.refetch({ cancelRefetch: false })]
						: []),
				])
			}
			retrying={goals.isFetching || goalEpics.isFetching}
		/>
	);
	return (
		<div className="grid min-w-0 gap-8">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						{projectsLead ? "Projects" : OS_COPY.work.objectives}
					</SectionTitle>
					<SectionDescription>
						{projectsLead
							? projectCount
							: "Every goal in this organization and the work serving it."}
					</SectionDescription>
				</SectionHeading>
				{isOwner ? (
					<SectionActions>
						<Link
							variant="section"
							href="/admin/organization#organization-portfolio"
							className={PHONE_INLINE_LINK}
						>
							Edit sections
						</Link>
					</SectionActions>
				) : null}
			</SectionHeader>
			{!projectsLead && goalsOverview}
			{!projectsLead && (
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="projects-title">Projects</SectionTitle>
						<SectionDescription>{projectCount}</SectionDescription>
					</SectionHeading>
				</SectionHeader>
			)}
			{portfolio.isPending ? (
				<LoadingArea className="h-64" label="Loading projects" />
			) : portfolio.isError ? (
				<LoadError
					title="Projects unavailable"
					error={portfolio.error}
					onRetry={() => portfolio.refetch({ cancelRefetch: false })}
					retrying={portfolio.isFetching}
				/>
			) : entries.length === 0 ? (
				<WorkEmpty
					title="No projects yet"
					description="A project groups related tasks. Ask a tedi to start one."
				/>
			) : (
				<div className="grid gap-6">
					<div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
						<Toolbar
							aria-label="Filter projects"
							className="flex w-full min-w-0 flex-1"
						>
							<Toolbar.InputGroup
								aria-label="Search projects"
								className="min-w-36 flex-1"
							>
								<Toolbar.InputGroup.Addon>
									<MagnifyingGlassIcon size={14} aria-hidden="true" />
								</Toolbar.InputGroup.Addon>
								<Toolbar.InputGroup.Input
									type="search"
									aria-label="Search projects"
									placeholder="Search projects"
									value={query}
									onChange={(event) => setQuery(event.target.value)}
								/>
							</Toolbar.InputGroup>
							{sections.length ? (
								<Select
									value={section}
									onValueChange={(value) => setSection(String(value))}
								>
									<SelectTrigger
										variant="toolbar"
										aria-label="Section"
										className="shrink-0"
									>
										<SelectValue>
											{(value: string) =>
												value === ALL_SECTIONS
													? "All sections"
													: (sections.find((item) => item.key === value)
															?.label ?? "All sections")
											}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value={ALL_SECTIONS}>All sections</SelectItem>
										{sections.map((item) => (
											<SelectItem key={item.key} value={item.key}>
												{item.label} ({item.count})
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							) : null}
						</Toolbar>
						<SegmentedControl
							ariaLabel="Show"
							value={who}
							onValueChange={setWho}
							options={WHO_OPTIONS}
						/>
					</div>
					{groups.length ? (
						groups.map((group) => (
							<ProjectStatusGroup
								key={group.status}
								label={group.label}
								collapsed={group.collapsed}
								entries={group.entries}
								forceOpen={Boolean(filtering)}
								canRestore={canRestore}
							/>
						))
					) : (
						<WorkEmpty
							title="No projects match"
							description="Try another search, or show all projects."
						/>
					)}
				</div>
			)}
			{projectsLead && goalsOverview}
			<FactoryScoreboard canManage={canRestore} />
		</div>
	);
}
