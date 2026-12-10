/**
 * Admin › Runtime profiles
 *
 * Lists the organization's runtime profiles and their saved revisions, shows
 * what changed between two revisions, and lets an owner or admin create a
 * profile, publish an edited revision, or restore an older revision. A restore publishes the older config as a new revision and
 * moves one tedi to it; the API refuses stale or foreign pins. It reuses the
 * policy history diff list and revision-picking helper.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RuntimeProfile } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { ArchiveDefinitionButton } from "@/components/archive-definition-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageSection,
	PageTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	PolicyDiffList,
	toggleComparedRevision,
} from "@/components/tedi-policy-history";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import {
	osQueryKeys,
	runtimeProfileDiffQueryOptions,
	runtimeProfileRevisionsQueryOptions,
	runtimeProfilesQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";

export function RuntimeProfileDiff({
	from,
	to,
}: {
	from: RuntimeProfile;
	to: RuntimeProfile;
}) {
	const diff = useQuery(runtimeProfileDiffQueryOptions(from.id, to.id));
	const label = `Changes from version ${formatCount(from.version)} to version ${formatCount(to.version)}`;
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
					error={diff.error}
					onRetry={() => void diff.refetch()}
					retrying={diff.isFetching}
				/>
			) : (
				<PolicyDiffList changes={diff.data.changes} />
			)}
		</section>
	);
}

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

export function AdminRuntimeProfilesPage() {
	const profiles = useQuery(runtimeProfilesQueryOptions());
	const [openId, setOpenId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [publishing, setPublishing] = useState<RuntimeProfile | null>(null);
	const list = profiles.data?.data ?? [];

	return (
		<Page width="md">
			<PageHeader>
				<PageHeading>
					<PageTitle>Runtime profiles</PageTitle>
					<PageDescription>
						The saved settings that decide how a tedi runs. Create a profile,
						publish a new version, compare two versions, or restore an older
						one.
					</PageDescription>
				</PageHeading>
				<PageActions>
					<Button size="sm" onClick={() => setCreating(true)}>
						New runtime profile
					</Button>
				</PageActions>
			</PageHeader>
			<DefinitionRevisionDialog
				open={creating}
				noun="runtime profile"
				bodyLabel="Config"
				onClose={() => setCreating(false)}
				submit={(draft) =>
					osApi.controlPlane.createRuntimeProfile({
						name: draft.name,
						slug: draft.slug,
						description: draft.description || undefined,
						config: draft.body,
					})
				}
			/>
			{publishing && (
				<DefinitionRevisionDialog
					open
					noun="runtime profile"
					bodyLabel="Config"
					current={{
						name: publishing.name,
						description: publishing.description,
						version: publishing.version,
						body: publishing.config,
					}}
					onClose={() => setPublishing(null)}
					submit={(draft) =>
						osApi.controlPlane
							.publishRuntimeProfileRevision({
								id: publishing.id,
								expectedVersion: publishing.version,
								changeSummary: draft.changeSummary || undefined,
								name: draft.name,
								description: draft.description || null,
								config: draft.body,
								status: draft.archive ? "archived" : undefined,
								acknowledgeDependents: draft.acknowledgeDependents,
							})
							.then((revision) => {
								// The new version has a new id; keep its versions open.
								if (openId === publishing.id) setOpenId(revision.id);
								return revision;
							})
					}
				/>
			)}
			<PageSection>
				{profiles.isPending ? (
					<div role="status" aria-label="Loading runtime profiles">
						<ListSkeleton rows={3} />
					</div>
				) : profiles.isError ? (
					<LoadError
						title="The runtime profiles could not be loaded"
						error={profiles.error}
						onRetry={() => void profiles.refetch()}
						retrying={profiles.isFetching}
					/>
				) : list.length === 0 ? (
					<Text as="span" role="label" tone="secondary">
						This organization has no runtime profiles yet.
					</Text>
				) : (
					<ul
						className="m-0 grid list-none gap-2 p-0"
						aria-label="Runtime profiles"
					>
						{list.map((profile) => (
							<Surface
								key={profile.id}
								className="grid min-w-0 gap-2 px-3 py-2.5"
								render={<li />}
							>
								<span className="flex min-w-0 items-center gap-2">
									<span className="grid min-w-0 flex-1 gap-0.5">
										<span className="flex min-w-0 flex-wrap items-center gap-1.5">
											<Text
												as="strong"
												role="body"
												tone="strong"
												weight="medium"
											>
												{profile.name}
											</Text>
											{profile.status !== "active" && (
												<Badge variant="outline">Archived</Badge>
											)}
										</span>
										<Text as="span" role="label" tone="secondary">
											Version {formatCount(profile.version)}
											{profile.description ? ` · ${profile.description}` : ""}
										</Text>
									</span>
									<Button
										size="sm"
										variant="outline"
										aria-expanded={openId === profile.id}
										onClick={() =>
											setOpenId(openId === profile.id ? null : profile.id)
										}
									>
										{openId === profile.id ? "Hide versions" : "Versions"}
									</Button>
									{profile.scope !== "system" &&
										profile.status === "active" && (
											<Button
												size="sm"
												variant="outline"
												onClick={() => setPublishing(profile)}
											>
												Publish version
											</Button>
										)}
									{profile.scope !== "system" &&
										profile.status === "active" && (
											<ArchiveDefinitionButton
												noun="runtime profile"
												name={profile.name}
												archive={(acknowledgeDependents) =>
													osApi.controlPlane.deleteRuntimeProfile({
														id: profile.id,
														acknowledgeDependents,
													})
												}
											/>
										)}
								</span>
								{openId === profile.id && (
									<RuntimeProfileRevisions profile={profile} />
								)}
							</Surface>
						))}
					</ul>
				)}
			</PageSection>
		</Page>
	);
}
