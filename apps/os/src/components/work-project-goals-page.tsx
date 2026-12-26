import { OS_COPY } from "@/shared/os-copy";
import { Badge } from "@/components/kumo/badge";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout, ListLayout } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	ProjectBrief,
	ProjectSummary,
	WorkItemsTable,
} from "@/components/work-items-table";
import { ProjectEpics } from "@/components/work-project-epics";
import {
	ProjectFactoryHealth,
	ProjectHealth,
} from "@/components/work-project-health";
import { WorkProjectContributors } from "@/components/work-project-contributors";
import { WorkProjectTriage } from "@/components/work-project-triage";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import {
	projectDetailQueryOptions,
	projectRollupQueryOptions,
} from "@/lib/query-options/projects";
import { workItemListQueryOptions } from "@/lib/query-options/work";
import { sentenceCase } from "@/lib/format";
import { useDocumentTitle } from "@/lib/use-document-title";
import { PageControls, useWorkPrincipalNames } from "./work-operations-shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

const PROJECT_WORK_PAGE_SIZE = 100;

function ProjectBack() {
	return (
		<PageBack render={<OsRouterLink href="/work?tab=planned&plan=projects" />}>
			Projects
		</PageBack>
	);
}

export function WorkProjectPending() {
	return (
		<DetailLayout
			width="full"
			back={<ProjectBack />}
			isPending
			summary={<Skeleton className="h-28 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading project" />
		</DetailLayout>
	);
}

export function WorkProjectGoalsPage({ projectId }: { projectId: string }) {
	const project = useQuery(projectDetailQueryOptions(projectId));
	const rollup = useQuery(projectRollupQueryOptions(projectId));
	const [offset, setOffset] = useState(0);
	const items = useQuery(
		workItemListQueryOptions({
			projectId,
			limit: PROJECT_WORK_PAGE_SIZE,
			offset,
		}),
	);
	const principalNames = useWorkPrincipalNames(items.data?.data[0]?.orgId);
	useDocumentTitle(
		project.data ? `${project.data.name} · Projects` : "Project",
	);

	if (project.isPending) return <WorkProjectPending />;
	if (!project.data)
		return (
			<DetailLayout
				width="full"
				back={<ProjectBack />}
				error={
					<WorkReadFailure
						title="Project unavailable"
						error={project.error}
						onRetry={project.refetch}
						retrying={project.isFetching}
					/>
				}
			/>
		);

	return (
		<DetailLayout
			width="full"
			back={<ProjectBack />}
			title={project.data.name}
			description={
				project.data.objective
					? `${OS_COPY.work.objective}: ${project.data.objective.title}`
					: "No goal yet"
			}
			status={
				<Badge variant="outline">{sentenceCase(project.data.status)}</Badge>
			}
			meta={<li>{project.data.key}</li>}
			summaryLabel="Project summary"
			summary={
				<ProjectSummary
					status={project.data.status}
					progress={rollup.data}
					progressState={
						rollup.isPending ? (
							<Skeleton
								className="h-5 w-full"
								aria-label="Loading progress"
								aria-busy
							/>
						) : rollup.isError && !rollup.data ? (
							<WorkReadFailure
								title="Progress unavailable"
								error={rollup.error}
								onRetry={rollup.refetch}
								retrying={rollup.isFetching}
							/>
						) : undefined
					}
					targetDate={project.data.targetDate}
					projectId={projectId}
				/>
			}
		>
			{project.data.metadata?.showTodayTotals !== false && (
				<WorkspaceAppRenderer
					manifest={{
						entry: "tedix:app/project-today-totals",
						capabilities: [],
						config: { projectId },
					}}
				/>
			)}
			<ProjectBrief description={project.data.description} />
			<ProjectHealth
				projectId={projectId}
				organizationId={project.data.orgId}
			/>
			<ProjectFactoryHealth projectId={projectId} />
			{project.data.status === "active" && project.data.leadTediId ? (
				<WorkProjectTriage
					projectId={projectId}
					leadTediId={project.data.leadTediId}
					grant={project.data.metadata?.workTriage}
				/>
			) : null}
			<WorkProjectContributors projectId={projectId} />
			<ProjectEpics projectId={projectId} />
			<ListLayout
				isEmpty={offset === 0 && items.data?.data.length === 0}
				empty={
					<WorkEmpty
						title="No Work Items in this project"
						description="Add a Work Item when an outcome is ready to be worked on."
					/>
				}
			>
				{items.isPending ? (
					<WorkListSkeleton label="Loading project Work Items" />
				) : items.data ? (
					<WorkItemsTable
						items={items.data.data}
						principalNames={principalNames}
					/>
				) : (
					<WorkReadFailure
						title="Project work unavailable"
						error={items.error}
						onRetry={items.refetch}
						retrying={items.isFetching}
					/>
				)}
				<PageControls
					hasPrevious={offset > 0}
					hasNext={items.data?.pagination.hasMore ?? false}
					onPrevious={() => setOffset(0)}
					onBack={() => setOffset(offset - PROJECT_WORK_PAGE_SIZE)}
					onNext={() => setOffset(offset + PROJECT_WORK_PAGE_SIZE)}
				/>
			</ListLayout>
		</DetailLayout>
	);
}
