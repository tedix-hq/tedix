/**
 * Admin › Agent settings profiles
 *
 * Lists the organization's agent settings profiles and their saved revisions, shows
 * what changed between two revisions, and lets an owner or admin create a
 * profile, publish an edited revision, or restore an older revision.
 */

import { useQuery } from "@tanstack/react-query";
import type { RuntimeProfile } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { ArchiveDefinitionDialog } from "@/components/archive-definition-button";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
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
import { Text } from "@/components/kumo/text";
import { RuntimeProfileRevisions } from "@/components/runtime-profile-revisions";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { runtimeProfilesQueryOptions } from "@/lib/query-options/tedis";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";

function ProfileIdentity({
	profile,
	onOpenVersions,
}: {
	profile: RuntimeProfile;
	onOpenVersions: (profile: RuntimeProfile) => void;
}) {
	return (
		<div className="grid min-w-0 gap-0.5">
			<Button
				type="button"
				variant="link"
				multiline
				className="w-fit max-w-full justify-self-start break-words text-start"
				onClick={() => onOpenVersions(profile)}
			>
				{profile.name}
			</Button>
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
	const [revision, setRevision] = useState<{
		open: boolean;
		publishing: RuntimeProfile | null;
	}>({ open: false, publishing: null });
	const { publishing } = revision;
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
					<DropdownMenuItem
						onClick={() => setRevision({ open: true, publishing: profile })}
					>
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
			title="Agent settings profiles"
			description="The saved settings that decide how a tedi runs. Create a profile, publish a new version, compare two versions, or restore an older one."
		>
			<ListLayout
				toolbar={
					<>
						<SearchInput
							aria-label="Search agent settings profiles"
							placeholder="Search by name or description"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
							containerClassName="w-full lg:max-w-md"
						/>
						<Button
							className="self-start"
							onClick={() => setRevision({ open: true, publishing: null })}
						>
							New agent settings profile
						</Button>
					</>
				}
			>
				{profiles.isError && !profiles.data ? (
					<LoadError
						title="The agent settings profiles could not be loaded"
						error={profiles.error}
						onRetry={() => void profiles.refetch()}
						retrying={profiles.isFetching}
					/>
				) : (
					<DataTable
						data={filtered}
						columns={columns}
						rowKey="id"
						scrollLabel="Agent settings profiles"
						isLoading={profiles.isPending}
						emptyTitle={
							list.length
								? "No matching agent settings profiles"
								: "No agent settings profiles yet"
						}
						emptyMessage={
							list.length
								? "Try another name or description."
								: "Choose New agent settings profile to create the first one."
						}
						rowActions={actions}
						rowActionsLabel={(profile) => `More actions for ${profile.name}`}
						collectionLabel="Agent settings profiles"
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
				open={revision.open}
				noun="agent settings profile"
				bodyLabel="Settings"
				current={
					publishing
						? {
								name: publishing.name,
								description: publishing.description,
								version: publishing.version,
								body: publishing.config,
							}
						: undefined
				}
				onClose={() => setRevision((session) => ({ ...session, open: false }))}
				submit={(draft) => {
					if (publishing) {
						return osApi.controlPlane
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
							});
					}
					return osApi.controlPlane.createRuntimeProfile({
						name: draft.name,
						slug: draft.slug,
						description: draft.description || undefined,
						config: draft.body,
					});
				}}
			/>
			{archiveTarget && (
				<ArchiveDefinitionDialog
					key={archiveTarget.id}
					noun="agent settings profile"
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
							Saved versions of this agent settings profile.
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
