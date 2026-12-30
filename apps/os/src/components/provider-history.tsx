import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	platformRunnerPolicy,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-provider-order";
import { useContext, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/kumo/alert-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { osApi } from "@/lib/api";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { diffRunnerProviders } from "@/lib/runner-policy-diff";
import { absoluteTime } from "@/lib/time";
import { isRevisionConflict } from "@/lib/use-os-preferences";

// Scheduled jobs save revisions under their job name, which is not a member.
const scheduledJobNames = new Map([
	["provider-credit-refresh", "Automatic credit refresh"],
	["routing-retune", "Automatic routing update"],
]);

type RestoreTarget = { revision: number; expectedRevision: number };

function providerChanges(
	revision: RunnerPolicyRevision,
	previous: RunnerPolicyRevision["policy"],
) {
	const lines = diffRunnerProviders(previous, revision.policy);
	const before = effectiveProviders(previous);
	const after = effectiveProviders(revision.policy);
	for (const [id, provider] of Object.entries(after)) {
		if (before[id] && revision.reason === `Replaced key for ${id}`)
			lines.unshift(`Replaced key for ${provider.name}`);
	}
	if (tedixCreditsOff(previous) !== tedixCreditsOff(revision.policy))
		lines.push(
			`Turned Tedix credits ${tedixCreditsOff(revision.policy) ? "off" : "on"}`,
		);
	if (
		(previous.providerFallback ?? "own_only") !==
		(revision.policy.providerFallback ?? "own_only")
	)
		lines.push(
			revision.policy.providerFallback === "tedix_included"
				? "Allowed own providers to fall back to Tedix included"
				: "Own providers stop instead of falling back to Tedix included",
		);
	const relativeOrder = (policy: RunnerPolicyRevision["policy"]) =>
		orderedProviders(effectiveProviders(policy), policy.sourceOrder)
			.map(([id]) => id)
			.filter((id) => before[id] && after[id])
			.join("\0");
	if (relativeOrder(previous) !== relativeOrder(revision.policy))
		lines.push("Changed the order of providers");
	return lines;
}

export function ProviderHistory({
	currentRevision,
}: {
	currentRevision: number;
}) {
	const queryClient = useQueryClient();
	const directory = useContext(WorkActorDirectoryContext);
	const authority = useQuery(operationalContextQueryOptions()).data?.authority;
	const canRestore =
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("settings:manage");
	const [target, setTarget] = useState<RestoreTarget | null>(null);
	const [open, setOpen] = useState(false);
	const historyEndpoint = osQuery.dispatcherHealth.listRunnerPolicyRevisions;
	const history = useInfiniteQuery(
		historyEndpoint.infiniteOptions({
			initialPageParam: undefined as number | undefined,
			input: (beforeRevision) => ({ beforeRevision }),
			getNextPageParam: (page) => {
				const oldest = page.revisions.at(-1)?.revision;
				return oldest && oldest > 1 ? oldest : undefined;
			},
		}),
	);
	const revisions = history.data?.pages.flatMap((page) => page.revisions) ?? [];
	const currentKey = osQuery.dispatcherHealth.getRunnerPolicy.queryKey();
	const restore = useMutation({
		mutationFn: (input: RestoreTarget) =>
			osApi.dispatcherHealth.restoreRunnerProviders(input),
		onSuccess: async (saved) => {
			queryClient.setQueryData(currentKey, { current: saved });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: historyEndpoint.key() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.modelCatalog.list.key(),
				}),
			]);
		},
		onError: async (error) => {
			if (isRevisionConflict(error))
				await Promise.all([
					queryClient.invalidateQueries({
						queryKey: osQuery.dispatcherHealth.getRunnerPolicy.key(),
					}),
					queryClient.invalidateQueries({ queryKey: historyEndpoint.key() }),
				]);
		},
	});
	const restoreButton = (revision: number, label: string) =>
		canRestore &&
		revision < currentRevision && (
			<Button
				size="sm"
				variant="outline"
				aria-label={label}
				disabled={restore.isPending || history.isFetching}
				onClick={() => {
					restore.reset();
					setTarget({ revision, expectedRevision: currentRevision });
					setOpen(true);
				}}
			>
				Restore
			</Button>
		);
	const restoreDate = revisions.find(
		(revision) => revision.revision === target?.revision,
	)?.updatedAt;
	return (
		<div className="grid gap-3">
			{restore.isError && (
				<Alert variant="destructive">
					<AlertTitle>Providers could not be restored</AlertTitle>
					<AlertDescription>
						{isRevisionConflict(restore.error)
							? "Someone else changed the providers just now. Review the current providers before restoring again."
							: errorMessage(
									restore.error,
									"Try restoring the providers again.",
								)}
					</AlertDescription>
				</Alert>
			)}
			{restore.data && !restore.isError && (
				<Text role="body" as="p" aria-live="polite">
					Providers restored.
				</Text>
			)}
			<ListState
				query={history}
				label="provider history"
				isEmpty={revisions.length === 0}
				empty={
					<ListEmpty
						title="No changes yet"
						description="Saved provider changes will appear here."
					/>
				}
			>
				<ol className="grid gap-2" aria-label="Provider changes">
					{revisions.map((revision, index) => {
						const previous =
							revisions[index + 1]?.policy ??
							(revision.revision === 1 ? platformRunnerPolicy : undefined);
						const changes = previous && providerChanges(revision, previous);
						const isCurrent = revision.revision === currentRevision;
						return (
							<li key={revision.revision}>
								<Surface tier="panel" className="grid gap-2 p-4">
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex flex-wrap items-center gap-2">
											{isCurrent && <Badge variant="info">Current</Badge>}
											<Text as="span" role="caption" tone="secondary">
												{directory.get(`user:${revision.updatedBy}`)?.name ??
													scheduledJobNames.get(revision.updatedBy) ??
													"Former member"}
												{" · "}
												<time dateTime={revision.updatedAt}>
													{absoluteTime(revision.updatedAt)}
												</time>
											</Text>
										</div>
										{restoreButton(
											revision.revision,
											`Restore providers from ${absoluteTime(revision.updatedAt)}`,
										)}
									</div>
									{changes?.length ? (
										<ul className="grid list-disc gap-1 pl-5">
											{changes.map((change, index) => (
												<li key={`${index}:${change}`}>
													<Text as="span" role="body">
														{change}
													</Text>
												</li>
											))}
										</ul>
									) : (
										<Text as="p" role="caption" tone="secondary">
											{changes
												? "No provider list changes."
												: "Show earlier changes to see what changed here."}
										</Text>
									)}
								</Surface>
							</li>
						);
					})}
					{revisions.at(-1)?.revision === 1 && canRestore && (
						<li>
							<Surface
								tier="panel"
								className="flex flex-wrap items-center justify-between gap-2 p-4"
							>
								<Text as="span" role="body">
									Default providers
								</Text>
								{restoreButton(0, "Restore default providers")}
							</Surface>
						</li>
					)}
				</ol>
				{history.hasNextPage && (
					<Button
						size="sm"
						variant="outline"
						className="justify-self-start"
						disabled={history.isFetching}
						onClick={() => void history.fetchNextPage()}
					>
						Show earlier changes
					</Button>
				)}
			</ListState>
			<AlertDialog open={open} onOpenChange={setOpen}>
				<AlertDialogContent size="sm">
					<AlertDialogHeader>
						<AlertDialogTitle>
							{target?.revision
								? `Restore providers from ${restoreDate ? absoluteTime(restoreDate) : "this earlier change"}?`
								: "Restore default providers?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							The provider list and order go back to how they were then. Stored
							keys stay as they are. Providers with missing keys or changed
							connection settings are restored turned off.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
						<AlertDialogAction
							size="sm"
							onClick={() => {
								if (target) restore.mutate(target);
							}}
						>
							Restore providers
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
