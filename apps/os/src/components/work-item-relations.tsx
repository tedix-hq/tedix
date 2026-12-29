import {
	useInfiniteQuery,
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Link } from "@/components/kumo/link";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { useWorkItemOptions } from "@/components/work-form-pickers";
import { MutationError } from "@/components/work-operations-shared";
import { OperationPicker } from "@/components/operation-picker";
import {
	Collection,
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osQuery, type ClientInput } from "@/lib/os-query-options";
import {
	workItemBlockersQueryOptions,
	workItemChildrenQueryOptions,
	workItemDetailQueryOptions,
	workItemRelationPagesQueryOptions,
} from "@/lib/query-options/work";
import { OS_COPY } from "@/shared/os-copy";

type Related = {
	id: string;
	title: string;
	disposition?: WorkItem["disposition"];
};

function RelatedGroup({
	label,
	rows,
	onRemove,
	disabled,
}: {
	label: string;
	rows: Related[];
	onRemove?: (row: Related) => void;
	disabled?: boolean;
}) {
	if (rows.length === 0) return null;
	const removeLabel = OS_COPY.work.relations.removeLink;
	return (
		<div className="grid gap-2">
			<Text as="h3" role="label" tone="secondary" weight="medium">
				{label}
			</Text>
			<Collection aria-label={label}>
				{rows.map((row) => (
					<li key={row.id} className="flex items-center gap-3 px-4 py-2">
						<Link
							variant="record"
							href={`/work/items/${row.id}`}
							className="inline-flex min-w-0 flex-1 items-center type-tedix-body wrap-anywhere"
						>
							{row.title}
						</Link>
						{row.disposition && (
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="shrink-0"
							>
								{OS_COPY.work.dispositions[row.disposition]}
							</Text>
						)}
						{onRemove && (
							<Button
								size="sm"
								variant="ghost"
								className="-me-2 shrink-0"
								aria-label={`${removeLabel} ${row.title}`}
								disabled={disabled}
								onClick={() => onRemove(row)}
							>
								{removeLabel}
							</Button>
						)}
					</li>
				))}
			</Collection>
		</div>
	);
}

type LinkKind = "waiting" | "related";

