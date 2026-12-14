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
import { ArchiveDefinitionDialog } from "@/components/archive-definition-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	PolicyDiffList,
	toggleComparedRevision,
} from "@/components/tedi-policy-history";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	runtimeProfileDiffQueryOptions,
	runtimeProfileRevisionsQueryOptions,
	runtimeProfilesQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";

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

function ProfileIdentity({
	profile,
	onOpenVersions,
}: {
	profile: RuntimeProfile;
	onOpenVersions: (profile: RuntimeProfile) => void;
}) {
	return (
		<div className="grid min-w-0 gap-0.5">
			<button
				type="button"
				className="w-fit max-w-full justify-self-start break-words rounded-md text-start font-medium text-kumo-default hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus type-tedix-body"
				onClick={() => onOpenVersions(profile)}
			>
				{profile.name}
			</button>
			{profile.description ? (
				<Text as="span" role="label" tone="secondary" className="break-words">
					{profile.description}
				</Text>
			) : null}
		</div>
	);
}

function ProfileStatus({ profile }: { profile: RuntimeProfile }) {
	return (
		<span className="flex flex-wrap items-center gap-1.5">
			<Badge variant={profile.status === "active" ? "success" : "outline"}>
				{profile.status === "active" ? "Active" : "Archived"}
			</Badge>
			{profile.scope === "system" && <Badge variant="outline">Built in</Badge>}
		</span>
	);
}

function ProfileUpdated({ profile }: { profile: RuntimeProfile }) {
	const time = profile.publishedAt ?? profile.updatedAt;
	if (!time) return null;
	const iso = normalizeD1Timestamp(time);
	return (
		<time dateTime={iso} title={absoluteTime(iso)}>
			{relativeTime(iso)}
		</time>
	);
}

function canEdit(profile: RuntimeProfile) {
	return profile.scope !== "system" && profile.status === "active";
}

export function AdminRuntimeProfilesPage() {
	useOsFormattingPreferences();
	const profiles = useQuery(runtimeProfilesQueryOptions());
	const [versions, setVersions] = useState<RuntimeProfile | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [creating, setCreating] = useState(false);
	const [publishing, setPublishing] = useState<RuntimeProfile | null>(null);
	const [archiveTarget, setArchiveTarget] = useState<RuntimeProfile | null>(
		null,
	);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [search, setSearch] = useState("");
	const list = profiles.data?.data ?? [];
	const query = search.trim().toLowerCase();
	const filtered = list.filter((profile) =>
		[profile.name, profile.slug, profile.description ?? ""].some((value) =>
			value.toLowerCase().includes(query),
		),
	);

	const openVersions = (profile: RuntimeProfile) => {
		setVersions(profile);
		setVersionsOpen(true);
	};
	const actions = (profile: RuntimeProfile) => (
		<>
			<DropdownMenuItem onClick={() => openVersions(profile)}>
				Versions
			</DropdownMenuItem>
			{canEdit(profile) && (
				<>
					<DropdownMenuItem onClick={() => setPublishing(profile)}>
						Publish version
					</DropdownMenuItem>
					<DropdownMenuItem
						variant="destructive"
						onClick={() => {
							setArchiveTarget(profile);
							setArchiveOpen(true);
						}}
					>
						Archive
					</DropdownMenuItem>
				</>
			)}
		</>
	);
	const columns: TableColumn<RuntimeProfile>[] = [
		{
			header: "Profile",
			accessor: (profile) => (
				<ProfileIdentity profile={profile} onOpenVersions={openVersions} />
			),
		},
		{
			header: "Status",
			accessor: (profile) => <ProfileStatus profile={profile} />,
		},
		{
			header: "Version",
			cellClassName: "text-kumo-subtle",
			accessor: (profile) => formatCount(profile.version),
		},
		{
			header: "Last changed",
			align: "right",
			cellClassName: "text-kumo-subtle",
			accessor: (profile) => <ProfileUpdated profile={profile} />,
		},
	];

	return (
		<PageShell
			title="Runtime profiles"
			description="The saved settings that decide how a tedi runs. Create a profile, publish a new version, compare two versions, or restore an older one."
		>
			<ListLayout
				toolbar={
					<>
						<SearchInput
							aria-label="Search runtime profiles"
							placeholder="Search by name or description"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
							containerClassName="w-full lg:max-w-md"
						/>
						<Button className="self-start" onClick={() => setCreating(true)}>
							New runtime profile
						</Button>
					</>
				}
			>
				{profiles.isError && !profiles.data ? (
					<LoadError
						title="The runtime profiles could not be loaded"
						error={profiles.error}
						onRetry={() => void profiles.refetch()}
						retrying={profiles.isFetching}
					/>
				) : (
					<DataTable
						data={filtered}
						columns={columns}
						rowKey="id"
						scrollLabel="Runtime profiles"
						isLoading={profiles.isPending}
						emptyTitle={
							list.length
								? "No matching runtime profiles"
								: "No runtime profiles yet"
						}
						emptyMessage={
							list.length
								? "Try another name or description."
								: "Choose New runtime profile to create the first one."
						}
						rowActions={actions}
						rowActionsLabel={(profile) => `More actions for ${profile.name}`}
						collectionLabel="Runtime profiles"
						collectionItem={(profile) => (
							<li className="flex items-start gap-2 p-3">
								<div className="grid min-w-0 flex-1 gap-2">
									<ProfileIdentity
										profile={profile}
										onOpenVersions={openVersions}
									/>
									<div className="flex flex-wrap items-center gap-2 type-tedix-caption text-kumo-subtle">
										<ProfileStatus profile={profile} />
										<span>Version {formatCount(profile.version)}</span>
										<ProfileUpdated profile={profile} />
									</div>
								</div>
								<RowActionsMenu label={`More actions for ${profile.name}`}>
									{actions(profile)}
								</RowActionsMenu>
							</li>
						)}
					/>
				)}
			</ListLayout>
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
								if (versions?.id === publishing.id) setVersions(revision);
								return revision;
							})
					}
				/>
			)}
			{archiveTarget && (
				<ArchiveDefinitionDialog
					key={archiveTarget.id}
					noun="runtime profile"
					name={archiveTarget.name}
					open={archiveOpen}
					onOpenChange={setArchiveOpen}
					archive={(acknowledgeDependents) =>
						osApi.controlPlane.deleteRuntimeProfile({
							id: archiveTarget.id,
							acknowledgeDependents,
						})
					}
				/>
			)}
			<Sheet open={versionsOpen} onOpenChange={setVersionsOpen}>
				<SheetContent size="lg">
					<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
						<SheetTitle className="wrap-anywhere">
							{versions?.name ?? "Versions"}
						</SheetTitle>
						<SheetDescription>
							Saved versions of this runtime profile.
						</SheetDescription>
					</SheetHeader>
					<div className="grid gap-3 px-4 py-4 sm:px-6 sm:py-5">
						{versions && <RuntimeProfileRevisions profile={versions} />}
					</div>
				</SheetContent>
			</Sheet>
		</PageShell>
	);
}
