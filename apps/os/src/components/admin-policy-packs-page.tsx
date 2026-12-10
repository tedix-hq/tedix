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
import { ArchiveDefinitionButton } from "@/components/archive-definition-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageSection,
	PageTitle,
} from "@/components/kumo/page";
import { Radio } from "@/components/kumo/radio";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import {
	osQueryKeys,
	policyPackRevisionsQueryOptions,
	policyPacksQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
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

export function AdminPolicyPacksPage() {
	const packs = useQuery(policyPacksQueryOptions());
	const [openId, setOpenId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [publishing, setPublishing] = useState<PolicyPack | null>(null);
	const list = packs.data?.data ?? [];

	return (
		<Page width="md">
			<PageHeader>
				<PageHeading>
					<PageTitle>Policy packs</PageTitle>
					<PageDescription>
						The saved rules that decide what a tedi may do. Create a pack,
						publish a new version, and activate a version for a tedi.
					</PageDescription>
				</PageHeading>
				<PageActions>
					<Button size="sm" onClick={() => setCreating(true)}>
						New policy pack
					</Button>
				</PageActions>
			</PageHeader>
			<DefinitionRevisionDialog
				open={creating}
				noun="policy pack"
				bodyLabel="Definition"
				onClose={() => setCreating(false)}
				submit={(draft) =>
					osApi.controlPlane.createPolicyPack({
						name: draft.name,
						slug: draft.slug,
						description: draft.description || undefined,
						definition: draft.body,
					})
				}
			/>
			{publishing && (
				<DefinitionRevisionDialog
					open
					noun="policy pack"
					bodyLabel="Definition"
					current={{
						name: publishing.name,
						description: publishing.description,
						version: publishing.version,
						body: publishing.definition,
					}}
					onClose={() => setPublishing(null)}
					submit={(draft) =>
						osApi.controlPlane
							.publishPolicyPackRevision({
								id: publishing.id,
								expectedVersion: publishing.version,
								changeSummary: draft.changeSummary || undefined,
								name: draft.name,
								description: draft.description || null,
								definition: draft.body,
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
				{packs.isPending ? (
					<div role="status" aria-label="Loading policy packs">
						<ListSkeleton rows={3} />
					</div>
				) : packs.isError ? (
					<LoadError
						title="The policy packs could not be loaded"
						error={packs.error}
						onRetry={() => void packs.refetch()}
						retrying={packs.isFetching}
					/>
				) : list.length === 0 ? (
					<Text as="span" role="label" tone="secondary">
						This organization has no policy packs yet.
					</Text>
				) : (
					<ul
						className="m-0 grid list-none gap-2 p-0"
						aria-label="Policy packs"
					>
						{list.map((pack) => (
							<Surface
								key={pack.id}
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
												{pack.name}
											</Text>
											{pack.scope === "system" && (
												<Badge variant="outline">Shared by Tedix</Badge>
											)}
											{pack.status !== "active" && (
												<Badge variant="outline">Archived</Badge>
											)}
										</span>
										<Text as="span" role="label" tone="secondary">
											Version {formatCount(pack.version)}
											{pack.description ? ` · ${pack.description}` : ""}
										</Text>
									</span>
									<Button
										size="sm"
										variant="outline"
										aria-expanded={openId === pack.id}
										onClick={() =>
											setOpenId(openId === pack.id ? null : pack.id)
										}
									>
										{openId === pack.id ? "Hide versions" : "Versions"}
									</Button>
									{pack.scope !== "system" && pack.status === "active" && (
										<Button
											size="sm"
											variant="outline"
											onClick={() => setPublishing(pack)}
										>
											Publish version
										</Button>
									)}
									{pack.scope !== "system" && pack.status === "active" && (
										<ArchiveDefinitionButton
											noun="policy pack"
											name={pack.name}
											archive={(acknowledgeDependents) =>
												osApi.controlPlane.deletePolicyPack({
													id: pack.id,
													acknowledgeDependents,
												})
											}
										/>
									)}
								</span>
								{openId === pack.id && <PolicyPackRevisions pack={pack} />}
							</Surface>
						))}
					</ul>
				)}
			</PageSection>
		</Page>
	);
}
