import {
	BookOpenText,
	CaretRight,
	FlowArrow,
	FolderOpen,
	UploadSimple,
} from "@phosphor-icons/react";
// schemas/cognitive is not in the api-contract export map; the cognitive
// contract re-exports these types on an exported path.
import type {
	SkillEntry,
	SkillLifecycleState,
	SkillSchedule,
} from "@tedix/api-contract/schemas/cognitive";
import type {
	WorkflowDefinition,
	WorkflowDefinitionDriftStatus,
	WorkflowDefinitionHealth,
	WorkflowDefinitionHealthStatus,
} from "@tedix/api-contract/contracts/workflows";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import { getOsSurface } from "@/lib/os-navigation";
import type { ComponentType, ReactNode } from "react";
import { useMemo, useState } from "react";
import { Button } from "@/components/kumo/button";
import { SkillBundleImportDialog } from "@/components/skill-bundle-import-dialog";
import {
	SKILL_LOW_QUALITY_ENTRY,
	WorkspaceAppRenderer,
} from "@/components/workspace-app-renderer";
import { SkillPortfolioBalance } from "@/components/skill-portfolio-balance";
import { SkillPromotionCandidates } from "@/components/skill-promotion-candidates";
import { SkillToolCoverage } from "@/components/skill-tool-coverage";
import { SkillDuplicateDialog } from "@/components/skill-duplicate-dialog";
import { osApi } from "@/lib/api";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { SearchInput } from "@/components/kumo/search-input";
import { Pagination } from "@/components/kumo/pagination";
import { KumoTabs } from "@/components/kumo/tabs";
import { KumoSelect } from "@/components/kumo/select";
import { ArchiveUnusedSkillDrafts } from "@/components/archive-unused-skill-drafts";
import {
	ArchiveSelectedSkills,
	ArchiveSkillsDialog,
} from "@/components/archive-selected-skills";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Meter } from "@/components/kumo/meter";
import { type CardRunLinkProps, RunLinkChip } from "@/components/chat-cards";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Collection, PageSection } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { ListEmpty, ListState } from "@/components/list-state";
import { SkillChip, type ChipTone } from "@/components/skill-chip";
import { useSkillsWebMcpTools } from "@/components/skills-webmcp-tools";
import { Text } from "@/components/kumo/text";
import { TriggersPanel } from "@/components/triggers-panel";
import {
	useOsFormattingPreferences,
	formatCount,
	formatPercent,
	humanize,
	osLocale,
	osTimeZone,
	sentenceCase,
} from "@/lib/format";
import { scheduleInWords } from "@/lib/skill-schedule-words";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	SKILL_SCHEDULES_LIMIT,
	skillCatalogQueryOptions,
	skillPromotionRequestsQueryOptions,
	skillSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	workflowDefinitionsQueryOptions,
} from "@/lib/query-options/skills";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import { workHref } from "@/lib/work-home-search";
import {
	SKILL_CATALOG_VIEWS,
	SKILL_GROUPINGS,
	SKILLS_PAGE_SIZE,
	SKILLS_SECTIONS,
	skillsSearchSchema,
	type SkillsSearch,
} from "@/lib/skills-search";

const CATALOG_VIEW_LABELS: Record<SkillsSearch["catalogView"], string> = {
	reusable: "Reusable skills",
	lessons: "Learned lessons",
	scripts: "One-off scripts",
};

type SkillListFilter = "current" | "archived" | "low-quality";
const SKILL_LIST_FILTER_OPTIONS: readonly SkillListFilter[] = [
	"current",
	"archived",
	"low-quality",
];
const SKILL_LIST_FILTER_LABELS: Record<SkillListFilter, string> = {
	current: "Current skills",
	archived: "Including archived",
	"low-quality": "Low quality",
};
const SKILL_GROUPING_LABELS: Record<SkillsSearch["groupBy"], string> = {
	none: "No grouping",
	folder: "Group by folder",
};

