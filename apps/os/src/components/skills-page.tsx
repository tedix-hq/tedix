import { Plus, UploadSimple } from "@phosphor-icons/react";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import type { WorkflowDefinitionHealth } from "@tedix/api-contract/contracts/workflows";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ArchiveUnusedSkillDrafts } from "@/components/archive-unused-skill-drafts";
import { ArchiveSkillsDialog } from "@/components/archive-selected-skills";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { KumoSelect } from "@/components/kumo/select";
import { KumoTabs } from "@/components/kumo/tabs";
import { ListEmpty, ListState } from "@/components/list-state";
import { Collection, PageSection } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { Pagination } from "@/components/kumo/pagination";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { SkillBundleImportDialog } from "@/components/skill-bundle-import-dialog";
import { SkillDuplicateDialog } from "@/components/skill-duplicate-dialog";
import { SkillPortfolioBalance } from "@/components/skill-portfolio-balance";
import { SkillPromotionCandidates } from "@/components/skill-promotion-candidates";
import { SkillPromotionRequests } from "@/components/skill-promotion-requests";
import {
	SkillFolderGroups,
	SkillTable,
	SkillsEmpty,
	type SkillListHandlers,
} from "@/components/skill-table";
import { SkillToolCoverage } from "@/components/skill-tool-coverage";
import { WorkflowRow, WorkflowsEmpty } from "@/components/skill-workflow-row";
import {
	CATALOG_VIEW_LABELS,
	SKILL_GROUPING_LABELS,
	SKILL_LIST_FILTER_LABELS,
	SKILL_LIST_FILTER_OPTIONS,
	type SkillListFilter,
	executableSkillIds,
} from "@/components/skills-page-labels";
import { TriggersPanel } from "@/components/triggers-panel";
import { useSkillsWebMcpTools } from "@/components/use-skills-webmcp";
import { SKILL_LOW_QUALITY_ENTRY } from "@/components/skill-diagnostic-app-entries";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { getOsSurface } from "@/lib/os-surfaces";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	SKILL_SCHEDULES_LIMIT,
	skillCatalogQueryOptions,
	skillSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	workflowDefinitionsQueryOptions,
} from "@/lib/query-options/skills";
import {
	SKILL_CATALOG_VIEWS,
	SKILL_GROUPINGS,
	SKILLS_PAGE_SIZE,
	SKILLS_SECTIONS,
	skillsSearchSchema,
	type SkillsSearch,
} from "@/lib/skills-search";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useTediNames } from "@/lib/use-tedi-names";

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
			// Only the total is shown; the read takes at least one row.
			limit: 1,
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
			<ListLayout
				toolbarProps={{
					className: "block lg:block",
				}}
				toolbar={
					section === "coverage" ? undefined : (
						<Collapsible
							defaultOpen={
								search.groupBy !== "none" || search.catalogView !== "reusable"
							}
						>
							<div className="flex flex-wrap items-center gap-2">
								{lowQuality ? null : (
									<SearchInput
										aria-label={searchLabel}
										placeholder={`Search ${section} by name or purpose…`}
										containerClassName="w-full sm:min-w-64 sm:flex-1"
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
									<>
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
										{!lowQuality ? (
											<CollapsibleDefaultTrigger>
												List options
											</CollapsibleDefaultTrigger>
										) : null}
										{canManage ? (
											<>
												<Button
													variant="outline"
													onClick={() => setShowImport(true)}
												>
													<UploadSimple size={14} /> Import bundle
												</Button>
												<Button
													variant="default"
													render={
														<OsRouterLink
															to="/chat"
															search={{ draftSkill: true }}
														/>
													}
												>
													<Plus size={14} /> New skill
												</Button>
											</>
										) : null}
									</>
								) : null}
							</div>
							{section === "skills" && !lowQuality ? (
								<CollapsibleDefaultContent>
									<div className="flex flex-wrap gap-2 pt-2">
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
									</div>
								</CollapsibleDefaultContent>
							) : null}
						</Collapsible>
					)
				}
			>
				{section === "skills" ? (
					<PageSection>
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
											<SkillsEmpty canCreate={canManage} />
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
										<EnrichmentErrorNote
											label="automation details"
											retry={linkageDefinitions.refetch}
											retrying={linkageDefinitions.isFetching}
										>
											Automation details are unavailable right now. Skills are
											listed without their kind.
										</EnrichmentErrorNote>
									)}
							</>
						)}
						<SkillPromotionRequests />
						{!lowQuality ? (
							<Collapsible>
								<CollapsibleDefaultTrigger>
									Skill reviews
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<div className="grid gap-3 py-2">
										{canManage && canRestore ? (
											<div>
												<ArchiveUnusedSkillDrafts
													onArchived={() => onSearchChange({ page: 1 })}
												/>
											</div>
										) : null}
										<SkillPortfolioBalance />
										<SkillPromotionCandidates />
									</div>
								</CollapsibleDefaultContent>
							</Collapsible>
						) : null}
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
								<EnrichmentErrorNote
									label="workflow health"
									retry={health.refetch}
									retrying={health.isFetching}
								>
									Health evaluation is unavailable right now. Definitions are
									listed without health and drift chips.
								</EnrichmentErrorNote>
							)}
						{schedules.isError &&
							definitions.data &&
							workflowDefinitions.length > 0 && (
								<EnrichmentErrorNote
									label="schedules"
									retry={schedules.refetch}
									retrying={schedules.isFetching}
								>
									Schedules are unavailable right now.
								</EnrichmentErrorNote>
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

function EnrichmentErrorNote({
	label,
	retry,
	retrying,
	children,
}: {
	label: string;
	retry: () => Promise<unknown>;
	retrying: boolean;
	children: string;
}) {
	return (
		<div className="flex flex-wrap items-center gap-x-2">
			<Text role="body" tone="secondary" className="m-0">
				{children}
			</Text>
			<Button
				type="button"
				size="xs"
				variant="outline"
				aria-label={`Retry loading ${label}`}
				loading={retrying}
				onClick={() => void retry()}
			>
				Retry
			</Button>
		</div>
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
