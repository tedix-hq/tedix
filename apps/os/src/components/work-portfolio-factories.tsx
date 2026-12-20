import { ListSkeleton } from "@/components/list-skeleton";
import { LedgerRow, RelativeTime } from "@/components/work-ledger-row";
import { factoryHref } from "@/lib/work-display";
import type { FactoryScoreboardEntry } from "@tedix/api-contract/contracts/projects";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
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
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { OS_COPY } from "@/shared/os-copy";
import { plainWorkText } from "@/lib/work-detail";
import { factoryScoreboardQueryOptions } from "@/lib/query-options/projects";
import { osQuery } from "@/lib/os-query-options";
import { normalizeD1Timestamp } from "@/lib/time";
import {
	factoryFailureHref,
	factoryStatus,
	factoryStatusFilterOptions,
	filterFactoriesByStatus,
	groupFactories,
	isBroken,
	isIdleTemplate,
	resultHref,
	type FactoryStatusFilter,
} from "@/components/work-portfolio-factory-helpers";
import { counted, PHONE_INLINE_LINK } from "@/components/work-portfolio-shared";

export {
	factoryFailureHref,
	factoryStatus,
	factoryStatusFilterOptions,
	filterFactoriesByStatus,
	isIdleTemplate,
	type FactoryStatusFilter,
};
export type { FactoryGroup } from "@/components/work-portfolio-factory-helpers";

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

export function FactoryScoreboard({ canManage }: { canManage: boolean }) {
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
				<div role="status" aria-busy="true" aria-label="Loading skills">
					<ListSkeleton />
				</div>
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