function skillCatalogTitle(title: string, view: SkillsSearch["catalogView"]) {
	if (view === "scripts" && /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(title))
		return sentenceCase(title.replaceAll("-", " "));
	if (view !== "lessons" || title.length <= 64) return title;
	const firstClause = title.split(/[;:]/, 1)[0] ?? title;
	if (firstClause.length <= 64) return firstClause;
	return `${title.slice(0, 64).replace(/\s+\S*$/, "")}…`;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

function lifecycleTone(
	state: SkillLifecycleState | null | undefined,
): ChipTone {
	switch (state) {
		case "active":
			return "active";
		case "proven":
		case "crystallized":
			return "done";
		case "stale":
			return "warn";
		case "archived":
			return "blocked";
		default:
			// draft, plus legacy rows with no lifecycle yet.
			return "neutral";
	}
}

/**
 * Executable = the skill backs a `dynamic_skill` workflow definition. The
 * summary catalog listing nulls `files`, so `scripts/workflow.ts` presence
 * cannot be read there — the honest source is the workflow-definition
 * catalog, which projects exactly those skills as `dynamic_skill`.
 */
function executableSkillIds(
	definitions: readonly WorkflowDefinition[],
): Set<string> {
	const ids = new Set<string>();
	for (const definition of definitions) {
		if (definition.kind === "dynamic_skill") ids.add(definition.skillId);
	}
	return ids;
}

function skillOwnerLabel(
	skill: Pick<SkillEntry, "tediId">,
	tediNames: Record<string, string> = {},
): string {
	if (!skill.tediId) return "Shared with everyone";
	return tediNames[skill.tediId] ?? "a tedi";
}

/** Usage evidence from the catalog counters — honest "no runs" over a fake 0%. */
export function evidenceLabel(
	skill: Pick<SkillEntry, "successCount" | "failureCount">,
): string {
	const total = skill.successCount + skill.failureCount;
	if (total === 0) return "no recorded uses";
	const parts = [
		`${formatCount(skill.successCount)} ${
			skill.successCount === 1 ? "success" : "successes"
		}`,
	];
	if (skill.failureCount > 0) {
		parts.push(
			`${formatCount(skill.failureCount)} ${
				skill.failureCount === 1 ? "failure" : "failures"
			}`,
		);
	}
	return parts.join(" · ");
}

function healthTone(status: WorkflowDefinitionHealthStatus): ChipTone {
	switch (status) {
		case "healthy":
			return "done";
		case "active":
			return "active";
		case "attention":
			return "warn";
		case "degraded":
			return "blocked";
		default:
			// dormant and unknown are neutral facts, not alarms.
			return "neutral";
	}
}

/** Missing history is explicitly not failure — `unobserved` stays neutral. */
function driftTone(status: WorkflowDefinitionDriftStatus): ChipTone {
	switch (status) {
		case "in_sync":
			return "done";
		case "unobserved":
		case "not_applicable":
			return "neutral";
		case "missing_execution_surface":
			return "blocked";
		default:
			// unexecuted_revision, unknown_revision, revision_mismatch
			return "warn";
	}
}

function workflowMetaLabel(
	definition: WorkflowDefinition,
	tediNames: Record<string, string> = {},
): string {
	if (definition.kind === "static_platform") {
		return `${humanize(definition.workflowType)} · ${definition.binding}`;
	}
	const owner = definition.tediId
		? (tediNames[definition.tediId] ?? "a tedi")
		: "Shared with everyone";
	return `${definition.skillSlug ?? definition.skillId} · rev ${
		definition.skillRevision
	} · ${owner}`;
}

/** What a workflow row shows by default: who owns it, not its internal ids. */
export function workflowSummaryLabel(
	definition: WorkflowDefinition,
	tediNames: Record<string, string> = {},
): string {
	if (definition.kind === "static_platform") {
		return humanize(definition.workflowType);
	}
	return definition.tediId
		? (tediNames[definition.tediId] ?? "a tedi")
		: "Shared with everyone";
}

/** Internal identity of a skill row (slug, revision, pace layer), kept for its tooltip. */
function skillDetailLabel(skill: SkillEntry): string {
	const parts = [
		`${skill.slug ?? skill.id.slice(0, 8)} · rev ${skill.revision}`,
	];
	if (skill.paceLayer) parts.push(`${humanize(skill.paceLayer)} layer`);
	return parts.join(" · ");
}

/**
 * One chip summarizing a workflow's manifest-owned schedules: enabled beats
 * disabled, and a lastError/budget block on an enabled schedule warns.
 */
function scheduleSummary(
	schedules: readonly SkillSchedule[],
	options: { timeZone?: string; locale?: string } = {},
): { tone: ChipTone; label: string } | null {
	if (schedules.length === 0) return null;
	const enabled = schedules.filter((schedule) => schedule.enabled);
	if (enabled.length === 0) {
		return {
			tone: "neutral",
			label:
				schedules.length === 1
					? "schedule off"
					: `${schedules.length} schedules off`,
		};
	}
	const failing = enabled.some(
		(schedule) =>
			schedule.lastError != null || schedule.lastBudgetBlockedAt != null,
	);
	const first = enabled[0];
	// The stored expression stays out of the chip; the cadence reads in words.
	const cadence = first
		? scheduleInWords(first.cron, options.timeZone ?? "UTC", {
				locale: options.locale ?? "en-US",
			}).text
		: null;
	const label =
		enabled.length === 1 && first
			? `scheduled${cadence ? ` · ${cadence}` : ""}`
			: `${enabled.length} schedules`;
	return { tone: failing ? "warn" : "active", label };
}

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

type SkillListHandlers = {
	executableIds: ReadonlySet<string>;
	/** False until the automation catalog loads; kinds stay blank until then. */
	executableResolved: boolean;
	tediNames: Record<string, string>;
	catalogView: SkillsSearch["catalogView"];
	canRun: boolean;
	/** Offered to people who may create skills. */
	onCopy?: (skill: SkillEntry) => void;
	/** Offered to owners and admins. */
	onArchive?: (skill: SkillEntry) => void;
	onRestore?: (skill: SkillEntry) => void;
	restoringId: string | null;
};

function skillExecutable(
	skill: SkillEntry,
	handlers: SkillListHandlers,
): boolean | undefined {
	return handlers.executableResolved
		? handlers.executableIds.has(skill.id)
		: undefined;
}

function skillKindLabel(executable: boolean | undefined): string | null {
	if (executable === undefined) return null;
	return executable ? "Script" : "Instructions";
}

/** Share of recorded uses that succeeded, or null when none are recorded. */
export function skillSuccessRate(
	skill: Pick<SkillEntry, "successCount" | "failureCount">,
): number | null {
	const total = skill.successCount + skill.failureCount;
	return total === 0 ? null : skill.successCount / total;
}

function SkillSuccessRate({ skill }: { skill: SkillEntry }) {
	const rate = skillSuccessRate(skill);
	if (rate === null)
		return (
			<Text as="span" role="label" tone="secondary">
				No runs yet
			</Text>
		);
	return (
		<span
			className="flex min-w-0 items-center gap-2"
			title={evidenceLabel(skill)}
		>
			<Meter
				label={`Success rate of ${skill.title}`}
				hideLabel
				value={Math.round(rate * 100)}
				className="w-16 shrink-0"
			/>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatPercent(rate)}
			</Text>
		</span>
	);
}

