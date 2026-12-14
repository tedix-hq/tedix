import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { useContext, useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { ListLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { ClefAndFallbackSection } from "@/components/runner-clef-fallback";
import { WorkModelPinsSection } from "@/components/runner-model-pins";
import { PolicyHistorySection } from "@/components/runner-policy-history";
import { ProvidersSection } from "@/components/runner-providers-section";
import { SupervisionDefaultsSection } from "@/components/runner-supervision-defaults";
import {
	CellEditorDialog,
	type CellEditorTarget,
	TierProviderGridSection,
} from "@/components/runner-tier-grid";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import {
	TIER_LABELS,
	toggleDirectRunner,
	updateClefDecisionSettings,
	updateOrganizationSupervisionSettings,
} from "@/lib/runner-policy";
import { diffRunnerPolicies } from "@/lib/runner-policy-diff";
import { resolveProviderSummaries } from "@/lib/runner-policy-providers-read";
import {
	addWorkModelPin,
	moveTierFallbackRoute,
	removeWorkModelPin,
	updateTierProviderCell,
} from "@/lib/runner-policy-tiers";
import { absoluteTime } from "@/lib/time";
import {
	isRevisionConflict,
	useOsOperationalContext,
} from "@/lib/use-os-preferences";

export function RunnerPolicyPanel({
	canEdit,
	section,
}: {
	canEdit: boolean;
	section: "rules" | "history";
}) {
	const queryClient = useQueryClient();
	const authority = useOsOperationalContext().data?.authority;
	const canEditMachineWrites =
		canEdit ||
		(authority?.role === "admin" &&
			authority.permissions.includes("settings:manage"));
	const directory = useContext(WorkActorDirectoryContext);
	const policyQuery = useQuery(
		osQuery.dispatcherHealth.getRunnerPolicy.queryOptions(),
	);
	const historyQuery = useQuery({
		...osQuery.dispatcherHealth.listRunnerPolicyRevisions.queryOptions({
			input: {},
		}),
		enabled: section === "history",
	});
	const healthQuery = useQuery(dispatcherHealthQueryOptions());
	const currentRevision = policyQuery.data?.current;
	const activePolicy = currentRevision?.policy ?? policyQuery.data?.inherited;
	const revisions = historyQuery.data?.revisions ?? [];
	const pinnedWorkIds = new Set(
		[
			...(activePolicy?.routing.workModels ?? []),
			...revisions.flatMap(({ policy }) => policy.routing.workModels ?? []),
		].map(({ workItemId }) => workItemId),
	);
	const pinnedWork = useQueries({
		queries: [...pinnedWorkIds].map(workItemDetailQueryOptions),
	});
	const workTitles = new Map<string, string>();
	for (const query of pinnedWork) {
		if (query.isSuccess) {
			const { id, title } = query.data.workItem;
			workTitles.set(id, title);
		}
	}
	const editorName = (userId: string) => directory.get(`user:${userId}`)?.name;

	const [editorTarget, setEditorTarget] = useState<CellEditorTarget | null>(
		null,
	);
	const [editorOpen, setEditorOpen] = useState(false);

	const saveMutation = useMutation({
		mutationFn: async (input: {
			expectedRevision: number;
			previous: OrganizationRunnerPolicy;
			policy: OrganizationRunnerPolicy;
			reason?: string;
			summary?: string;
		}) => {
			// The stored reason is shared with policy readers who may not see the Work.
			const summary =
				input.summary ??
				diffRunnerPolicies(input.previous, input.policy).join("; ");
			return osApi.dispatcherHealth.setRunnerPolicy({
				expectedRevision: input.expectedRevision,
				policy: input.policy,
				reason: input.reason ?? summary.slice(0, 300),
			});
		},
		onSuccess: async (saved) => {
			queryClient.setQueryData(
				osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				{ current: saved },
			);
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.queryKey(
						{ input: {} },
					),
				}),
			]);
			setEditorOpen(false);
		},
		onError: (error) => {
			if (isRevisionConflict(error)) {
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				});
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.queryKey(
						{ input: {} },
					),
				});
			}
		},
	});

	if (policyQuery.isPending) {
		return <LoadingArea className="h-40" label="Loading runner policy" />;
	}

	if (policyQuery.isError) {
		return (
			<LoadError
				title="Runner routing policy could not be loaded"
				error={policyQuery.error}
				onRetry={policyQuery.refetch}
				retrying={policyQuery.isFetching}
			/>
		);
	}

	if (!activePolicy) {
		return (
			<Alert variant="destructive">
				<AlertTitle>No runner policy available</AlertTitle>
				<AlertDescription>
					This organization does not have a runner policy or inherited default.
				</AlertDescription>
			</Alert>
		);
	}

	const expectedRevision = currentRevision?.revision ?? 0;
	const reports = healthQuery.data?.data ?? [];
	const providers = resolveProviderSummaries(activePolicy, reports);
	const gridProviders = providers.filter((p) => p.kind === "t3");
	const commitPolicy = (
		nextPolicy: OrganizationRunnerPolicy,
		options?: { reason?: string; summary?: string },
	) => {
		saveMutation.mutate({
			expectedRevision,
			previous: activePolicy,
			policy: nextPolicy,
			...options,
		});
	};

	return (
		<ListLayout
			toolbar={
				<>
					<div className="flex flex-wrap items-center gap-2">
						<Badge variant={currentRevision ? "primary" : "secondary"}>
							{currentRevision
								? `Revision #${currentRevision.revision}`
								: "Platform default"}
						</Badge>
						{currentRevision ? (
							<Text as="span" role="caption" tone="secondary">
								Updated {absoluteTime(currentRevision.updatedAt)}
								{editorName(currentRevision.updatedBy)
									? ` by ${editorName(currentRevision.updatedBy)}`
									: ""}
							</Text>
						) : (
							<Text as="span" role="caption" tone="secondary">
								Not customized yet. Your first save creates revision #1.
							</Text>
						)}
					</div>
					{!canEdit && (
						<Text as="span" role="caption" tone="secondary">
							Only an organization owner can edit runner routing.
						</Text>
					)}
				</>
			}
		>
			{saveMutation.isSuccess && (
				<Alert role="status">
					<AlertTitle>
						Saved as revision #{saveMutation.data.revision}
					</AlertTitle>
					<AlertDescription>
						{saveMutation.variables.summary ??
							diffRunnerPolicies(
								saveMutation.variables.previous,
								saveMutation.data.policy,
								workTitles,
							).join("; ")}
					</AlertDescription>
				</Alert>
			)}

			{saveMutation.error && (
				<Alert variant="destructive">
					<AlertTitle>
						{isRevisionConflict(saveMutation.error)
							? "Someone else saved a newer policy revision"
							: "Runner policy was not saved"}
					</AlertTitle>
					<AlertDescription>
						{isRevisionConflict(saveMutation.error)
							? "The latest revision has been reloaded. Review it and apply your change again."
							: errorMessage(
									saveMutation.error,
									"The change could not be saved. Try again.",
								)}
					</AlertDescription>
				</Alert>
			)}

			{section === "rules" ? (
				<>
					{healthQuery.isError && (
						<LoadError
							title="Runner health could not be loaded"
							error={healthQuery.error}
							onRetry={healthQuery.refetch}
							retrying={healthQuery.isFetching}
						/>
					)}
					<ProvidersSection
						providers={providers}
						canEdit={canEdit}
						busy={saveMutation.isPending}
						onToggleDirect={(executor, enabled) =>
							commitPolicy(toggleDirectRunner(activePolicy, executor, enabled))
						}
					/>

					<TierProviderGridSection
						policy={activePolicy}
						providers={gridProviders}
						canEdit={canEdit}
						busy={saveMutation.isPending}
						onEditCell={(provider, tier) => {
							setEditorTarget({ provider, tier });
							setEditorOpen(true);
						}}
					/>

					<ClefAndFallbackSection
						policy={activePolicy}
						canEdit={canEdit}
						busy={saveMutation.isPending}
						onUpdateClef={(next) =>
							commitPolicy(updateClefDecisionSettings(activePolicy, next))
						}
						onMoveRoute={(tier, fromIndex, toIndex) =>
							commitPolicy(
								moveTierFallbackRoute(activePolicy, tier, fromIndex, toIndex),
								{
									summary: `Reordered ${TIER_LABELS[tier].toLowerCase()} fallback order`,
								},
							)
						}
					/>

					<SupervisionDefaultsSection
						policy={activePolicy}
						canEdit={canEdit}
						canEditMachineWrites={canEditMachineWrites}
						busy={saveMutation.isPending}
						onMachineWritesChange={(allow) =>
							commitPolicy({
								...activePolicy,
								machineWriteMode: allow ? "allow" : "off",
							})
						}
						onUpdate={(next) =>
							commitPolicy(
								updateOrganizationSupervisionSettings(activePolicy, next),
							)
						}
					/>

					<WorkModelPinsSection
						policy={activePolicy}
						workTitles={workTitles}
						canEdit={canEdit}
						busy={saveMutation.isPending}
						onAddPin={(pin) => commitPolicy(addWorkModelPin(activePolicy, pin))}
						onRemovePin={(workItemId, executor) =>
							commitPolicy(
								removeWorkModelPin(activePolicy, workItemId, executor),
							)
						}
					/>

					<CellEditorDialog
						open={editorOpen}
						onOpenChange={setEditorOpen}
						target={editorTarget}
						policy={activePolicy}
						busy={saveMutation.isPending}
						onSave={(providerId, tier, next, reason) =>
							commitPolicy(
								updateTierProviderCell(activePolicy, providerId, tier, next),
								{
									reason: reason || undefined,
								},
							)
						}
					/>
				</>
			) : (
				<PolicyHistorySection
					revisions={revisions}
					workTitles={workTitles}
					editorName={editorName}
					currentRevisionNumber={currentRevision?.revision ?? null}
					isPending={historyQuery.isPending}
					loadError={
						historyQuery.isError ? (
							<LoadError
								title="Policy history could not be loaded"
								error={historyQuery.error}
								onRetry={historyQuery.refetch}
								retrying={historyQuery.isFetching}
							/>
						) : null
					}
					canEdit={canEdit}
					busy={saveMutation.isPending}
					onRevert={(target) =>
						commitPolicy(target.policy, {
							reason: `Reverted to revision #${target.revision}`,
							summary: `Reverted runner routing to revision #${target.revision}.`,
						})
					}
				/>
			)}
		</ListLayout>
	);
}