/** Related tasks of one Work Item, with controls to change its links. */
export function WorkItemRelations({ item }: { item: WorkItem }) {
	const copy = OS_COPY.work.relations;
	const parentId = item.parentWorkItemId;
	const parent = useQuery({
		...workItemDetailQueryOptions(parentId ?? item.id),
		enabled: Boolean(parentId),
	});
	const client = useQueryClient();
	const picker = useWorkItemOptions();
	const [parentTarget, setParentTarget] = useState("");
	const [linkTarget, setLinkTarget] = useState("");
	const [linkKind, setLinkKind] = useState<LinkKind>("waiting");
	const [requiresVerification, setRequiresVerification] = useState(false);
	const relationOptions = workItemRelationPagesQueryOptions(item.id);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			}),
			client.invalidateQueries({ queryKey: relationOptions.queryKey }),
		]);
	const setParent = useMutation({
		mutationFn: (parentWorkItemId: string | null) =>
			osApi.workItems.setParent({
				id: item.id,
				parentWorkItemId,
				expectedWorkItemVersion: item.version,
			}),
		onSuccess: () => {
			setParentTarget("");
			return refresh();
		},
	});
	const addRelation = useMutation({
		mutationFn: () =>
			linkKind === "waiting"
				? osApi.workItems.addRelation({
						id: linkTarget,
						toWorkItemId: item.id,
						relationType: "blocks",
						...(requiresVerification
							? { metadata: { requiresVerification: true } }
							: {}),
					})
				: osApi.workItems.addRelation({
						id: item.id,
						toWorkItemId: linkTarget,
						relationType: "references",
					}),
		onSuccess: () => {
			setLinkTarget("");
			setRequiresVerification(false);
			return refresh();
		},
	});
	const removeRelation = useMutation({
		mutationFn: (input: ClientInput<typeof osApi.workItems.removeRelation>) =>
			osApi.workItems.removeRelation(input),
		onSuccess: refresh,
	});
	const busy =
		setParent.isPending || addRelation.isPending || removeRelation.isPending;
	const targets = picker.options.filter((option) => option.value !== item.id);
	const children = useQuery(workItemChildrenQueryOptions(item.id));
	const blockers = useQuery(workItemBlockersQueryOptions(item.id));
	const relationPages = useInfiniteQuery(relationOptions);
	useLoadRemainingPages(relationPages);
	const referenceQueries = useQueries({
		queries: (relationPages.data?.pages ?? [])
			.flatMap((page) => page.relations)
			.filter((relation) => relation.relationType === "references")
			.map((relation) => workItemDetailQueryOptions(relation.toWorkItemId)),
	});
	const failedReference = referenceQueries.find((query) => query.isError);
	const referenceRows: Related[] = referenceQueries.flatMap(({ data }) =>
		data ? [data.workItem] : [],
	);
	const queries = [children, blockers, ...(parentId ? [parent] : [])];
	const failed = queries.find((query) => query.isError);
	const pending = queries.some((query) => query.isPending);
	const parentRow: Related[] =
		parentId && parent.data
			? [
					{
						id: parentId,
						title: parent.data.workItem.title,
						disposition: parent.data.workItem.disposition,
					},
				]
			: [];
	const childRows: Related[] = (children.data?.data ?? []).map((row) => ({
		id: row.id,
		title: row.title,
		disposition: row.disposition,
	}));
	const blockerRows: Related[] = (
		blockers.data?.data.find((row) => row.id === item.id)?.blockers ?? []
	).map((row) => ({ id: row.id, title: row.title }));
	return (
		<PageSection aria-label={copy.title}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{copy.title}</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<div className="grid min-w-0 gap-4">
				{failed ? (
					<WorkReadFailure
						title={copy.loadFailed}
						error={failed.error}
						onRetry={() => failed.refetch({ cancelRefetch: false })}
						retrying={failed.isFetching}
					/>
				) : pending ? (
					<WorkListSkeleton rows={2} label={copy.title} />
				) : (
					<>
						<RelatedGroup
							label={copy.blockers}
							rows={blockerRows}
							onRemove={(row) =>
								removeRelation.mutate({
									workItemId: row.id,
									relatedWorkItemId: item.id,
									kind: "blocks",
								})
							}
							disabled={busy}
						/>
						<RelatedGroup label={copy.parent} rows={parentRow} />
						<RelatedGroup label={copy.subTasks} rows={childRows} />
						<RelatedGroup
							label={copy.related}
							rows={referenceRows}
							onRemove={(row) =>
								removeRelation.mutate({
									workItemId: item.id,
									relatedWorkItemId: row.id,
									kind: "references",
								})
							}
							disabled={busy}
						/>
						{relationPages.isError ? (
							<WorkReadFailure
								title={copy.loadFailed}
								error={relationPages.error}
								onRetry={() =>
									relationPages.isFetchNextPageError
										? relationPages.fetchNextPage()
										: relationPages.refetch({ cancelRefetch: false })
								}
								retrying={relationPages.isFetching}
							/>
						) : failedReference ? (
							<WorkReadFailure
								title={copy.loadFailed}
								error={failedReference.error}
								onRetry={() =>
									failedReference.refetch({ cancelRefetch: false })
								}
								retrying={failedReference.isFetching}
							/>
						) : (
							(relationPages.isPending ||
								referenceQueries.some((query) => query.isPending)) && (
								<WorkListSkeleton rows={1} label={copy.related} />
							)
						)}
						<div className="flex flex-wrap items-center gap-2">
							<OperationPicker
								label={copy.parentPicker}
								options={targets}
								value={parentTarget}
								onSelect={setParentTarget}
								status={picker.status}
								onRetry={picker.retry}
								onSearch={picker.onSearch}
							/>
							<Button
								disabled={busy || !parentTarget}
								onClick={() => setParent.mutate(parentTarget)}
							>
								{copy.setParent}
							</Button>
							{parentId && (
								<Button
									variant="ghost"
									disabled={busy}
									onClick={() => setParent.mutate(null)}
								>
									{copy.clearParent}
								</Button>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<KumoSelect<LinkKind>
								aria-label={copy.linkKind}
								className="w-auto"
								value={linkKind}
								items={[
									{ value: "waiting", label: copy.blockers },
									{ value: "related", label: copy.related },
								]}
								onValueChange={(value) => {
									if (value) setLinkKind(value);
								}}
							/>
							<OperationPicker
								label={copy.linkPicker}
								options={targets}
								value={linkTarget}
								onSelect={setLinkTarget}
								status={picker.status}
								onRetry={picker.retry}
								onSearch={picker.onSearch}
							/>
							{linkKind === "waiting" && (
								<Checkbox
									label={copy.requiresVerification}
									checked={requiresVerification}
									onCheckedChange={setRequiresVerification}
								/>
							)}
							<Button
								disabled={busy || !linkTarget}
								onClick={() => addRelation.mutate()}
							>
								{copy.addLink}
							</Button>
						</div>
						<MutationError
							error={
								setParent.error ?? addRelation.error ?? removeRelation.error
							}
						/>
					</>
				)}
			</div>
		</PageSection>
	);
}