function SkillLastUsed({ skill }: { skill: SkillEntry }) {
	if (!skill.lastUsedAt) return <>Never</>;
	return (
		<time dateTime={skill.lastUsedAt} title={absoluteTime(skill.lastUsedAt)}>
			{relativeTime(skill.lastUsedAt)}
		</time>
	);
}

function SkillStatusChip({ skill }: { skill: SkillEntry }) {
	if (!skill.lifecycleState) return null;
	return (
		<SkillChip tone={lifecycleTone(skill.lifecycleState)}>
			{sentenceCase(skill.lifecycleState)}
		</SkillChip>
	);
}

function SkillRowActions({
	skill,
	handlers,
}: {
	skill: SkillEntry;
	handlers: SkillListHandlers;
}) {
	const params = { skillId: skill.id };
	const archived = skill.lifecycleState === "archived";
	const canArchive = !archived && handlers.onArchive;
	const canRestore = archived && handlers.onRestore;
	return (
		<>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/skills/$skillId" params={params} />}
			>
				Open
			</DropdownMenuLinkItem>
			{skillExecutable(skill, handlers) && handlers.canRun && !archived ? (
				<DropdownMenuLinkItem
					render={
						<OsRouterLink
							to="/skills/$skillId"
							params={params}
							search={{ run: true }}
						/>
					}
				>
					Run
				</DropdownMenuLinkItem>
			) : null}
			{handlers.onCopy ? (
				<DropdownMenuItem onClick={() => handlers.onCopy?.(skill)}>
					Copy
				</DropdownMenuItem>
			) : null}
			{canArchive || canRestore ? <DropdownMenuSeparator /> : null}
			{canArchive ? (
				<DropdownMenuItem
					variant="destructive"
					onClick={() => handlers.onArchive?.(skill)}
				>
					Archive
				</DropdownMenuItem>
			) : null}
			{canRestore ? (
				<DropdownMenuItem
					disabled={handlers.restoringId === skill.id}
					onClick={() => handlers.onRestore?.(skill)}
				>
					{handlers.restoringId === skill.id ? "Restoring…" : "Restore"}
				</DropdownMenuItem>
			) : null}
		</>
	);
}

function skillColumns(handlers: SkillListHandlers): TableColumn<SkillEntry>[] {
	return [
		{
			header: "Name",
			cellClassName: "whitespace-normal",
			accessor: (skill) => {
				const blurb = skill.summary ?? skill.description;
				return (
					<span className="grid min-w-0 gap-0.5">
						<Link
							href={`/skills/${skill.id}`}
							title={skillDetailLabel(skill)}
							className="min-w-0 truncate font-medium text-kumo-strong"
						>
							{skillCatalogTitle(skill.title, handlers.catalogView)}
						</Link>
						{blurb ? (
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="line-clamp-1 max-w-md break-words"
								title={blurb}
							>
								{blurb}
							</Text>
						) : null}
					</span>
				);
			},
		},
		{
			header: "Kind",
			width: "8rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) =>
				skillKindLabel(skillExecutable(skill, handlers)) ?? "",
		},
		{
			header: "Owner",
			width: "10rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) => skillOwnerLabel(skill, handlers.tediNames),
		},
		{
			header: "Success rate",
			width: "9.5rem",
			accessor: (skill) => <SkillSuccessRate skill={skill} />,
		},
		{
			header: "Last used",
			width: "8.5rem",
			cellClassName: "text-kumo-subtle",
			accessor: (skill) => <SkillLastUsed skill={skill} />,
		},
		{
			header: "Status",
			width: "8rem",
			accessor: (skill) => <SkillStatusChip skill={skill} />,
		},
	];
}

