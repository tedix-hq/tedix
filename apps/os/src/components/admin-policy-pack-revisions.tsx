import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Radio } from "@/components/kumo/radio";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount } from "@/lib/format";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	policyPackRevisionsQueryOptions,
	tediRosterPagesQueryOptions,
} from "@/lib/query-options/tedis";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** What a finished activation tells the admin; it can apply yet not verify. */
function activationMessage(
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
	const roster = useInfiniteQuery(tediRosterPagesQueryOptions(100));
	const { fetchNextPage, hasNextPage, isError, isFetching } = roster;
	const [activateTarget, setActivateTarget] = useState<PolicyPack | null>(null);
	const [tediId, setTediId] = useState<string | null>(null);
	const [message, setMessage] = useState<string | null>(null);

	const list = revisions.data?.data ?? [];
	const tedis = roster.data?.pages.flatMap((page) => page.data) ?? [];
	type RosterTedi = (typeof tedis)[number];
	const tediName = (tedi: RosterTedi) => tedi.displayName ?? tedi.name;
	const chosen = tedis.find((tedi) => tedi.id === tediId);

	useEffect(() => {
		// The version badges need the full roster even before the dialog opens.
		if (hasNextPage && !isFetching && !isError) {
			void fetchNextPage({ cancelRefetch: false });
		}
	}, [fetchNextPage, hasNextPage, isError, isFetching]);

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
									{!hasNextPage && firstUser && (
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
									{revision.changeSummary ?? "No note about what changed"}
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
									Use for a tedi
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
				title={`Use version ${activateTarget?.version ?? ""} for a tedi?`}
				description="Choose the tedi that should follow this version’s rules. Other tedis keep the version they use now."
				confirmLabel="Use this version"
				pendingLabel="Saving…"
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
				{roster.isPending && (
					<div role="status" aria-label="Loading tedis">
						<ListSkeleton rows={2} />
					</div>
				)}
				{isError && (
					<LoadError
						title={
							roster.isFetchNextPageError
								? "More tedis could not be loaded"
								: "The tedis could not be loaded"
						}
						error={roster.error}
						onRetry={() =>
							void (roster.isFetchNextPageError
								? fetchNextPage({ cancelRefetch: false })
								: roster.refetch())
						}
						retrying={isFetching}
					/>
				)}
				{roster.isSuccess && !hasNextPage && tedis.length === 0 && (
					<Text as="span" role="label" tone="secondary">
						There are no tedis yet, so no one can follow this version.
					</Text>
				)}
				{tedis.length > 0 && (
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
				{hasNextPage && !isError && (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						Loading more tedis…
					</Text>
				)}
			</ConfirmDialog>
		</>
	);
}
