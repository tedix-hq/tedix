import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useId, useMemo } from "react";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeading,
	SectionHeader,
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
import { Text } from "@/components/kumo/text";
import { workOwnerName } from "@/components/work-item-status";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import { OperationPicker } from "@/components/operation-picker";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { workNeedsProjectQueryOptions } from "@/lib/query-options/work";
import { plainWorkText, workDate } from "@/lib/work-detail";
import { OS_COPY } from "@/shared/os-copy";

type NeedsProjectItem = Pick<
	WorkItem,
	| "id"
	| "title"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "version"
	| "acceptedAt"
	| "createdAt"
>;

/** Accepted work without a project, with optional filing controls. */
export function NeedsProjectTable({
	items,
	projectOptions,
	principalNames,
	movingId,
	onMove,
}: {
	items: readonly NeedsProjectItem[];
	projectOptions: { value: string; label: string }[];
	principalNames?: Map<string, string>;
	/** The task being moved right now, if any. */
	movingId?: string;
	/** Absent for people who may not move work: the list is then read-only. */
	onMove?: (item: NeedsProjectItem, projectId: string) => void;
}) {
	return (
		<Table
			scrollLabel="Unfiled"
			mobileLayout="stacked"
			className="table-fixed sm:min-w-[44rem]"
		>
			<TableHeader>
				<TableRow>
					<TableHead scope="col" className="w-[40%]">
						Title
					</TableHead>
					<TableHead scope="col" className="w-[18%]">
						{OS_COPY.work.owner}
					</TableHead>
					<TableHead scope="col" className="w-[12%]">
						Accepted
					</TableHead>
					{onMove ? (
						<TableHead scope="col" className="w-[30%]">
							{OS_COPY.work.project}
						</TableHead>
					) : null}
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((item) => {
					const owner = workOwnerName(
						item.accountableOwnerType,
						item.accountableOwnerId,
						principalNames,
					);
					const accepted = item.acceptedAt ?? item.createdAt;
					return (
						<TableRow key={item.id}>
							<TableCell className="py-2! whitespace-normal">
								<Link
									variant="record"
									href={`/work/items/${item.id}`}
									className="font-medium"
								>
									<span className="line-clamp-2">
										{plainWorkText(item.title)}
									</span>
								</Link>
							</TableCell>
							<TableCell
								className="py-2! sm:truncate"
								label={OS_COPY.work.owner}
								title={owner}
							>
								{owner}
							</TableCell>
							<TableCell className="py-2!" label="Accepted">
								<time dateTime={accepted}>{workDate(accepted)}</time>
							</TableCell>
							{onMove ? (
								<TableCell
									className="py-2! whitespace-normal"
									label={OS_COPY.work.project}
								>
									{item.id === movingId ? (
										<Text as="span" tone="secondary">
											Moving…
										</Text>
									) : (
										<div className="grid min-w-0">
											<OperationPicker
												label="Choose a project"
												options={projectOptions}
												value=""
												onSelect={(projectId) => onMove(item, projectId)}
											/>
										</div>
									)}
								</TableCell>
							) : null}
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

/**
 * Accepted work without a project. Choosing a project files the task
 * there; the API then drops it from this list.
 */
export function NeedsProjectSection({
	projectNames,
	mayMove,
}: {
	projectNames: ReadonlyMap<string, string>;
	mayMove: boolean;
}) {
	const client = useQueryClient();
	const headingId = useId();
	const tasks = useQuery(workNeedsProjectQueryOptions());
	const items = tasks.data?.data ?? [];
	const principalNames = useWorkPrincipalNames(items[0]?.orgId);
	const projectOptions = useMemo(
		() =>
			[...projectNames]
				.map(([value, label]) => ({ value, label }))
				.sort((a, b) => a.label.localeCompare(b.label)),
		[projectNames],
	);
	const move = useMutation({
		mutationFn: ({
			item,
			projectId,
		}: {
			item: NeedsProjectItem;
			projectId: string;
		}) =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				projectId,
			}),
		onSettled: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
	});
	// Nothing to sort is the normal case; the section then stays out of the way.
	if (!items.length && !tasks.isError) return null;
	const total = tasks.data?.pagination.total ?? items.length;
	return (
		<PageSection aria-labelledby={headingId}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id={headingId}>Unfiled</SectionTitle>
					<SectionDescription>
						Accepted work without a project. You can file an item under a
						project later.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{items.length ? (
				<NeedsProjectTable
					items={items}
					projectOptions={projectOptions}
					principalNames={principalNames}
					movingId={move.isPending ? move.variables.item.id : undefined}
					onMove={
						mayMove
							? (item, projectId) => move.mutate({ item, projectId })
							: undefined
					}
				/>
			) : (
				<WorkReadFailure
					title="Tasks without a project unavailable"
					error={tasks.error}
					onRetry={() => tasks.refetch()}
					retrying={tasks.isRefetching}
				/>
			)}
			{move.isError ? (
				<div role="alert">
					<Text tone="error">
						{errorMessage(move.error, "That did not work. Try again.")}
					</Text>
				</div>
			) : null}
			<Text tone="secondary" aria-live="polite">
				{total > items.length
					? `Showing the first ${items.length} of ${total} without a project.`
					: null}
				{mayMove
					? null
					: " An organization owner or admin moves work into a project."}
			</Text>
		</PageSection>
	);
}
