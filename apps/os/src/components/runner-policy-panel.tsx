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
import { Link } from "@/components/kumo/link";
import { ListLayout } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { ClefAndFallbackSection } from "@/components/runner-clef-fallback";
import { WorkModelPinsSection } from "@/components/runner-model-pins";
import { PolicyHistorySection } from "@/components/runner-policy-history";
import { SubscriptionPacing } from "@/components/subscription-pacing";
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
	pacingPolicyInput,
	publishSavedRunnerPolicy,
	runnerPolicyQueryOptions,
} from "@/lib/runner-policy-cache";
import {
	TIER_LABELS,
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
import { settingsPagePath } from "@/lib/os-settings-pages";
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
	section: "rules" | "history" | "pacing";
}) {
	const queryClient = useQueryClient();
	const authority = useOsOperationalContext().data?.authority;
	const canEditMachineWrites =
		canEdit ||
		(authority?.role === "admin" &&
			authority.permissions.includes("settings:manage"));
	const directory = useContext(WorkActorDirectoryContext);
	const policyQuery = useQuery(runnerPolicyQueryOptions(true));
	const historyQuery = useQuery({
		...osQuery.dispatcherHealth.listRunnerPolicyRevisions.queryOptions({
			input: pacingPolicyInput,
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
		queries:
			section === "pacing"
				? []
				: [...pinnedWorkIds].map(workItemDetailQueryOptions),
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
			await Promise.all([
				publishSavedRunnerPolicy(queryClient, saved, true),
				queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.key(),
				}),
			]);
			setEditorOpen(false);
		},
		onError: (error) => {
			if (isRevisionConflict(error)) {
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.key(),
				});
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.key(),
				});
			}
		},
	});

	if (policyQuery.isPending) {
		return (
			<div role="status" aria-busy="true" aria-label="Loading agent settings">
				<ListSkeleton />
			</div>
		);
	}

	if (policyQuery.isError) {
		return (
			<LoadError
				title="Couldn’t load task assignment settings"
				error={policyQuery.error}
				onRetry={policyQuery.refetch}
				retrying={policyQuery.isFetching}
			/>
		);
	}

	if (!activePolicy) {
		return (
			<Alert variant="destructive">
				<AlertTitle>No task assignment settings yet</AlertTitle>
				<AlertDescription>
					This organization has no settings of its own and hasn’t inherited any
					defaults.
				</AlertDescription>
			</Alert>
		);
	}

	const expectedRevision = currentRevision?.revision ?? 0;
	const reports = healthQuery.data?.data ?? [];
	const commitPolicy = (
		nextPolicy: OrganizationRunnerPolicy,
		options?: { reason?: string; summary?: string },
		onSaved?: () => void,
	) => {
		saveMutation.mutate(
			{
				expectedRevision,
				previous: activePolicy,
				policy: nextPolicy,
				...options,
			},
			{ onSuccess: onSaved },
		);
	};

	if (section === "pacing") {
		return (
			<SubscriptionPacing
				canEdit={canEdit}
				canUseMore={canEditMachineWrites}
				policy={activePolicy}
				revision={expectedRevision}
				reports={reports}
				busy={saveMutation.isPending}
				conflict={isRevisionConflict(saveMutation.error)}
				failed={saveMutation.isError}
				reset={saveMutation.reset}
				save={(policy, summary, onSaved) =>
					commitPolicy(policy, { summary }, onSaved)
				}
			/>
		);
	}

	const providers = resolveProviderSummaries(activePolicy, reports);
	const gridProviders = providers.filter((p) => p.kind === "t3");

	return (
		<ListLayout
			toolbar={
				<>
					<div className="flex flex-wrap items-center gap-2">
						{!currentRevision && (
							<Badge variant="secondary">Tedix default</Badge>
						)}
						{currentRevision ? (
							<Text as="span" role="caption" tone="secondary">
								Updated {absoluteTime(currentRevision.updatedAt)}
								{editorName(currentRevision.updatedBy)
									? ` by ${editorName(currentRevision.updatedBy)}`
									: ""}
							</Text>
						) : (
							<Text as="span" role="caption" tone="secondary">
								Nothing changed yet. Your first save gives this organization its
								own settings.
							</Text>
						)}
					</div>
					{!canEdit && (
						<Text as="span" role="caption" tone="secondary">
							Only an organization owner can change how Tedix assigns tasks.
						</Text>
					)}
				</>
			}
		>
			{saveMutation.isSuccess && (
				<Alert role="status">
					<AlertTitle>Settings saved</AlertTitle>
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
							? "Someone else changed these settings first"
							: "Couldn’t save agent settings"}
					</AlertTitle>
					<AlertDescription>
						{isRevisionConflict(saveMutation.error)
							? "The latest settings are now shown. Check them and make your change again."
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
							title="Couldn’t check agent status"
							error={healthQuery.error}
							onRetry={healthQuery.refetch}
							retrying={healthQuery.isFetching}
						/>
					)}
					<Text as="p" role="caption" tone="secondary">
						To turn a provider on or off or check its status, go to{" "}
						<Link href={settingsPagePath("models")}>Providers</Link>.
					</Text>

					<div className="mt-3 grid min-w-0 gap-tedix-section">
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
							onMoveRoute={(tier, fromIndex, toIndex) =>
								commitPolicy(
									moveTierFallbackRoute(activePolicy, tier, fromIndex, toIndex),
									{
										summary: `Changed which model Tedix tries next for ${TIER_LABELS[tier].toLowerCase()} tasks`,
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
							onLimitsChange={(computerLimits, onSaved) =>
								commitPolicy(
									{ ...activePolicy, computerLimits },
									undefined,
									onSaved,
								)
							}
							onUpdate={(next, onSaved) =>
								commitPolicy(
									updateOrganizationSupervisionSettings(activePolicy, next),
									undefined,
									onSaved,
								)
							}
						/>

						<WorkModelPinsSection
							policy={activePolicy}
							workTitles={workTitles}
							canEdit={canEdit}
							busy={saveMutation.isPending}
							onAddPin={(pin, onSaved) =>
								commitPolicy(
									addWorkModelPin(activePolicy, pin),
									undefined,
									onSaved,
								)
							}
							onRemovePin={(workItemId, executor) =>
								commitPolicy(
									removeWorkModelPin(activePolicy, workItemId, executor),
								)
							}
						/>
					</div>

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
					query={historyQuery}
					workTitles={workTitles}
					editorName={editorName}
					currentRevisionNumber={currentRevision?.revision ?? null}
					canEdit={canEdit}
					busy={saveMutation.isPending}
					onRevert={(target) =>
						commitPolicy(
							{
								...target.policy,
								computerLimits: target.policy.computerLimits ?? null,
								routing: {
									...target.policy.routing,
									personalUse: target.policy.routing.personalUse ?? null,
									temporaryPaceLead:
										target.policy.routing.temporaryPaceLead ?? null,
								},
							},
							{
								reason: `Restored the settings from ${absoluteTime(target.updatedAt)}`,
								summary: `Restored the settings from ${absoluteTime(target.updatedAt)}.`,
							},
						)
					}
				/>
			)}
		</ListLayout>
	);
}