/** One skill on phones: the same name, facts, status and '⋯' menu as the table. */
function SkillCollectionRow({
	skill,
	selectRow,
	handlers,
}: {
	skill: SkillEntry;
	selectRow: ReactNode;
	handlers: SkillListHandlers;
}) {
	useOsFormattingPreferences();
	const kind = skillKindLabel(skillExecutable(skill, handlers));
	const rate = skillSuccessRate(skill);
	return (
		<li className="flex min-w-0 items-center">
			{selectRow ? (
				<span className="flex shrink-0 ps-3">{selectRow}</span>
			) : null}
			<Link
				variant="collection"
				href={`/skills/${skill.id}`}
				title={skillDetailLabel(skill)}
				className="flex min-h-16 w-full min-w-0 flex-1 items-start gap-3! py-3 ps-4 pe-2"
			>
				<span className="grid min-w-0 flex-1 gap-1">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="min-w-0 truncate"
						>
							{skillCatalogTitle(skill.title, handlers.catalogView)}
						</Text>
						<SkillStatusChip skill={skill} />
					</span>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="wrap-anywhere"
						data-row-summary
					>
						{kind ? `${kind} · ` : null}
						{skillOwnerLabel(skill, handlers.tediNames)} ·{" "}
						{rate === null ? "no runs yet" : `${formatPercent(rate)} succeeded`}
						{" · last used "}
						<SkillLastUsed skill={skill} />
					</Text>
				</span>
			</Link>
			<span className="shrink-0 pe-2">
				<RowActionsMenu label={`Actions for ${skill.title}`}>
					<SkillRowActions skill={skill} handlers={handlers} />
				</RowActionsMenu>
			</span>
		</li>
	);
}

/**
 * Flow drafts whose authors asked owners to keep them (flow.promote). Only
 * people who can decide approvals get rows; the decision itself happens in
 * Work › Needs you.
 */
