import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { type ReactNode, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	PolicyDiff,
	toggleComparedRevision,
} from "@/components/tedi-policy-diff";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	policyPackRevisionsQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { absoluteTime, relativeTime } from "@/lib/time";

export {
	PolicyDiffList,
	policyDiffPathLabel,
	policyValueLabel,
	toggleComparedRevision,
} from "@/components/tedi-policy-diff";

function PolicyHistoryEmpty({
	title,
	description,
}: {
	title: string;
	description: string;
}) {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<ClockCounterClockwise size={20} />
				</EmptyMedia>
				<EmptyTitle>{title}</EmptyTitle>
				<EmptyDescription>{description}</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

/** Why restore is unavailable for this viewer and pin, or null when it is. */
export function restoreUnavailableReason({
	canManage,
	current,
	newest,
}: {
	canManage: boolean;
	current: PolicyPack;
	newest: PolicyPack | undefined;
}): string | null {
	if (!canManage) return "Only an owner or admin can restore an older version.";
	if (current.scope !== "organization") {
		return "This tedi uses a policy pack shared by Tedix. You can review its history here, but only Tedix can change it.";
	}
	if (newest && newest.id !== current.id) {
		return `This tedi is on version ${formatCount(current.version)}, but version ${formatCount(newest.version)} is newer. A restore starts from the newest version, so it is not offered here.`;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Section component
// ---------------------------------------------------------------------------

/**
 * The versions of the policy pack this tedi is pinned to. Picking two shows
 * what changed; an owner or admin can restore an older version, which
 * publishes its rules as a new version and moves only this tedi to it.
 * Restore is gated by `settings:manage`, the permission the rollback route
 * checks; the server still refuses shared (system) packs and stale pins.
 */
export function TediPolicyHistory({
	tediId,
	tediName,
}: {
	tediId: string;
	tediName: string;
}) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const canManage =
		context.data?.authority.permissions.includes("settings:manage") ?? false;
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const policyPackId = tedi.data?.policyPackId ?? null;
	const revisions = useQuery({
		...policyPackRevisionsQueryOptions(policyPackId ?? ""),
		enabled: policyPackId !== null,
	});
	const [compared, setCompared] = useState<string[]>([]);
	const [restoreTarget, setRestoreTarget] = useState<PolicyPack | null>(null);
	const [restored, setRestored] = useState<PolicyPack | null>(null);

	const list = revisions.data?.data ?? [];
	const current = list.find((revision) => revision.id === policyPackId);
	const byId = new Map(list.map((revision) => [revision.id, revision]));
	const comparedPair = compared
		.map((id) => byId.get(id))
		.filter((revision): revision is PolicyPack => revision !== undefined)
		.sort((a, b) => a.version - b.version);
	const unavailable = current
		? restoreUnavailableReason({ canManage, current, newest: list[0] })
		: null;

	const restore = useMutation({
		mutationFn: (input: { current: PolicyPack; target: PolicyPack }) =>
			osApi.controlPlane.rollbackPolicyPackRevision({
				id: input.current.id,
				targetRevisionId: input.target.id,
				tediId,
				expectedVersion: input.current.version,
				changeSummary: `Restored version ${input.target.version} for ${tediName}`,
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
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.auditByResource(),
				}),
			]),
	});

	let body: ReactNode;
	if (tedi.isPending || (policyPackId !== null && revisions.isPending)) {
		body = (
			<div role="status" aria-label="Loading policy history">
				<ListSkeleton rows={2} />
			</div>
		);
	} else if (tedi.isError) {
		body = (
			<LoadError
				title="The policy history could not be loaded"
				error={tedi.error}
				onRetry={() => void tedi.refetch()}
				retrying={tedi.isFetching}
			/>
		);
	} else if (policyPackId === null) {
		body = (
			<PolicyHistoryEmpty
				title="No policy pack"
				description="This tedi has no policy pack, so there is no history to show."
			/>
		);
	} else if (revisions.isError) {
		body = (
			<LoadError
				title={
					isAuthorizationError(revisions.error)
						? "Only an owner or admin can see this tedi's policy history"
						: "The policy history could not be loaded"
				}
				error={revisions.error}
				onRetry={() => void revisions.refetch()}
				retrying={revisions.isFetching}
			/>
		);
	} else if (!current) {
		body = (
			<PolicyHistoryEmpty
				title="Policy pack not found"
				description="This tedi points to a policy pack version that could not be found."
			/>
		);
	} else {
		body = (
			<>
				<Text as="span" role="label" tone="secondary">
					{current.name} · {formatCount(list.length)}{" "}
					{list.length === 1 ? "version" : "versions"}. Tick two to see what
					changed between them.
				</Text>
				<ul
					className="m-0 grid list-none gap-1.5 p-0"
					aria-label="Policy versions"
				>
					{list.map((revision) => {
						const source = revision.rollbackOfRevisionId
							? byId.get(revision.rollbackOfRevisionId)
							: undefined;
						const time = revision.publishedAt;
						return (
							<Surface
								key={revision.id}
								data-revision-id={revision.id}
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
										{revision.id === current.id && (
											<Badge variant="success">In use by {tediName}</Badge>
										)}
										{revision.rollbackOfRevisionId && (
											<Badge variant="outline">
												{source
													? `Restored from version ${formatCount(source.version)}`
													: "Restored"}
											</Badge>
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
								{unavailable === null && revision.version < current.version && (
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
				{unavailable && (
					<Text as="span" role="label" tone="secondary">
						{unavailable}
					</Text>
				)}
				{restored && (
					<p role="status" className="m-0">
						<Text as="span" role="label" tone="secondary">
							Restored as version {formatCount(restored.version)}. {tediName}{" "}
							now uses it.
						</Text>
					</p>
				)}
				{comparedPair.length === 2 && comparedPair[0] && comparedPair[1] && (
					<Surface className="px-3 py-2.5">
						<PolicyDiff
							from={comparedPair[0]}
							to={comparedPair[1]}
							label={`Changes from version ${formatCount(comparedPair[0].version)} to version ${formatCount(comparedPair[1].version)}`}
						/>
					</Surface>
				)}
				<ConfirmDialog
					open={restoreTarget !== null}
					onOpenChange={(open) => {
						if (!open) setRestoreTarget(null);
					}}
					title={`Restore version ${restoreTarget?.version ?? ""} for ${tediName}?`}
					description={`The rules from version ${restoreTarget?.version ?? ""} are published as a new version ${current.version + 1}, and ${tediName} moves to it. Other tedis keep the version they use now. These are the changes from what ${tediName} uses today:`}
					confirmLabel="Restore"
					pendingLabel="Restoring…"
					retryLabel="Try again"
					isPending={restore.isPending}
					error={restore.error}
					onConfirm={() => {
						if (restoreTarget)
							restore.mutate({ current, target: restoreTarget });
					}}
				>
					{restoreTarget && (
						<PolicyDiff
							from={current}
							to={restoreTarget}
							label={`Changes from version ${formatCount(current.version)} to version ${formatCount(restoreTarget.version)}`}
						/>
					)}
				</ConfirmDialog>
			</>
		);
	}

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Policy history</SectionTitle>
					<SectionDescription>
						Each saved version of the policy rules this tedi follows. Compare
						two versions, or restore an older one for this tedi.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{body}
		</PageSection>
	);
}
