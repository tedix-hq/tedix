import { ListSkeleton } from "@/components/list-skeleton";
import type { PortfolioBucket } from "@tedix/api-contract/schemas/organization-portfolio";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useContext, useEffect, useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import {
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Toolbar } from "@/components/kumo/toolbar";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import { WorkEmpty } from "@/components/work-surface-primitives";
import { OS_COPY } from "@/shared/os-copy";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import {
	goalEpicListQueryOptions,
	goalListQueryOptions,
} from "@/lib/query-options/work";
import { workNeedsYouInteractionsQueryOptions } from "@/lib/query-options/work-operations";
import { useDocumentTitle } from "@/lib/use-document-title";
import { FactoryScoreboard } from "@/components/work-portfolio-factories";
import { GoalsOverview } from "@/components/work-portfolio-goals";
import { ProjectStatusGroup } from "@/components/work-portfolio-project-list";
import { CreateProjectButton } from "@/components/work-home-project-picker";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import {
	filterProjects,
	groupProjectsByStatus,
	projectListEntries,
	usedSections,
	type ProjectListFilter,
	type ProjectWhoFilter,
} from "@/components/work-portfolio-projects";
import { counted, PHONE_INLINE_LINK } from "@/components/work-portfolio-shared";

const WHO_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "needs_you", label: "Needs you" },
	{ value: "mine", label: "Mine" },
] as const satisfies readonly { value: ProjectWhoFilter; label: string }[];

const ALL_SECTIONS = "all";

export function PortfolioApp({
	buckets = OS_COPY.portfolio.defaults,
	isOwner = false,
	canRestore = false,
	canAssignGoalOwner = false,
	lead = "goals",
	goalsOrganizationId,
}: {
	buckets?: readonly PortfolioBucket[];
	isOwner?: boolean;
	/** Owners and admins may restore an archived project. */
	canRestore?: boolean;
	canAssignGoalOwner?: boolean;
	/** The organization when this member may create, edit and delete goals. */
	goalsOrganizationId?: string;
	/** Which list the page is named after and shows first. */
	lead?: "goals" | "projects";
}) {
	const projectsLead = lead === "projects";
	const canCreateProject = useCanManageTedis();
	const navigate = useNavigate();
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
			canAssignOwner={canAssignGoalOwner}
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
				{(isOwner || (projectsLead && canCreateProject)) && (
					<SectionActions>
						{isOwner && (
							<Link
								variant="section"
								href="/admin/organization#organization-portfolio"
								className={PHONE_INLINE_LINK}
							>
								Edit sections
							</Link>
						)}
						{projectsLead && canCreateProject && (
							<CreateProjectButton
								onCreated={(projectId) => {
									void navigate({
										to: "/work/projects/$projectId",
										params: { projectId },
									});
								}}
							/>
						)}
					</SectionActions>
				)}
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
				<div role="status" aria-busy="true" aria-label="Loading projects">
					<ListSkeleton rows={5} />
				</div>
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
					description="A project groups related tasks."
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
