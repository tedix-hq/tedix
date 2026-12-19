import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RuntimeProfile } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { RuntimeProfileDiff } from "@/components/runtime-profile-diff";
import { toggleComparedRevision } from "@/components/tedi-policy-history";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	runtimeProfileRevisionsQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { absoluteTime, relativeTime } from "@/lib/time";

/** Revisions of one profile, newest first, with compare and restore. */
export function RuntimeProfileRevisions({
	profile,
}: {
	profile: RuntimeProfile;
}) {
	const queryClient = useQueryClient();
	const revisions = useQuery(runtimeProfileRevisionsQueryOptions(profile.id));
	const roster = useQuery(tediRosterQueryOptions(100));
	const [compared, setCompared] = useState<string[]>([]);
	const [restoreTarget, setRestoreTarget] = useState<RuntimeProfile | null>(
		null,
	);
	const [restored, setRestored] = useState<RuntimeProfile | null>(null);

	const list = revisions.data?.data ?? [];
	const byId = new Map(list.map((revision) => [revision.id, revision]));
	// A restore rebinds one tedi, so it starts from a revision a tedi is on.
	const pinned = (roster.data?.data ?? []).flatMap((tedi) => {
		const revision = tedi.runtimeProfileId
			? byId.get(tedi.runtimeProfileId)
			: undefined;
		return revision ? [{ tedi, revision }] : [];
	});
	const target = pinned[0];
	const comparedPair = compared
		.map((id) => byId.get(id))
		.filter((revision): revision is RuntimeProfile => revision !== undefined)
		.sort((a, b) => a.version - b.version);

	const restore = useMutation({
		mutationFn: (input: {
			current: RuntimeProfile;
			target: RuntimeProfile;
			tediId: string;
		}) =>
			osApi.controlPlane.rollbackRuntimeProfileRevision({
				id: input.current.id,
				targetRevisionId: input.target.id,
				tediId: input.tediId,
				expectedVersion: input.current.version,
				changeSummary: `Restored version ${input.target.version}`,
			}),
		onSuccess: (revision) => {
			setRestoreTarget(null);
			setRestored(revision);
			setCompared([]);
		},
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.controlPlane() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});

	if (revisions.isPending) {
		return (
			<div role="status" aria-label="Loading revisions">
				<ListSkeleton rows={2} />
			</div>
		);
	}
	if (revisions.isError) {
		return (
			<LoadError
				title="The revisions could not be loaded"
				error={revisions.error}
				onRetry={() => void revisions.refetch()}
				retrying={revisions.isFetching}
			/>
		);
	}
	return (
		<>
			<Text as="span" role="label" tone="secondary">
				{formatCount(list.length)} {list.length === 1 ? "version" : "versions"}.
				Tick two to see what changed between them.
			</Text>
			<ul
				className="m-0 grid list-none gap-1.5 p-0"
				aria-label={`${profile.name} versions`}
			>
				{list.map((revision) => {
					const time = revision.publishedAt;
					const inUse = pinned.some(
						(entry) => entry.revision.id === revision.id,
					);
					return (
						<Surface
							key={revision.id}
							className="flex min-w-0 items-start gap-3 px-3 py-2.5"
							render={<li />}
						>
							<Checkbox
								className="mt-0.5"
								aria-label={`Compare version ${revision.version}`}
								checked={compared.includes(revision.id)}
								onCheckedChange={(checked) =>
									setCompared((prev) =>
										toggleComparedRevision(prev, revision.id, checked),
									)
								}
							/>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<span className="flex min-w-0 flex-wrap items-center gap-1.5">
									<Text as="strong" role="body" tone="strong" weight="medium">
										Version {formatCount(revision.version)}
									</Text>
									{inUse && <Badge variant="success">In use</Badge>}
									{revision.rollbackOfRevisionId && (
										<Badge variant="outline">Restored</Badge>
									)}
								</span>
								<Text as="span" role="label" tone="secondary">
									{revision.changeSummary ?? "No change summary"}
									{time ? (
										<>
											{" · "}
											<time dateTime={time} title={absoluteTime(time)}>
												{relativeTime(time)}
											</time>
										</>
									) : null}
								</Text>
							</span>
							{target && revision.version < target.revision.version && (
								<Button
									size="sm"
									variant="outline"
									className="shrink-0"
									onClick={() => {
										restore.reset();
										setRestoreTarget(revision);
									}}
								>
									Restore
								</Button>
							)}
						</Surface>
					);
				})}
			</ul>
			{!target && (
				<Text as="span" role="label" tone="secondary">
					No tedi uses this profile, so there is nothing to restore it for.
				</Text>
			)}
			{restored && (
				<p role="status" className="m-0">
					<Text as="span" role="label" tone="secondary">
						Restored as version {formatCount(restored.version)}.
					</Text>
				</p>
			)}
			{comparedPair.length === 2 && comparedPair[0] && comparedPair[1] && (
				<Surface className="px-3 py-2.5">
					<RuntimeProfileDiff from={comparedPair[0]} to={comparedPair[1]} />
				</Surface>
			)}
			<ConfirmDialog
				open={restoreTarget !== null}
				onOpenChange={(open) => {
					if (!open) setRestoreTarget(null);
				}}
				title={`Restore version ${restoreTarget?.version ?? ""}?`}
				description={
					target
						? `The config from version ${restoreTarget?.version ?? ""} is published as a new version, and ${target.tedi.displayName ?? target.tedi.name} moves to it. Other tedis keep the version they use now. These are the changes from what it uses today:`
						: ""
				}
				confirmLabel="Restore"
				pendingLabel="Restoring…"
				retryLabel="Try again"
				isPending={restore.isPending}
				error={restore.error}
				onConfirm={() => {
					if (restoreTarget && target)
						restore.mutate({
							current: target.revision,
							target: restoreTarget,
							tediId: target.tedi.id,
						});
				}}
			>
				{restoreTarget && target && (
					<RuntimeProfileDiff from={target.revision} to={restoreTarget} />
				)}
			</ConfirmDialog>
		</>
	);
}