export function SkillPromotionRequests() {
	useOsFormattingPreferences();
	const requests = useQuery({
		...skillPromotionRequestsQueryOptions(),
		staleTime: 60_000,
	});
	const rows = (requests.data?.data ?? []).filter(
		(request) => request.actionType === "skill_draft_promotion",
	);
	if (rows.length === 0) return null;
	return (
		<section aria-labelledby="skill-promotion-requests" className="grid gap-2">
			<Text as="h2" role="section" id="skill-promotion-requests">
				Waiting for your review
			</Text>
			<Collection>
				{rows.map((request) => {
					const payload = request.payload ?? {};
					const runs =
						typeof payload.completedRuns === "number"
							? payload.completedRuns
							: null;
					return (
						<li key={request.id} className="min-w-0">
							<Link
								variant="collection"
								href={workHref({
									tab: "needs-you",
									type: "approvals",
									approval: request.id,
								})}
								className="flex min-h-16 w-full min-w-0 items-start gap-3! px-4 py-3"
							>
								<IconFrame aria-hidden>
									<FlowArrow size={18} />
								</IconFrame>
								<span className="grid min-w-0 flex-1 gap-1">
									<span className="flex min-w-0 items-center gap-2">
										<Text
											as="strong"
											role="body"
											weight="medium"
											className="min-w-0 truncate"
										>
											Keep a flow draft as a skill
										</Text>
										<SkillChip tone="warn">Pending</SkillChip>
									</span>
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="max-sm:wrap-anywhere"
									>
										{request.description}
									</Text>
									<Text as="span" role="label" tone="secondary">
										{runs !== null
											? `${formatCount(runs)} completed runs · `
											: null}
										asked{" "}
										<time
											dateTime={request.createdAt}
											title={absoluteTime(request.createdAt)}
										>
											{relativeTime(request.createdAt)}
										</time>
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
				})}
			</Collection>
		</section>
	);
}

function SkillsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<BookOpenText size={20} />
				</EmptyMedia>
				<EmptyTitle>No skills yet</EmptyTitle>
				<EmptyDescription>
					Skills are recorded by tedis as they learn, or authored through the
					Skill Workshop — both appear here.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

function SkillTable({
	entries,
	handlers,
	selectable,
	label,
}: {
	entries: SkillEntry[];
	handlers: SkillListHandlers;
	/** Owners and admins can tick rows to archive them together. */
	selectable: boolean;
	label: string;
}) {
	return (
		<DataTable
			data={entries}
			columns={skillColumns(handlers)}
			rowKey={(skill) => skill.id}
			scrollLabel={label}
			rowActions={(skill) => (
				<SkillRowActions skill={skill} handlers={handlers} />
			)}
			rowActionsLabel={(skill) => `Actions for ${skill.title}`}
			selection={
				selectable
					? {
							getRowId: (skill) => skill.id,
							rowLabel: (skill) => skill.title,
							actions: (rows) => (
								<ArchiveSelectedSkills
									selected={
										new Map(
											rows
												.filter((skill) => skill.lifecycleState !== "archived")
												.map((skill) => [skill.id, skill.title]),
										)
									}
									onDone={() => undefined}
								/>
							),
						}
					: undefined
			}
			collectionItem={(skill, _index, selectRow) => (
				<SkillCollectionRow
					skill={skill}
					selectRow={selectRow}
					handlers={handlers}
				/>
			)}
			collectionLabel={label}
		/>
	);
}

type SkillFolderGroup = { path: string | null; skills: SkillEntry[] };

/**
 * Group the current page by folder. Folder paths are presentation metadata
 * only; the skill slug remains untouched. Skills outside a folder come last.
 */
export function groupSkillsByFolder(
	entries: readonly SkillEntry[],
): SkillFolderGroup[] {
	const groups = new Map<string | null, SkillEntry[]>();
	for (const skill of entries) {
		const path = skill.folderPath || null;
		const group = groups.get(path);
		if (group) group.push(skill);
		else groups.set(path, [skill]);
	}
	return [...groups.entries()]
		.map(([path, skills]) => ({ path, skills }))
		.sort((left, right) => {
			if (left.path === right.path) return 0;
			if (left.path === null) return 1;
			if (right.path === null) return -1;
			return left.path.localeCompare(right.path);
		});
}

function folderLabel(path: string | null): string {
	if (!path) return "Not in a folder";
	return path
		.split("/")
		.map((segment) => humanize(segment))
		.join(" / ");
}

function SkillFolderGroups({
	entries,
	handlers,
	selectable,
}: {
	entries: readonly SkillEntry[];
	handlers: SkillListHandlers;
	selectable: boolean;
}) {
	const groups = useMemo(() => groupSkillsByFolder(entries), [entries]);
	return (
		<div className="grid min-w-0 gap-tedix-section">
			{groups.map((group) => {
				const label = folderLabel(group.path);
				return (
					<section
						key={group.path ?? ""}
						aria-label={label}
						data-folder-path={group.path ?? undefined}
						className="grid min-w-0 gap-2"
					>
						<Text
							as="h2"
							role="label"
							weight="medium"
							className="flex items-center gap-2"
						>
							<FolderOpen size={16} aria-hidden className="shrink-0" />
							<span className="min-w-0 wrap-anywhere">{label}</span>
							<span className="text-kumo-subtle tabular-nums">
								{formatCount(group.skills.length)}
							</span>
						</Text>
						<SkillTable
							entries={group.skills}
							handlers={handlers}
							selectable={selectable}
							label={`Skills in ${label}`}
						/>
					</section>
				);
			})}
		</div>
	);
}

function WorkflowRow({
	definition,
	health,
	schedules = [],
	tediNames = {},
	LinkComponent,
}: {
	definition: WorkflowDefinition;
	/** undefined = the health read has not resolved; render no health chips. */
	health?: WorkflowDefinitionHealth;
	schedules?: readonly SkillSchedule[];
	tediNames?: Record<string, string>;
	LinkComponent?: ComponentType<CardRunLinkProps>;
}) {
	useOsFormattingPreferences();
	const schedule = scheduleSummary(schedules, {
		timeZone: osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
		locale: osLocale(),
	});
	const latestRun = health?.latestRun ?? null;
	const latestRunAt = latestRun?.completedAt ?? latestRun?.startedAt ?? null;
	return (
		<li className="flex min-h-16 min-w-0 items-start gap-3 px-4 py-3">
			<IconFrame>
				<FlowArrow size={18} />
			</IconFrame>
			<span className="grid min-w-0 gap-1">
				<span className="flex flex-wrap items-center gap-2">
					<Text
						as="strong"
						role="body"
						weight="medium"
						className="min-w-0 truncate"
					>
						{definition.title}
					</Text>
					<SkillChip tone="neutral">
						{definition.kind === "static_platform"
							? "Tedix platform job"
							: "Skill"}
					</SkillChip>
					{health ? (
						<SkillChip tone={healthTone(health.healthStatus)}>
							{sentenceCase(health.healthStatus)}
						</SkillChip>
					) : null}
					{health && health.driftStatus !== "not_applicable" ? (
						<SkillChip tone={driftTone(health.driftStatus)}>
							{sentenceCase(health.driftStatus)}
						</SkillChip>
					) : null}
					{schedule ? (
						<SkillChip tone={schedule.tone}>
							{sentenceCase(schedule.label)}
						</SkillChip>
					) : null}
				</span>
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="flex flex-wrap items-center gap-2"
				>
					<span
						className="min-w-0 truncate"
						title={workflowMetaLabel(definition, tediNames)}
					>
						{workflowSummaryLabel(definition, tediNames)}
						{definition.triggers.length > 0
							? ` · ${definition.triggers.length} ${
									definition.triggers.length === 1 ? "trigger" : "triggers"
								}`
							: ""}
						{latestRun ? (
							<>
								{" · last run "}
								{humanize(latestRun.status)}
								{latestRunAt ? (
									<>
										{" "}
										<time
											dateTime={latestRunAt}
											title={absoluteTime(latestRunAt)}
										>
											{relativeTime(latestRunAt)}
										</time>
									</>
								) : null}
							</>
						) : null}
					</span>
					{/* Run history lives on Activity — skill runs are the runs that
					    inspect there, so only dynamic_skill evidence links. */}
					{latestRun && definition.kind === "dynamic_skill" ? (
						<RunLinkChip runId={latestRun.id} LinkComponent={LinkComponent} />
					) : null}
				</Text>
				{definition.description ? (
					<Text as="span" role="label" tone="secondary" className="truncate">
						{definition.description}
					</Text>
				) : null}
			</span>
		</li>
	);
}

function WorkflowsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<FlowArrow size={20} />
				</EmptyMedia>
				<EmptyTitle>No automations yet</EmptyTitle>
				<EmptyDescription>
					A skill becomes an automation when a tedi adds a script to it. Its
					runs appear in Activity.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function SkillsPage({
	search = skillsSearchSchema.parse({}),
	onSearchChange = () => undefined,
}: {
	search?: SkillsSearch;
	onSearchChange?: (patch: Partial<SkillsSearch>) => void;
}) {
	useOsFormattingPreferences();
	const surface = getOsSurface("skills");
	const canManage = useCanManageTedis();
	const context = useOsOperationalContext().data;
	const role = context?.authority.role;
	const canRestore = role === "owner" || role === "admin";
	const sections = SKILLS_SECTIONS.filter(
		({ id }) => id !== "coverage" || canRestore,
	);
	const section = sections.some(({ id }) => id === search.section)
		? search.section
		: "skills";
	const lowQuality =
		section === "skills" && search.filter === "low-quality" && canManage;
	const listFilter: SkillListFilter = lowQuality
		? "low-quality"
		: search.showArchived
			? "archived"
			: "current";
	const queryClient = useQueryClient();
	const restore = useMutation({
		mutationFn: (skill: SkillEntry) => osApi.skills.restore({ id: skill.id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
	});
	const [archiving, setArchiving] = useState<SkillEntry | null>(null);
	const [showImport, setShowImport] = useState(false);
	const [duplicating, setDuplicating] = useState<SkillEntry | null>(null);
	useSkillsWebMcpTools();
	const input = {
		limit: SKILLS_PAGE_SIZE,
		offset: (search.page - 1) * SKILLS_PAGE_SIZE,
		query: search.q.trim() || undefined,
	};

	const skills = useQuery({
		...skillCatalogQueryOptions({
			...input,
			excludeArchived: !search.showArchived,
			excludeImprovements: true,
			catalogView: search.catalogView,
		}),
		enabled: section === "skills" && !lowQuality,
	});
	const archived = useQuery({
		...skillCatalogQueryOptions({
			limit: 0,
			offset: 0,
			query: input.query,
			lifecycleState: "archived",
			excludeImprovements: true,
			catalogView: search.catalogView,
		}),
		enabled: section === "skills" && !lowQuality,
	});
	const linkageDefinitions = useQuery({
		...workflowDefinitionsQueryOptions({
			limit: 200,
			excludeImprovements: true,
		}),
		enabled: section === "skills",
	});
	const definitions = useQuery({
		...workflowDefinitionsQueryOptions({
			...input,
			excludeImprovements: true,
		}),
		enabled: section === "workflows",
	});
	const health = useQuery({
		...workflowDefinitionHealthQueryOptions({
			...input,
			excludeImprovements: true,
		}),
		enabled: section === "workflows",
		staleTime: 60_000,
	});
	const schedules = useQuery({
		// Schedule state enriches the displayed definitions and therefore must
		// not inherit the independent definition page offset.
		...skillSchedulesQueryOptions(SKILL_SCHEDULES_LIMIT),
		enabled: section === "workflows",
		staleTime: 60_000,
	});
	const tediNames = useTediNames();

	const executableIds = useMemo(
		() => executableSkillIds(linkageDefinitions.data?.definitions ?? []),
		[linkageDefinitions.data],
	);
	const healthById = useMemo(() => {
		const map: Record<string, WorkflowDefinitionHealth> = {};
		for (const entry of health.data?.health ?? [])
			map[entry.definitionId] = entry;
		return map;
	}, [health.data]);
	const schedulesBySkillId = useMemo(() => {
		const map: Record<string, SkillSchedule[]> = {};
		for (const schedule of schedules.data?.schedules ?? []) {
			(map[schedule.skillId] ??= []).push(schedule);
		}
		return map;
	}, [schedules.data]);

	const skillEntries = skills.data?.entries ?? [];
	const listHandlers: SkillListHandlers = {
		executableIds,
		executableResolved: Boolean(linkageDefinitions.data),
		tediNames,
		catalogView: search.catalogView,
		canRun: canManage,
		onCopy: canManage ? setDuplicating : undefined,
		onArchive: canRestore ? setArchiving : undefined,
		onRestore: canRestore
			? (skill: SkillEntry) => restore.mutate(skill)
			: undefined,
		restoringId: restore.isPending ? restore.variables.id : null,
	};
	const workflowDefinitions = definitions.data?.definitions ?? [];
	const searchLabel = `Search ${section}`;
	const resultCount =
		section === "skills"
			? skills.data?.total
			: section === "workflows"
				? definitions.data?.counts.total
				: undefined;

	return (
		<PageShell
			width="xl"
			title={surface.label}
			description="Reusable instructions and scheduled automations your tedis can run."
			actions={
				canManage && section === "skills" ? (
					<>
						<Button variant="outline" onClick={() => setShowImport(true)}>
							<UploadSimple size={14} /> Import bundle
						</Button>
						<ArchiveUnusedSkillDrafts
							onArchived={() => onSearchChange({ page: 1 })}
						/>
					</>
				) : null
			}
			tabs={
				<KumoTabs
					aria-label="Skills sections"
					value={section}
					onValueChange={(section) =>
						onSearchChange({
							section: section as SkillsSearch["section"],
							page: 1,
						})
					}
					tabs={sections.map(({ id, label }) => ({ value: id, label }))}
				/>
			}
		>
			{section === "skills" && !lowQuality ? <SkillPortfolioBalance /> : null}
			<ListLayout
				toolbarProps={{
					className:
						"flex-row flex-wrap items-center justify-between lg:flex-wrap",
				}}
				toolbar={
					section === "coverage" ? undefined : (
						<>
							{lowQuality ? null : (
								<SearchInput
									aria-label={searchLabel}
									placeholder={`Search ${section} by name or purpose…`}
									containerClassName="w-full sm:w-md"
									value={search.q}
									onChange={(event) =>
										onSearchChange({ q: event.target.value, page: 1 })
									}
									trailing={
										resultCount == null ? undefined : (
											<span
												aria-label={`${resultCount} results`}
												className="whitespace-nowrap text-kumo-subtle type-tedix-label"
											>
												{formatCount(resultCount)} results
											</span>
										)
									}
								/>
							)}
							{section === "skills" ? (
								<span className="flex flex-wrap items-center gap-2">
									{lowQuality ? null : (
										<KumoSelect
											aria-label="Skill type"
											className="max-w-52"
											value={search.catalogView}
											renderValue={(view) => CATALOG_VIEW_LABELS[view]}
											onValueChange={(catalogView) => {
												if (catalogView)
													onSearchChange({ catalogView, page: 1 });
											}}
										>
											{SKILL_CATALOG_VIEWS.map((view) => (
												<KumoSelect.Option key={view} value={view}>
													{CATALOG_VIEW_LABELS[view]}
												</KumoSelect.Option>
											))}
										</KumoSelect>
									)}
									<KumoSelect
										aria-label="Show"
										className="max-w-56"
										value={listFilter}
										renderValue={(filter) =>
											filter === "archived" && archived.data
												? `${SKILL_LIST_FILTER_LABELS.archived} (${formatCount(archived.data.total)})`
												: SKILL_LIST_FILTER_LABELS[filter]
										}
										onValueChange={(filter) => {
											if (!filter) return;
											onSearchChange({
												filter:
													filter === "low-quality" ? "low-quality" : "all",
												showArchived: filter === "archived",
												page: 1,
											});
										}}
									>
										{SKILL_LIST_FILTER_OPTIONS.filter(
											(filter) => filter !== "low-quality" || canManage,
										).map((filter) => (
											<KumoSelect.Option key={filter} value={filter}>
												{SKILL_LIST_FILTER_LABELS[filter]}
											</KumoSelect.Option>
										))}
									</KumoSelect>
									{lowQuality ? null : (
										<KumoSelect
											aria-label="Group by"
											className="max-w-48"
											value={search.groupBy}
											renderValue={(groupBy) => SKILL_GROUPING_LABELS[groupBy]}
											onValueChange={(groupBy) => {
												if (groupBy) onSearchChange({ groupBy });
											}}
										>
											{SKILL_GROUPINGS.map((groupBy) => (
												<KumoSelect.Option key={groupBy} value={groupBy}>
													{SKILL_GROUPING_LABELS[groupBy]}
												</KumoSelect.Option>
											))}
										</KumoSelect>
									)}
								</span>
							) : null}
						</>
					)
				}
			>
				{section === "skills" ? (
					<PageSection>
						<SkillPromotionRequests />
						{restore.isError ? (
							<Text as="p" role="body" tone="error" aria-live="polite">
								{errorMessage(
									restore.error,
									`Could not restore ${restore.variables.title}.`,
								)}
							</Text>
						) : null}
						{lowQuality ? (
							context ? (
								<WorkspaceAppRenderer
									manifest={{
										entry: SKILL_LOW_QUALITY_ENTRY,
										capabilities: [],
										config: { organizationId: context.organization.id },
									}}
								/>
							) : null
						) : (
							<>
								<SkillPromotionCandidates />
								<ListState
									query={skills}
									label="skills"
									isEmpty={skillEntries.length === 0}
									empty={
										search.q || search.catalogView !== "reusable" ? (
											<ListEmpty
												title="No matching skills"
												description="Try another search, or show every skill."
											/>
										) : (
											<SkillsEmpty />
										)
									}
								>
									{search.groupBy === "folder" ? (
										<SkillFolderGroups
											key={JSON.stringify(search)}
											entries={skillEntries}
											handlers={listHandlers}
											selectable={canRestore}
										/>
									) : (
										<SkillTable
											key={JSON.stringify(search)}
											entries={skillEntries}
											handlers={listHandlers}
											selectable={canRestore}
											label="Skills"
										/>
									)}
									<SkillsPagination
										total={skills.data?.total ?? 0}
										search={search}
										onSearchChange={onSearchChange}
									/>
								</ListState>
								{linkageDefinitions.isError &&
									skills.data &&
									skillEntries.length > 0 && (
										<Text role="body" tone="secondary" className="m-0">
											Automation details are unavailable right now — skills are
											listed without their kind.
										</Text>
									)}
							</>
						)}
					</PageSection>
				) : null}

				{section === "coverage" ? <SkillToolCoverage /> : null}

				{section === "triggers" ? (
					<TriggersPanel
						search={search}
						onPageChange={(page) => onSearchChange({ page })}
					/>
				) : null}

				{section === "workflows" ? (
					<PageSection>
						<ListState
							query={definitions}
							label="automations"
							isEmpty={workflowDefinitions.length === 0}
							empty={
								search.q ? (
									<ListEmpty
										title="No matching automations"
										description="Try another search, or clear it to see every automation."
									/>
								) : (
									<WorkflowsEmpty />
								)
							}
						>
							<Collection>
								{workflowDefinitions.map((definition) => (
									<WorkflowRow
										key={definition.id}
										definition={definition}
										health={healthById[definition.id]}
										schedules={
											definition.kind === "dynamic_skill"
												? (schedulesBySkillId[definition.skillId] ?? [])
												: []
										}
										tediNames={tediNames}
									/>
								))}
							</Collection>
							<SkillsPagination
								total={definitions.data?.counts.total ?? 0}
								search={search}
								onSearchChange={onSearchChange}
							/>
						</ListState>
						{health.isError &&
							definitions.data &&
							workflowDefinitions.length > 0 && (
								<Text role="body" tone="secondary" className="m-0">
									Health evaluation is unavailable right now — definitions are
									listed without health and drift chips.
								</Text>
							)}
					</PageSection>
				) : null}
			</ListLayout>
			{showImport ? (
				<SkillBundleImportDialog onClose={() => setShowImport(false)} />
			) : null}
			<ArchiveSkillsDialog
				selected={new Map(archiving ? [[archiving.id, archiving.title]] : [])}
				open={archiving !== null}
				onOpenChange={(open) => {
					if (!open) setArchiving(null);
				}}
			/>
			{duplicating ? (
				<SkillDuplicateDialog
					skillId={duplicating.id}
					sourceTitle={duplicating.title}
					onClose={() => setDuplicating(null)}
				/>
			) : null}
		</PageShell>
	);
}

function SkillsPagination({
	total,
	search,
	onSearchChange,
}: {
	total: number;
	search: SkillsSearch;
	onSearchChange: (patch: Partial<SkillsSearch>) => void;
}) {
	if (total <= SKILLS_PAGE_SIZE) return null;
	return (
		<Pagination
			className="flex-col items-stretch gap-3 border-kumo-hairline border-t pt-3 sm:flex-row sm:items-center"
			page={search.page}
			perPage={SKILLS_PAGE_SIZE}
			totalCount={total}
			setPage={(page) => onSearchChange({ page })}
		>
			<Pagination.Info />
			<Pagination.Controls controls="simple" />
		</Pagination>
	);
}
