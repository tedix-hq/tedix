import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	ReviewBadge,
	usePersonNames,
	When,
} from "@/components/memory-revision-details";
import { osApi } from "@/lib/api";
import { isNotFoundError } from "@/lib/orpc-error";
import { memoryFactRevisionsQueryOptions } from "@/lib/query-options/memory";
import { osQuery } from "@/lib/os-query-options";
import { useCanManageTedis } from "@/lib/tedi-permissions";

type Revision = Awaited<
	ReturnType<typeof osApi.memoryGraph.listRevisions>
>["revisions"][number];

/**
 * Revision history of an organization fact. A person who may update tedis can
 * restore an earlier version; the restored revision starts unreviewed.
 */
export function MemoryFactRevisions({ factId }: { factId: string }) {
	const canEdit = useCanManageTedis();
	const queryClient = useQueryClient();
	const history = useQuery({
		...memoryFactRevisionsQueryOptions(factId, canEdit),
		retry: (count, error) => !isNotFoundError(error) && count < 2,
	});
	const people = usePersonNames(Boolean(history.data?.revisions.length));
	const [target, setTarget] = useState<Revision | null>(null);
	const restore = useMutation({
		mutationFn: (revisionId: string) =>
			osApi.memoryGraph.rollbackRevision({ factId, revisionId }),
		onSuccess: async () => {
			setTarget(null);
			// The restored text also changes the fact rows in the Memory views.
			await queryClient.invalidateQueries({
				queryKey: osQuery.memoryGraph.key(),
			});
		},
	});

	const revisions = history.data?.revisions ?? [];
	const byId = new Map(revisions.map((r) => [r.revisionId, r]));
	const latest = revisions[0]?.revisionId;

	return (
		<div className="grid gap-2">
			<Text weight="medium">Earlier versions</Text>
			{history.isPending && <ListSkeleton rows={2} />}
			{history.isError &&
				(isNotFoundError(history.error) ? (
					<Text tone="secondary">No history for this fact</Text>
				) : (
					<LoadError
						title="Fact history is unavailable"
						error={history.error}
						onRetry={() => void history.refetch()}
						retrying={history.isFetching}
					/>
				))}
			{history.isSuccess && revisions.length === 0 && (
				<Text tone="secondary">No history for this fact</Text>
			)}
			{revisions.length > 0 && (
				<ul className="m-0 grid list-none gap-2 p-0">
					{revisions.map((revision) => {
						const source = revision.rolledBackFrom
							? byId.get(revision.rolledBackFrom)
							: undefined;
						return (
							<li
								key={revision.revisionId}
								aria-label={`Version ${revision.revision}`}
								className="grid gap-1"
							>
								<span className="flex flex-wrap items-center gap-1.5">
									<Text as="span" weight="medium">
										Version {revision.revision}
									</Text>
									{revision.revisionId === latest && (
										<Badge variant="secondary">Current</Badge>
									)}
									<ReviewBadge review={revision.review} />
								</span>
								<Text as="p" role="label" tone="secondary" className="m-0">
									Written <When iso={revision.writtenAt} />
								</Text>
								{revision.reviewedBy && revision.reviewedAt && (
									<Text as="p" role="label" tone="secondary" className="m-0">
										{revision.review === "approved" ? "Approved" : "Rejected"}{" "}
										by {people.get(revision.reviewedBy) ?? "a teammate"}{" "}
										<When iso={revision.reviewedAt} />
									</Text>
								)}
								{revision.rolledBackFrom && (
									<Text as="p" role="label" tone="secondary" className="m-0">
										Restored from{" "}
										{source
											? `version ${source.revision}`
											: "an earlier version"}
									</Text>
								)}
								{canEdit && revision.revisionId !== latest && (
									<div>
										<Button
											variant="outline"
											size="sm"
											className="min-h-11"
											disabled={restore.isPending}
											onClick={() => {
												restore.reset();
												setTarget(revision);
											}}
										>
											Restore version {revision.revision}
										</Button>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
			<ConfirmDialog
				open={target !== null}
				onOpenChange={(open) => {
					if (!open) setTarget(null);
				}}
				title={`Restore version ${target?.revision ?? ""}?`}
				description="This fact goes back to the earlier text as a new version. It does not keep the earlier approval, so it needs review again."
				confirmLabel="Restore"
				pendingLabel="Restoring…"
				retryLabel="Try again"
				isPending={restore.isPending}
				confirmDisabled={!canEdit || target?.content === undefined}
				error={restore.error}
				onConfirm={() => {
					if (canEdit && target?.content !== undefined)
						restore.mutate(target.revisionId);
				}}
			>
				{target?.content === undefined ? (
					<Text tone="secondary">
						The wording is unavailable. This version cannot be restored here.
					</Text>
				) : (
					<div className="grid gap-1">
						<Text weight="medium">Wording to restore</Text>
						<Text as="p" className="m-0 whitespace-pre-wrap wrap-anywhere">
							{target.content || "This version has no text."}
						</Text>
					</div>
				)}
			</ConfirmDialog>
		</div>
	);
}
