import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceTemplateSet } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { PolicyDiffList } from "@/components/tedi-policy-history";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	tediRosterQueryOptions,
	workspaceTemplateSetDiffQueryOptions,
} from "@/lib/query-options/tedis";
import { invalidateTemplateSets } from "./workspace-template-settings-queries";

const ROSTER_LIMIT = 100;

function TemplateSetDiff({
	from,
	to,
}: {
	from: WorkspaceTemplateSet;
	to: WorkspaceTemplateSet;
}) {
	const diff = useQuery(workspaceTemplateSetDiffQueryOptions(from.id, to.id));
	const label = `Changes from version ${from.version} to version ${to.version}`;
	const refused = orpcErrorCode(diff.error) === "BAD_REQUEST";
	return (
		<section aria-label={label} className="grid min-w-0 gap-1.5">
			<Text as="span" role="label" tone="secondary">
				{label}
			</Text>
			{diff.isPending ? (
				<div role="status" aria-label="Loading changes">
					<ListSkeleton rows={1} />
				</div>
			) : diff.isError ? (
				<LoadError
					title="The changes could not be loaded"
					help={refused ? errorMessage(diff.error) : undefined}
					error={refused ? undefined : diff.error}
					onRetry={refused ? undefined : () => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList
					changes={diff.data.changes}
					label="Template changes"
					emptyLabel="These versions have the same templates."
				/>
			)}
		</section>
	);
}

export function TemplateSetRevisions({
	revisionId,
	canRestore,
}: {
	revisionId: string;
	canRestore: boolean;
}) {
	const queryClient = useQueryClient();
	const [offset, setOffset] = useState(0);
	const [tediId, setTediId] = useState<string | null>(null);
	const [comparedId, setComparedId] = useState<string | null>(null);
	const [confirmation, setConfirmation] = useState<{
		tediId: string;
		tediName: string;
		current: WorkspaceTemplateSet;
		target: WorkspaceTemplateSet;
	} | null>(null);
	const revisions = useQuery(
		osQuery.controlPlane.listWorkspaceTemplateSetRevisions.queryOptions({
			input: { id: revisionId },
		}),
	);
	const list = revisions.data?.data ?? [];
	const head = list[0];
	const canChooseTedi = canRestore && list.length > 1;
	const roster = useQuery({
		...tediRosterQueryOptions(ROSTER_LIMIT, { offset }),
		enabled: canChooseTedi,
	});
	const eligible = (
		canChooseTedi && roster.isSuccess ? roster.data.data : []
	).flatMap((tedi) => {
		return head && tedi.workspaceTemplateSetId === head.id
			? [{ id: tedi.id, name: tedi.displayName ?? tedi.name, current: head }]
			: [];
	});
	const selected =
		eligible.find((tedi) => tedi.id === tediId) ??
		(eligible.length === 1 ? eligible[0] : undefined);

	const restore = useMutation(
		osQuery.controlPlane.rollbackWorkspaceTemplateSetRevision.mutationOptions({
			onSuccess: () => setConfirmation(null),
			onSettled: () =>
				Promise.all([
					invalidateTemplateSets(queryClient),
					queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				]),
		}),
	);

	if (revisions.isPending) return <ListSkeleton rows={2} />;
	if (revisions.isError)
		return (
			<LoadError
				title="Revisions could not be loaded"
				error={revisions.error}
				onRetry={() => void revisions.refetch()}
				retrying={revisions.isFetching}
			/>
		);

	return (
		<>
			{canChooseTedi && (
				<div className="grid gap-2">
					{roster.isPending ? (
						<ListSkeleton rows={1} />
					) : roster.isError ? (
						<LoadError
							title="Tedis could not be loaded"
							error={roster.error}
							onRetry={() => void roster.refetch()}
							retrying={roster.isFetching}
						/>
					) : eligible.length > 0 ? (
						<KumoSelect
							label="Tedi to restore for"
							placeholder="Choose a tedi"
							value={selected?.id ?? null}
							onValueChange={setTediId}
							items={eligible.map(({ id, name }) => ({
								value: id,
								label: name,
							}))}
						>
							{eligible.map(({ id, name }) => (
								<KumoSelect.Option key={id} value={id}>
									{name}
								</KumoSelect.Option>
							))}
						</KumoSelect>
					) : (
						<Text tone="secondary">
							{offset || roster.data.pagination?.hasMore
								? "No tedis on this page use the latest revision."
								: "Restoring requires a tedi that uses the latest revision."}
						</Text>
					)}
					{(offset > 0 || roster.data?.pagination?.hasMore) && (
						<div className="flex gap-2">
							<Button
								size="sm"
								variant="ghost"
								disabled={offset === 0}
								onClick={() => setOffset(offset - ROSTER_LIMIT)}
							>
								Previous tedis
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={!roster.data?.pagination?.hasMore}
								onClick={() => setOffset(offset + ROSTER_LIMIT)}
							>
								More tedis
							</Button>
						</div>
					)}
				</div>
			)}
			<Collection aria-label="Earlier versions">
				{list.map((revision) => (
					<li className="grid min-w-0 gap-2 px-3 py-2" key={revision.id}>
						<div className="flex flex-wrap items-start justify-between gap-3">
							<div className="min-w-0">
								<Text weight="medium">Version {revision.version}</Text>
								{revision.changeSummary && (
									<Text role="label" tone="secondary">
										{revision.changeSummary}
									</Text>
								)}
							</div>
							{head && revision.id !== head.id && (
								<div className="flex gap-2">
									<Button
										size="sm"
										variant="outline"
										aria-label={`Compare version ${revision.version} with the latest`}
										aria-expanded={comparedId === revision.id}
										onClick={() =>
											setComparedId((id) =>
												id === revision.id ? null : revision.id,
											)
										}
									>
										Compare
									</Button>
									{selected && revision.version < selected.current.version && (
										<Button
											size="sm"
											variant="outline"
											aria-label={`Restore version ${revision.version}`}
											onClick={() => {
												restore.reset();
												setConfirmation({
													tediId: selected.id,
													tediName: selected.name,
													current: selected.current,
													target: revision,
												});
											}}
										>
											Restore
										</Button>
									)}
								</div>
							)}
						</div>
						{head && revision.id !== head.id && comparedId === revision.id && (
							<TemplateSetDiff from={revision} to={head} />
						)}
					</li>
				))}
			</Collection>
			{restore.isSuccess && (
				<p role="status">Restored as version {restore.data.version}.</p>
			)}
			<ConfirmDialog
				open={confirmation !== null}
				onOpenChange={(next) => {
					if (!next) setConfirmation(null);
				}}
				title={`Restore version ${confirmation?.target.version ?? ""}?`}
				description={
					confirmation &&
					`This publishes version ${confirmation.target.version} as a new revision and moves ${confirmation.tediName} from version ${confirmation.current.version} to it.`
				}
				confirmLabel="Restore"
				pendingLabel="Restoring…"
				retryLabel="Try again"
				isPending={restore.isPending}
				error={restore.error}
				confirmDisabled={
					roster.isFetching ||
					confirmation?.current.id !== selected?.current.id ||
					confirmation?.tediId !== selected?.id
				}
				onConfirm={() => {
					if (!confirmation) return;
					restore.mutate({
						id: confirmation.current.id,
						targetRevisionId: confirmation.target.id,
						tediId: confirmation.tediId,
						expectedVersion: confirmation.current.version,
					});
				}}
			/>
		</>
	);
}
