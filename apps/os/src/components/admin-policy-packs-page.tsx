/**
 * Admin › Policy packs
 *
 * Lists the policy packs the organization can use and each pack's saved
 * versions. An admin can create a pack, publish an edited version of one,
 * and activate a version for one tedi: that tedi then
 * follows the version's rules. The API checks that the viewer may do this,
 * that the version is published and active, and that the tedi's current pin
 * has not changed since this page loaded.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { ArchiveDefinitionDialog } from "@/components/archive-definition-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { Radio } from "@/components/kumo/radio";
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
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	policyPackRevisionsQueryOptions,
	policyPacksQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** What a finished activation tells the admin; it can apply yet not verify. */
export function activationMessage(
	result: { reconciled: boolean; error: string | null },
	tediName: string,
	version: number,
): string {
	if (result.reconciled && result.error === null) {
		return `${tediName} now uses version ${formatCount(version)}.`;
	}
	return `${tediName} was moved to version ${formatCount(version)}, but Tedix could not confirm the change took effect${result.error ? `: ${result.error}` : "."}`;
}

/** Versions of one policy pack, newest first, each with Activate. */
export function PolicyPackRevisions({ pack }: { pack: PolicyPack }) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization.id;
	const revisions = useQuery(policyPackRevisionsQueryOptions(pack.id));
	const roster = useQuery(tediRosterQueryOptions(100));
	const [activateTarget, setActivateTarget] = useState<PolicyPack | null>(null);
	const [tediId, setTediId] = useState<string | null>(null);
	const [message, setMessage] = useState<string | null>(null);

	const list = revisions.data?.data ?? [];
	const tedis = roster.data?.data ?? [];
	type RosterTedi = (typeof tedis)[number];
	const tediName = (tedi: RosterTedi) => tedi.displayName ?? tedi.name;
	const chosen = tedis.find((tedi) => tedi.id === tediId);

	const activate = useMutation({
		mutationFn: (input: {
			revision: PolicyPack;
			tedi: RosterTedi;
			organizationId: string;
		}) =>
			osApi.controlPlane.activatePolicyPackRevision({
				id: input.revision.id,
				organizationId: input.organizationId,
				tediId: input.tedi.id,
				expectedRevisionId: input.tedi.policyPackId ?? null,
				changeReason: `Activated ${input.revision.name} version ${input.revision.version} for ${tediName(input.tedi)}`,
			}),
		onSuccess: (result, input) => {
			setActivateTarget(null);
			setTediId(null);
			setMessage(
				activationMessage(result, tediName(input.tedi), input.revision.version),
			);
		},
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.controlPlane() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});

	if (revisions.isPending) {
		return (
			<div role="status" aria-label="Loading versions">
				<ListSkeleton rows={2} />
			</div>
		);
	}
	if (revisions.isError) {
		return (
			<LoadError
				title="The versions could not be loaded"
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
			</Text>
			<ul
				className="m-0 grid list-none gap-1.5 p-0"
				aria-label={`${pack.name} versions`}
			>
				{list.map((revision) => {
					const time = revision.publishedAt;
					const users = tedis.filter(
						(tedi) => tedi.policyPackId === revision.id,
					);
					const [firstUser] = users;
					return (
						<Surface
							key={revision.id}
							className="flex min-w-0 items-start gap-3 px-3 py-2.5"
							render={<li />}
						>
							<span className="grid min-w-0 flex-1 gap-0.5">
								<span className="flex min-w-0 flex-wrap items-center gap-1.5">
									<Text as="strong" role="body" tone="strong" weight="medium">
										Version {formatCount(revision.version)}
									</Text>
									{firstUser && (
										<Badge variant="success">
											In use by{" "}
											{users.length === 1
												? tediName(firstUser)
												: `${formatCount(users.length)} tedis`}
										</Badge>
									)}
									{revision.status !== "active" && (
										<Badge variant="outline">Not active</Badge>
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
							{revision.status === "active" && revision.target !== "app" && (
								<Button
									size="sm"
									variant="outline"
									className="shrink-0"
									onClick={() => {
										activate.reset();
										setTediId(null);
										setActivateTarget(revision);
									}}
								>
									Activate
								</Button>
							)}
						</Surface>
					);
				})}
			</ul>
			{message && (
				<p role="status" className="m-0">
					<Text as="span" role="label" tone="secondary">
						{message}
					</Text>
				</p>
			)}
			<ConfirmDialog
				open={activateTarget !== null}
				onOpenChange={(open) => {
					if (!open) setActivateTarget(null);
				}}
				title={`Activate version ${activateTarget?.version ?? ""}?`}
				description="Pick the tedi that should follow this version's rules. Other tedis keep the version they use now."
				confirmLabel="Activate"
				pendingLabel="Activating…"
				retryLabel="Try again"
				isPending={activate.isPending}
				confirmDisabled={!chosen || !organizationId}
				error={activate.error}
				onConfirm={() => {
					if (activateTarget && chosen && organizationId)
						activate.mutate({
							revision: activateTarget,
							tedi: chosen,
							organizationId,
						});
				}}
			>
				{roster.isPending ? (
					<div role="status" aria-label="Loading tedis">
						<ListSkeleton rows={2} />
					</div>
				) : roster.isError ? (
					<LoadError
						title="The tedis could not be loaded"
						error={roster.error}
						onRetry={() => void roster.refetch()}
						retrying={roster.isFetching}
					/>
				) : tedis.length === 0 ? (
					<Text as="span" role="label" tone="secondary">
						There are no tedis to activate this for.
					</Text>
				) : (
					<Radio.Group<string | null>
						legend="Tedi"
						value={tediId}
						onValueChange={setTediId}
					>
						{tedis.map((tedi) => {
							const already = tedi.policyPackId === activateTarget?.id;
							return (
								<Radio.Item
									key={tedi.id}
									value={tedi.id}
									label={tediName(tedi)}
									disabled={already}
									description={
										already ? "Already uses this version" : undefined
									}
								/>
							);
						})}
					</Radio.Group>
				)}
			</ConfirmDialog>
		</>
	);
}

function PolicyPackIdentity({ pack }: { pack: PolicyPack }) {
	return (
		<span className="grid min-w-0 max-w-md gap-0.5">
			<Text
				as="strong"
				role="body"
				tone="strong"
				weight="medium"
				truncate
				title={pack.name}
			>
				{pack.name}
			</Text>
			{pack.description ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					truncate
					title={pack.description}
				>
					{pack.description}
				</Text>
			) : null}
		</span>
	);
}

function PolicyPackStatus({ pack }: { pack: PolicyPack }) {
	return pack.status === "active" ? (
		<Badge variant="secondary">Active</Badge>
	) : (
		<Badge variant="outline">Archived</Badge>
	);
}

function PolicyPackOwner({ pack }: { pack: PolicyPack }) {
	return pack.scope === "system" ? "Shared by Tedix" : "This organization";
}

function PolicyPackLastPublished({ pack }: { pack: PolicyPack }) {
	const published = pack.publishedAt ?? pack.updatedAt;
	if (!published) return null;
	const time = normalizeD1Timestamp(published);
	return (
		<time dateTime={time} title={absoluteTime(time)}>
			{relativeTime(time)}
		</time>
	);
}

const policyPackColumns: TableColumn<PolicyPack>[] = [
	{
		header: "Policy pack",
		accessor: (pack) => <PolicyPackIdentity pack={pack} />,
	},
	{ header: "Status", accessor: (pack) => <PolicyPackStatus pack={pack} /> },
	{
		header: "Owner",
		cellClassName: "text-kumo-subtle",
		accessor: (pack) => <PolicyPackOwner pack={pack} />,
	},
	{
		header: "Version",
		align: "right",
		accessor: (pack) => formatCount(pack.version),
	},
	{
		header: "Last published",
		align: "right",
		cellClassName: "text-kumo-subtle",
		accessor: (pack) => <PolicyPackLastPublished pack={pack} />,
	},
];

export function AdminPolicyPacksPage() {
	const packs = useQuery(policyPacksQueryOptions());
	const [revision, setRevision] = useState<{
		open: boolean;
		publishing: PolicyPack | null;
	}>({ open: false, publishing: null });
	const { publishing } = revision;
	const [versionsPack, setVersionsPack] = useState<PolicyPack | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [archivePack, setArchivePack] = useState<PolicyPack | null>(null);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [query, setQuery] = useState("");
	const all = packs.data?.data ?? [];
	const needle = query.trim().toLowerCase();
	const list = all.filter((pack) =>
		[pack.name, pack.description ?? "", pack.slug].some((value) =>
			value.toLowerCase().includes(needle),
		),
	);

	const rowActions = (pack: PolicyPack) => {
		const editable = pack.scope !== "system" && pack.status === "active";
		return (
			<>
				<DropdownMenuItem
					onClick={() => {
						setVersionsPack(pack);
						setVersionsOpen(true);
					}}
				>
					View versions
				</DropdownMenuItem>
				{editable ? (
					<DropdownMenuItem
						onClick={() => setRevision({ open: true, publishing: pack })}
					>
						Publish version
					</DropdownMenuItem>
				) : null}
				{editable ? (
					<DropdownMenuItem
						onClick={() => {
							setArchivePack(pack);
							setArchiveOpen(true);
						}}
					>
						Archive
					</DropdownMenuItem>
				) : null}
			</>
		);
	};

	return (
		<PageShell
			width="bleed"
			title="Policy packs"
			description="The saved rules that decide what a tedi may do. Create a pack, publish a new version, and activate a version for a tedi."
			actions={
				<Button onClick={() => setRevision({ open: true, publishing: null })}>
					New policy pack
				</Button>
			}
		>
			<DefinitionRevisionDialog
				open={revision.open}
				noun="policy pack"
				bodyLabel="Definition"
				current={
					publishing
						? {
								name: publishing.name,
								description: publishing.description,
								version: publishing.version,
								body: publishing.definition,
							}
						: undefined
				}
				onClose={() => setRevision((session) => ({ ...session, open: false }))}
				submit={(draft) => {
					if (publishing) {
						return osApi.controlPlane.publishPolicyPackRevision({
							id: publishing.id,
							expectedVersion: publishing.version,
							changeSummary: draft.changeSummary || undefined,
							name: draft.name,
							description: draft.description || null,
							definition: draft.body,
							status: draft.archive ? "archived" : undefined,
							acknowledgeDependents: draft.acknowledgeDependents,
						});
					}
					return osApi.controlPlane.createPolicyPack({
						name: draft.name,
						slug: draft.slug,
						description: draft.description || undefined,
						definition: draft.body,
					});
				}}
			/>
			<ArchiveDefinitionDialog
				open={archiveOpen}
				onOpenChange={setArchiveOpen}
				noun="policy pack"
				name={archivePack?.name ?? ""}
				archive={(acknowledgeDependents) =>
					osApi.controlPlane.deletePolicyPack({
						id: archivePack?.id ?? "",
						acknowledgeDependents,
					})
				}
			/>
			<Sheet open={versionsOpen} onOpenChange={setVersionsOpen}>
				<SheetContent size="lg">
					<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
						<SheetTitle className="wrap-anywhere">
							{versionsPack?.name}
						</SheetTitle>
						<SheetDescription>
							Saved versions, newest first. Activate one for a tedi.
						</SheetDescription>
					</SheetHeader>
					<div className="grid gap-3 px-4 py-4 sm:px-6 sm:py-5">
						{versionsPack ? <PolicyPackRevisions pack={versionsPack} /> : null}
					</div>
				</SheetContent>
			</Sheet>
			<ListLayout
				toolbar={
					<SearchInput
						aria-label="Search policy packs"
						placeholder="Search by name"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						containerClassName="w-full lg:max-w-md"
					/>
				}
			>
				{packs.isError && !packs.data ? (
					<LoadError
						title="The policy packs could not be loaded"
						error={packs.error}
						onRetry={() => void packs.refetch()}
						retrying={packs.isFetching}
					/>
				) : (
					<DataTable
						data={list}
						columns={policyPackColumns}
						rowKey="id"
						scrollLabel="Policy packs"
						isLoading={packs.isPending}
						emptyTitle={
							all.length ? "No matching policy packs" : "No policy packs yet"
						}
						emptyMessage={
							all.length
								? "Try another name."
								: "Choose New policy pack to create the first one."
						}
						rowActions={rowActions}
						rowActionsLabel={(pack) => `More actions for ${pack.name}`}
						collectionItem={(pack) => (
							<li className="flex items-start gap-2 p-3">
								<div className="grid min-w-0 flex-1 gap-2">
									<PolicyPackIdentity pack={pack} />
									<div className="flex flex-wrap items-center gap-2 type-tedix-caption text-kumo-subtle">
										<PolicyPackStatus pack={pack} />
										<span>Version {formatCount(pack.version)}</span>
										<span>
											<PolicyPackOwner pack={pack} />
										</span>
										<PolicyPackLastPublished pack={pack} />
									</div>
								</div>
								<RowActionsMenu label={`More actions for ${pack.name}`}>
									{rowActions(pack)}
								</RowActionsMenu>
							</li>
						)}
					/>
				)}
			</ListLayout>
		</PageShell>
	);
}
