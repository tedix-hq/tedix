import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { ListLayout } from "@/components/kumo/page-shell";
import { PageSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { DueDate, StageBadge } from "@/components/work-case-badges";
import {
	NewWorkStreamForm,
	useProjectNames,
} from "@/components/work-case-forms";
import { WORK_EPIC_KIND_LABELS, copyLink } from "@/components/work-cases-pages";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { useOsFormattingPreferences } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import { workCaseListQueryOptions } from "@/lib/query-options/work";
import { workHref } from "@/lib/work-home-search";
import type { WorkCase } from "@tedix/api-contract/schemas/work-cases";
import {
	OperationActor,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

export function WorkCasesPage({ projectId }: { projectId?: string }) {
	useOsFormattingPreferences();
	const client = useQueryClient();
	const paging = useCursorPaging<{ at: string; id: string }>();
	const caseListOptions = workCaseListQueryOptions({
		limit: 50,
		...(projectId ? { projectId } : {}),
		...(paging.cursor ? { cursor: paging.cursor } : {}),
	});
	const query = useQuery(caseListOptions);
	const projects = useProjectNames();
	const [caseFormOpen, setCaseFormOpen] = useState(false);
	const records = query.data?.data ?? [];
	const anyDue = records.some((record) => record.targetResolutionAt);
	const context = (record: WorkCase) =>
		[
			record.projectId ? projects.get(record.projectId) : null,
			record.kind === "other" ? null : WORK_EPIC_KIND_LABELS[record.kind],
		]
			.filter(Boolean)
			.join(" · ");
	const href = (record: WorkCase) => `/work/cases/${record.id}`;
	const columns: TableColumn<WorkCase>[] = [
		{
			header: "Work group",
			accessor: (record) => (
				<>
					<Link variant="record" href={href(record)}>
						{record.title}
					</Link>
					{context(record) ? (
						<Text as="p" role="label" tone="secondary">
							{context(record)}
						</Text>
					) : null}
				</>
			),
			width: "40%",
			cellClassName: "whitespace-normal wrap-anywhere",
		},
		{
			header: "Stage",
			accessor: (record) => <StageBadge stage={record.stage} />,
		},
		{
			header: "Owner",
			accessor: (record) => (
				<OperationActor
					type={record.accountableOwnerType}
					id={record.accountableOwnerId}
				/>
			),
		},
		...(anyDue
			? [
					{
						header: "Due",
						accessor: (record: WorkCase) =>
							record.targetResolutionAt ? (
								<DueDate at={record.targetResolutionAt} />
							) : null,
						cellClassName: "tabular-nums",
					},
				]
			: []),
	];
	return (
		<ListLayout
			toolbar={
				<>
					<Text tone="secondary">
						{projectId ? (
							<>
								Work groups in {projects.get(projectId) ?? "this project"}.{" "}
								<Link href={workHref({ tab: "planned", plan: "groups" })}>
									View all projects
								</Link>
							</>
						) : (
							"Related tasks grouped around a deliverable, investigation or incident. A group can span projects and has one owner and a target date."
						)}
					</Text>
					<Button
						variant={caseFormOpen ? "outline" : "default"}
						onClick={() => setCaseFormOpen((open) => !open)}
						aria-expanded={caseFormOpen}
						aria-controls="open-case-form"
					>
						{caseFormOpen ? "Cancel" : "New work group"}
					</Button>
				</>
			}
		>
			{caseFormOpen ? (
				<PageSection id="open-case-form" aria-label="New work group">
					<NewWorkStreamForm
						projects={projects}
						onCreated={async () => {
							setCaseFormOpen(false);
							paging.reset();
							await client.invalidateQueries({
								queryKey: osQueryKeys.workCases(),
							});
						}}
					/>
				</PageSection>
			) : null}
			<PageSection aria-label="Work groups">
				{query.isError ? (
					<WorkReadFailure
						title="Work groups unavailable"
						error={query.error}
						onRetry={() => query.refetch({ cancelRefetch: false })}
						retrying={query.isFetching}
					/>
				) : (
					<DataTable
						data={records}
						columns={columns}
						rowKey="id"
						isLoading={query.isPending}
						emptyTitle="No work groups yet"
						emptyMessage="Select New work group to start one when a piece of work will need several tasks."
						loadingRows={3}
						scrollLabel="Work groups"
						tableClassName="table-fixed min-w-[36rem]"
						rowActions={(record) => (
							<>
								<DropdownMenuLinkItem render={<Link href={href(record)} />}>
									Open
								</DropdownMenuLinkItem>
								<DropdownMenuItem
									onClick={() =>
										void copyLink(`${window.location.origin}${href(record)}`)
									}
								>
									Copy link
								</DropdownMenuItem>
							</>
						)}
						rowActionsLabel={(record) => `Actions for ${record.title}`}
						collectionLabel="Work groups"
						collectionItem={(record) => (
							<li className="flex min-w-0 items-start" data-mobile-case-row>
								<Link
									variant="collection"
									href={href(record)}
									className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
								>
									<span className="flex w-full min-w-0 items-start justify-between gap-3">
										<span className="line-clamp-2 font-medium wrap-anywhere">
											{record.title}
										</span>
										<StageBadge stage={record.stage} className="shrink-0" />
									</span>
									{context(record) ? (
										<Text as="span" role="label" tone="secondary">
											{context(record)}
										</Text>
									) : null}
									<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-kumo-subtle type-tedix-label">
										<span className="min-w-0 max-w-full" data-mobile-case-owner>
											<OperationActor
												type={record.accountableOwnerType}
												id={record.accountableOwnerId}
											/>
										</span>
										{record.targetResolutionAt ? (
											<span className="tabular-nums" data-mobile-case-due>
												<DueDate at={record.targetResolutionAt} />
											</span>
										) : null}
									</span>
								</Link>
								<span className="shrink-0 pe-2 pt-3">
									<RowActionsMenu label={`Actions for ${record.title}`}>
										<DropdownMenuLinkItem render={<Link href={href(record)} />}>
											Open
										</DropdownMenuLinkItem>
										<DropdownMenuItem
											onClick={() =>
												void copyLink(
													`${window.location.origin}${href(record)}`,
												)
											}
										>
											Copy link
										</DropdownMenuItem>
									</RowActionsMenu>
								</span>
							</li>
						)}
					/>
				)}
				<PageControls
					hasPrevious={paging.hasPrevious}
					hasNext={Boolean(query.data?.nextCursor)}
					onPrevious={paging.reset}
					onBack={paging.previous}
					onNext={() => {
						if (query.data?.nextCursor) paging.next(query.data.nextCursor);
					}}
				/>
			</PageSection>
		</ListLayout>
	);
}
