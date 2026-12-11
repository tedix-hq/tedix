import {
	currentExecutorName,
	mapRunnerExecutorNames,
} from "@tedix/api-contract/utils/legacy-executor-name";
import { formatNumber, formatPercentPoints } from "@/lib/format";
import { ListLayout } from "@/components/kumo/page-shell";
import {
	ArrowCounterClockwise,
	ArrowDown,
	ArrowUp,
	CheckCircle,
	ClockCountdown,
	PencilSimple,
	Prohibit,
	Warning,
} from "@phosphor-icons/react";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type {
	LocalExecutor,
	OrganizationRunnerPolicy,
	RoutingTier,
	RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import { localExecutors } from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-providers";
import { type ReactNode, useContext, useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Progress } from "@/components/kumo/progress";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	dispatcherHealthQueryOptions,
	osQuery,
	workItemDetailQueryOptions,
} from "@/lib/os-query-options";
import {
	addWorkModelPin,
	diffRunnerPolicies,
	type EffortLevel,
	formatModelLabel,
	formatProviderName,
	moveTierFallbackRoute,
	type ProviderSummary,
	providerDescriptor,
	readTierFallbackRoutes,
	readTierProviderCell,
	removeWorkModelPin,
	resolveProviderSummaries,
	ROUTING_TIERS,
	TIER_DESCRIPTIONS,
	TIER_LABELS,
	toggleDirectRunner,
	updateClefDecisionSettings,
	updateOrganizationSupervisionSettings,
	updateTierProviderCell,
} from "@/lib/runner-policy";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	isRevisionConflict,
	useOsOperationalContext,
} from "@/lib/use-os-preferences";

const CUSTOM_MODEL_SENTINEL = "__custom__";
const DEFAULT_EFFORT_SENTINEL = "__default__";

const EFFORT_LABELS: Record<string, string> = {
	[DEFAULT_EFFORT_SENTINEL]: "Model default",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

interface CellEditorTarget {
	provider: ProviderSummary;
	tier: RoutingTier;
}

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
	const storedPolicy = currentRevision?.policy ?? policyQuery.data?.inherited;
	const activePolicy = storedPolicy && {
		...storedPolicy,
		routing: mapRunnerExecutorNames(storedPolicy.routing, currentExecutorName),
		runners: mapRunnerExecutorNames(storedPolicy.runners, currentExecutorName),
	};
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
	const editorName = (userId: string) =>
		directory.get(`user:${userId}`)?.name || "Unknown member";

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

	if (!activePolicy || !storedPolicy) {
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
								Updated {absoluteTime(currentRevision.updatedAt)} by{" "}
								{editorName(currentRevision.updatedBy)}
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
								...storedPolicy,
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

function SupervisionDefaultsSection({
	policy,
	canEdit,
	canEditMachineWrites,
	busy,
	onUpdate,
	onMachineWritesChange,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	canEditMachineWrites: boolean;
	busy: boolean;
	onUpdate: (next: { coordinated?: boolean; rules?: string | null }) => void;
	onMachineWritesChange: (allow: boolean) => void;
}) {
	const [rulesDraft, setRulesDraft] = useState<string | null>(null);
	const savedRules = policy.rules ?? "";
	const currentRules = rulesDraft ?? savedRules;
	const rulesDirty = currentRules.trim() !== savedRules;
	const providerCount = Object.keys(
		policy.opencodeSetup?.providers ?? {},
	).length;
	const secretRefCount = Object.keys(
		policy.opencodeSetup?.secretRefs ?? {},
	).length;

	return (
		<SettingsSection aria-label="Machine supervision">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Machine supervision</SectionTitle>
					<SectionDescription>
						Shared supervision settings inherited automatically when teammates
						enable tasks in the Tedix desktop app.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				<Surface className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Allow machine write tools
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Turn this off to block writes and commands on every connected
							machine. When on, each machine uses its own setting.
						</Text>
					</div>
					<Switch
						aria-label="Allow machine write tools"
						checked={policy.machineWriteMode !== "off"}
						disabled={!canEditMachineWrites || busy}
						onCheckedChange={(checked) =>
							onMachineWritesChange(checked === true)
						}
					/>
				</Surface>

				<Surface className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Coordinate tasks across connected Macs
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Enrolled runners on teammates’ Macs share unassigned tasks picked
							by Clef and fallback rules without extra CLI flags.
						</Text>
					</div>
					<Switch
						aria-label="Coordinate tasks across connected Macs"
						checked={Boolean(policy.coordinated)}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) =>
							onUpdate({ coordinated: checked === true })
						}
					/>
				</Surface>

				<Surface className="grid gap-2.5 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Supervision rules skill
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Skill ID or slug loaded into every runner’s operating rules across
							this organization unless a machine sets its own override.
						</Text>
					</div>
					{canEdit ? (
						<form
							className="flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!rulesDirty || busy) return;
								onUpdate({ rules: currentRules });
								setRulesDraft(null);
							}}
						>
							<Input
								aria-label="Supervision rules skill"
								className="w-full sm:w-80"
								disabled={busy}
								maxLength={120}
								onChange={(event) => setRulesDraft(event.target.value)}
								placeholder="Skill ID or slug (optional)"
								size="sm"
								value={currentRules}
							/>
							<Button
								disabled={!rulesDirty || busy}
								size="sm"
								type="submit"
								variant="outline"
							>
								Save rules skill
							</Button>
							{savedRules ? (
								<Button
									disabled={busy}
									onClick={() => {
										setRulesDraft(null);
										onUpdate({ rules: null });
									}}
									size="sm"
									type="button"
									variant="ghost"
								>
									Clear
								</Button>
							) : null}
						</form>
					) : (
						<Text as="p" role="caption" tone="secondary">
							{savedRules ? `Active skill: ${savedRules}` : "None configured"}
						</Text>
					)}
				</Surface>

				{providerCount > 0 || secretRefCount > 0 ? (
					<Surface className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-line p-3.5">
						<div className="grid gap-0.5">
							<Text as="h4" role="control" weight="medium" tone="strong">
								Shared OpenCode providers and vault references
							</Text>
							<Text as="p" role="caption" tone="secondary">
								Synced automatically when teammates connect OpenCode or sign in
								to their password manager in Tedix Desktop.
							</Text>
						</div>
						<Badge variant="secondary">
							{providerCount} {providerCount === 1 ? "provider" : "providers"} ·{" "}
							{secretRefCount}{" "}
							{secretRefCount === 1 ? "vault reference" : "vault references"}
						</Badge>
					</Surface>
				) : null}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function ProvidersSection({
	providers,
	canEdit,
	busy,
	onToggleDirect,
}: {
	providers: ProviderSummary[];
	canEdit: boolean;
	busy: boolean;
	onToggleDirect: (executor: LocalExecutor, enabled: boolean) => void;
}) {
	return (
		<SettingsSection aria-label="Providers">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Providers</SectionTitle>
					<SectionDescription>
						Connection status, billing source, remaining allowance, and active
						back-off for each provider.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
					{providers.map((provider) => {
						const hasAllowance = provider.allowanceLeftPercent !== null;
						const allowanceTone =
							provider.allowanceLeftPercent !== null &&
							provider.allowanceLeftPercent <= 15
								? "text-kumo-danger"
								: provider.allowanceLeftPercent !== null &&
									  provider.allowanceLeftPercent <= 35
									? "text-kumo-warning"
									: "text-kumo-subtle";
						return (
							<Surface
								key={provider.id}
								className="grid content-between gap-3 rounded-lg border border-kumo-line p-3.5"
							>
								<div className="grid gap-1.5">
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0">
											<Text
												as="h4"
												role="control"
												weight="semibold"
												tone="strong"
											>
												{provider.name}
											</Text>
											<Text as="p" role="caption" tone="secondary">
												{provider.billing}
											</Text>
										</div>
										<Badge
											appearance="dot"
											variant={provider.statusTone}
											title={provider.statusSource}
										>
											{provider.statusLabel}
										</Badge>
									</div>

									{provider.backoffUntil && (
										<div className="flex items-start gap-1.5 text-kumo-warning">
											<span className="flex h-lh shrink-0 items-center">
												<Warning size={14} weight="fill" />
											</span>
											<Text as="span" role="caption">
												Back-off ({provider.backoffKind ?? "budget"}) until{" "}
												{absoluteTime(provider.backoffUntil)}
												{provider.backoffSource &&
													` · ${provider.backoffSource}`}
											</Text>
										</div>
									)}
								</div>

								<div className="grid gap-2">
									{hasAllowance ? (
										<div className="grid gap-1">
											<div className="flex items-center justify-between gap-2">
												<Text
													as="span"
													role="caption"
													className={allowanceTone}
												>
													{formatPercentPoints(provider.allowanceLeftPercent)}{" "}
													allowance left
												</Text>
												{provider.resetsAt && (
													<Text as="span" role="caption" tone="secondary">
														Resets {relativeTime(provider.resetsAt)}
													</Text>
												)}
											</div>
											<Progress
												value={provider.allowanceLeftPercent ?? 0}
												aria-label={`${provider.name} remaining allowance`}
											/>
											{provider.allowanceSource && (
												<Text as="p" role="caption" tone="secondary">
													Reported by {provider.allowanceSource}
												</Text>
											)}
											{provider.pace && (
												<Text
													as="span"
													role="caption"
													className={
														provider.pace.ahead
															? "text-kumo-warning"
															: "text-kumo-subtle"
													}
												>
													{provider.pace.ahead
														? "Weekly allowance under pressure"
														: "On track for the week"}
													: {formatPercentPoints(provider.pace.usedPercent)}{" "}
													used, pace allows{" "}
													{formatPercentPoints(provider.pace.allowedPercent)} by
													now (keeps{" "}
													{formatPercentPoints(provider.pace.reservePercent)} in
													reserve)
													{provider.pace.burnPercentPerHour !== undefined &&
														` · ${formatNumber(provider.pace.burnPercentPerHour, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} percentage points/hour`}
													{provider.pace.floorAt &&
														` · floor forecast ${relativeTime(provider.pace.floorAt)}`}
													{provider.pace.resetsAt &&
														` · weekly reset ${absoluteTime(provider.pace.resetsAt)}`}
												</Text>
											)}
										</div>
									) : (
										<Text as="p" role="caption" tone="secondary">
											{provider.kind === "direct"
												? "Direct Tedix runner"
												: `${provider.activeTierCount} of 3 tiers active`}
										</Text>
									)}

									{provider.subscriptionUse && (
										<Text as="p" role="caption" tone="secondary">
											Estimated over the past 7 days{" · "}
											{formatPercentPoints(
												provider.subscriptionUse.interactivePercent,
											)}{" "}
											interactive,{" "}
											{formatPercentPoints(
												provider.subscriptionUse.runnerPercent,
											)}{" "}
											runner
											{provider.subscriptionUseSource &&
												` · ${provider.subscriptionUseSource}`}
										</Text>
									)}

									{provider.liveModelCount > 0 && (
										<Text as="p" role="caption" tone="secondary">
											{provider.liveModelCount} live{" "}
											{provider.liveModelCount === 1 ? "model" : "models"}
											{provider.liveModelsSource &&
												` · ${provider.liveModelsSource}`}
										</Text>
									)}

									{provider.kind === "direct" && canEdit && (
										<div className="flex items-center justify-between border-t border-kumo-hairline pt-2">
											<Text as="span" role="caption" tone="secondary">
												Allow {provider.name} to run Work
											</Text>
											<Switch
												aria-label={`Enable ${provider.name}`}
												checked={provider.enabledInRunners}
												disabled={busy}
												onCheckedChange={(checked) =>
													onToggleDirect(
														provider.directExecutor ?? "tedi",
														checked === true,
													)
												}
											/>
										</div>
									)}
								</div>
							</Surface>
						);
					})}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function TierProviderGridSection({
	policy,
	providers,
	canEdit,
	busy,
	onEditCell,
}: {
	policy: OrganizationRunnerPolicy;
	providers: ProviderSummary[];
	canEdit: boolean;
	busy: boolean;
	onEditCell: (provider: ProviderSummary, tier: RoutingTier) => void;
}) {
	return (
		<SettingsSection aria-label="Models by tier and provider">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Models by tier</SectionTitle>
					<SectionDescription>
						Which model and effort each provider runs for mechanical, general,
						and hard Work.{" "}
						{canEdit
							? "Click any cell to change its model or turn it off."
							: ""}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<Table containerClassName="rounded-lg border border-kumo-line">
					<TableHeader>
						<TableRow>
							<TableHead className="w-40">Provider</TableHead>
							{ROUTING_TIERS.map((tier) => (
								<TableHead key={tier}>
									<div className="grid gap-0.5">
										<span>{TIER_LABELS[tier]}</span>
										<Text as="span" role="caption" tone="secondary">
											{TIER_DESCRIPTIONS[tier]}
										</Text>
									</div>
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{providers.map((provider) => (
							<TableRow key={provider.id}>
								<TableCell className="align-top">
									<div className="grid gap-0.5">
										<Text
											as="span"
											role="control"
											weight="medium"
											tone="strong"
										>
											{provider.name}
										</Text>
										<Text as="span" role="caption" tone="secondary">
											{provider.statusLabel}
										</Text>
									</div>
								</TableCell>
								{ROUTING_TIERS.map((tier) => {
									const cell = readTierProviderCell(policy, provider.id, tier);
									const label = cell.modelSlug
										? formatModelLabel(
												provider.id,
												cell.modelSlug,
												provider.liveModels,
											)
										: null;
									return (
										<TableCell key={tier} className="align-top p-1.5">
											<Button
												type="button"
												variant="ghost"
												multiline
												disabled={!canEdit || busy}
												onClick={() => onEditCell(provider, tier)}
												aria-label={`Edit ${provider.name} ${TIER_LABELS[tier]} model`}
												className="group flex w-full !flex-col !items-start !justify-start gap-1 rounded-md border border-transparent px-2.5 py-2 text-left enabled:hover:border-kumo-line enabled:hover:bg-kumo-tint"
											>
												{cell.enabled && cell.modelSlug ? (
													<>
														<div className="flex w-full items-start justify-between gap-1.5">
															<Text
																as="span"
																role="control"
																weight="medium"
																tone="strong"
																className="break-all"
															>
																{label}
															</Text>
															{canEdit && (
																<span className="flex h-lh shrink-0 items-center text-kumo-subtle opacity-0 group-hover:opacity-100">
																	<PencilSimple size={14} />
																</span>
															)}
														</div>
														<div className="flex flex-wrap items-center gap-1.5">
															{label !== cell.modelSlug && (
																<Text
																	as="span"
																	role="caption"
																	tone="secondary"
																	className="break-all"
																>
																	{cell.modelSlug}
																</Text>
															)}
															{cell.effort && (
																<Badge variant="secondary">
																	{EFFORT_LABELS[cell.effort] ?? cell.effort}
																</Badge>
															)}
														</div>
													</>
												) : (
													<div className="flex w-full items-center justify-between gap-1.5 text-kumo-subtle">
														<Text as="span" role="caption" tone="secondary">
															Off
														</Text>
														{canEdit && (
															<span className="opacity-0 group-hover:opacity-100">
																<PencilSimple size={14} />
															</span>
														)}
													</div>
												)}
											</Button>
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function CellEditorDialog({
	open,
	onOpenChange,
	target,
	policy,
	busy,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	target: CellEditorTarget | null;
	policy: OrganizationRunnerPolicy;
	busy: boolean;
	onSave: (
		providerId: string,
		tier: RoutingTier,
		next: {
			modelSlug: string;
			effort: EffortLevel | null;
			context?: string | null;
		} | null,
		reason: string,
	) => void;
}) {
	const provider = target?.provider ?? null;
	const tier = target?.tier ?? "general";
	const cell = provider
		? readTierProviderCell(policy, provider.id, tier)
		: null;
	const desc = provider
		? providerDescriptor(effectiveProviders(policy), provider.id)
		: null;

	const [selectedKey, setSelectedKey] = useState<string>("");
	const [modelSelection, setModelSelection] = useState<string>("");
	const [customModel, setCustomModel] = useState<string>("");
	const [effort, setEffort] = useState<string>(DEFAULT_EFFORT_SENTINEL);
	const [billing, setBilling] = useState<string>("");
	const [reason, setReason] = useState<string>("");

	const targetKey = provider
		? `${provider.id}:${tier}:${cell?.modelSlug ?? ""}:${cell?.effort ?? ""}:${open}`
		: "";
	if (provider && open && targetKey !== selectedKey) {
		setSelectedKey(targetKey);
		const existingSlug = cell?.modelSlug ?? provider.liveModels[0]?.id ?? "";
		const inList = provider.liveModels.some((m) => m.id === existingSlug);
		setModelSelection(inList ? existingSlug : CUSTOM_MODEL_SENTINEL);
		setCustomModel(inList ? "" : existingSlug);
		setEffort(cell?.effort ?? DEFAULT_EFFORT_SENTINEL);
		setBilling(cell?.context ?? provider.billing);
		setReason("");
	}

	const resolvedModelSlug =
		modelSelection === CUSTOM_MODEL_SENTINEL
			? customModel.trim()
			: modelSelection.trim();
	const canSubmit = Boolean(
		provider && resolvedModelSlug && !/\s/.test(resolvedModelSlug),
	);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{provider
							? `${provider.name} · ${TIER_LABELS[tier]}`
							: "Edit model"}
					</DialogTitle>
					<DialogDescription>
						{TIER_DESCRIPTIONS[tier]}. Saving creates a new runner policy
						revision.
					</DialogDescription>
				</DialogHeader>

				{provider && desc && (
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (!canSubmit || busy) return;
							onSave(
								provider.id,
								tier,
								{
									modelSlug: resolvedModelSlug,
									effort:
										effort === DEFAULT_EFFORT_SENTINEL
											? null
											: (effort as EffortLevel),
									context: billing.trim() || null,
								},
								reason.trim(),
							);
						}}
					>
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Model {provider.liveModelCount > 0 ? "(live list)" : ""}
							</Text>
							<Select
								value={modelSelection}
								onValueChange={(value) => setModelSelection(String(value))}
							>
								<SelectTrigger aria-label="Model" size="sm">
									<SelectValue>
										{(val) =>
											val === CUSTOM_MODEL_SENTINEL
												? "Custom model ID…"
												: formatModelLabel(
														provider.id,
														String(val),
														provider.liveModels,
													)
										}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{provider.liveModels.map((model) => (
										<SelectItem key={model.id} value={model.id}>
											{model.label && model.label !== model.id
												? `${model.label} (${model.id})`
												: model.id}
										</SelectItem>
									))}
									<SelectItem value={CUSTOM_MODEL_SENTINEL}>
										Custom model ID…
									</SelectItem>
								</SelectContent>
							</Select>
						</label>

						{modelSelection === CUSTOM_MODEL_SENTINEL && (
							<label className="grid gap-1.5">
								<Text role="label" weight="medium">
									Custom model slug
								</Text>
								<Input
									size="sm"
									value={customModel}
									onChange={(event) => setCustomModel(event.target.value)}
									placeholder={
										provider.id === "opencode"
											? "e.g. azure/gpt-6.2-sol"
											: "e.g. gpt-6.1-terra"
									}
								/>
							</label>
						)}

						{desc.supportedEfforts.length > 0 && (
							<label className="grid gap-1.5">
								<Text role="label" weight="medium">
									Effort
								</Text>
								<Select
									value={effort}
									onValueChange={(value) => setEffort(String(value))}
								>
									<SelectTrigger aria-label="Effort" size="sm">
										<SelectValue>
											{(val) => EFFORT_LABELS[String(val)] ?? String(val)}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value={DEFAULT_EFFORT_SENTINEL}>
											Model default
										</SelectItem>
										{desc.supportedEfforts.map((level) => (
											<SelectItem key={level} value={level}>
												{EFFORT_LABELS[level] ?? level}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</label>
						)}

						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Who pays (shown in provider summary)
							</Text>
							<Input
								size="sm"
								value={billing}
								onChange={(event) => setBilling(event.target.value)}
								placeholder={desc.defaultBilling}
							/>
						</label>

						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Change note (optional)
							</Text>
							<Input
								size="sm"
								value={reason}
								onChange={(event) => setReason(event.target.value)}
								placeholder="e.g. Switch Codex mechanical to GPT-6.1 Terra"
							/>
						</label>

						<DialogFooter className="flex flex-wrap items-center justify-between gap-2">
							<div>
								{cell?.enabled && (
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() =>
											onSave(provider.id, tier, null, reason.trim())
										}
									>
										<Prohibit size={14} />
										Turn off
									</Button>
								)}
							</div>
							<div className="flex items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => onOpenChange(false)}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									size="sm"
									disabled={!canSubmit || busy}
									loading={busy}
								>
									<CheckCircle size={14} />
									Save revision
								</Button>
							</div>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}

function ClefAndFallbackSection({
	policy,
	canEdit,
	busy,
	onUpdateClef,
	onMoveRoute,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	busy: boolean;
	onUpdateClef: (next: { decide?: "clef" | "rules" }) => void;
	onMoveRoute: (tier: RoutingTier, fromIndex: number, toIndex: number) => void;
}) {
	const decide = policy.routing.decide ?? "clef";
	const [selectedTier, setSelectedTier] = useState<RoutingTier>("general");
	const routes = readTierFallbackRoutes(policy, selectedTier);

	return (
		<SettingsSection aria-label="Clef decision and fallback order">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>How Clef decides & fallback order</SectionTitle>
					<SectionDescription>
						Clef picks the runnable route with the best measured success rate.
						Cost breaks ties. While results are thin, Clef uses the routing
						profile&apos;s default. The fallback order applies when the runner
						uses rules only.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<div className="flex flex-wrap items-center gap-4">
					<div className="grid gap-1">
						<Text as="span" role="label" weight="medium">
							Decision maker
						</Text>
						{canEdit ? (
							<SegmentedControl<"clef" | "rules">
								ariaLabel="Decision maker"
								compact
								value={decide}
								options={[
									{ value: "clef", label: "Clef" },
									{ value: "rules", label: "Fallback rules only" },
								]}
								onValueChange={(next) =>
									!busy && onUpdateClef({ decide: next })
								}
							/>
						) : (
							<Text as="span" role="body">
								{decide === "clef" ? "Clef" : "Fallback rules only"}
							</Text>
						)}
					</div>
				</div>

				<div className="grid gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Fallback order
						</Text>
						<SegmentedControl<RoutingTier>
							ariaLabel="Fallback tier"
							compact
							value={selectedTier}
							options={ROUTING_TIERS.map((tier) => ({
								value: tier,
								label: TIER_LABELS[tier],
							}))}
							onValueChange={setSelectedTier}
						/>
					</div>

					{routes.length === 0 ? (
						<Text as="p" role="caption" tone="secondary">
							No routes configured for this tier.
						</Text>
					) : (
						<Table containerClassName="rounded-lg border border-kumo-line">
							<TableHeader>
								<TableRow>
									<TableHead className="w-12">#</TableHead>
									<TableHead>Provider & model</TableHead>
									<TableHead>Effort</TableHead>
									{canEdit && (
										<TableHead className="w-28 text-end">Order</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{routes.map((route, pos) => (
									<TableRow key={`${route.index}:${route.label}`}>
										<TableCell>{pos + 1}</TableCell>
										<TableCell>{route.label}</TableCell>
										<TableCell>
											{route.effort
												? (EFFORT_LABELS[route.effort] ?? route.effort)
												: "Default"}
										</TableCell>
										{canEdit && (
											<TableCell className="text-end">
												<span className="inline-flex items-center gap-1">
													<Button
														size="xs"
														variant="ghost"
														aria-label={`Move ${route.label} up`}
														disabled={busy || pos === 0}
														onClick={() =>
															onMoveRoute(
																selectedTier,
																route.index,
																routes[pos - 1]!.index,
															)
														}
													>
														<ArrowUp size={14} />
													</Button>
													<Button
														size="xs"
														variant="ghost"
														aria-label={`Move ${route.label} down`}
														disabled={busy || pos === routes.length - 1}
														onClick={() =>
															onMoveRoute(
																selectedTier,
																route.index,
																routes[pos + 1]!.index,
															)
														}
													>
														<ArrowDown size={14} />
													</Button>
												</span>
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function WorkModelPinsSection({
	policy,
	workTitles,
	canEdit,
	busy,
	onAddPin,
	onRemovePin,
}: {
	policy: OrganizationRunnerPolicy;
	workTitles: ReadonlyMap<string, string>;
	canEdit: boolean;
	busy: boolean;
	onAddPin: (pin: {
		workItemId: string;
		executor: LocalExecutor;
		model: string;
	}) => void;
	onRemovePin: (workItemId: string, executor: LocalExecutor) => void;
}) {
	const pins = policy.routing.workModels ?? [];
	const [workItemId, setWorkItemId] = useState("");
	const [executor, setExecutor] = useState<LocalExecutor>("t3");
	const [model, setModel] = useState("");

	return (
		<SettingsSection aria-label="Pinned Work models">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Pinned Work models</SectionTitle>
					<SectionDescription>
						Choose a preferred tool and model for a task. Remove the pin to use
						the usual selection rules.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				{pins.length === 0 ? (
					<Text as="p" tone="secondary">
						No Work Item has a model pin.
					</Text>
				) : (
					<Table containerClassName="rounded-lg border border-kumo-line">
						<TableHeader>
							<TableRow>
								<TableHead>Work Item</TableHead>
								<TableHead>Tool</TableHead>
								<TableHead>Model</TableHead>
								{canEdit && (
									<TableHead className="text-end">
										<span className="sr-only">Actions</span>
									</TableHead>
								)}
							</TableRow>
						</TableHeader>
						<TableBody>
							{pins.map((pin) => (
								<TableRow key={`${pin.workItemId}:${pin.executor}`}>
									<TableCell>
										{workTitles.get(pin.workItemId) || "Unknown Work Item"}
									</TableCell>
									<TableCell>{formatProviderName(pin.executor)}</TableCell>
									<TableCell>{pin.model}</TableCell>
									{canEdit && (
										<TableCell className="text-end">
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() =>
													onRemovePin(pin.workItemId, pin.executor)
												}
											>
												Unpin
											</Button>
										</TableCell>
									)}
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}

				{canEdit && (
					<form
						aria-label="Pin a Work Item to a model"
						className="flex flex-wrap items-center gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (!workItemId.trim() || !model.trim() || busy) return;
							onAddPin({
								workItemId: workItemId.trim(),
								executor,
								model: model.trim(),
							});
							setWorkItemId("");
							setModel("");
						}}
					>
						<Input
							aria-label="Work Item UUID"
							className="min-w-52 flex-1"
							size="sm"
							value={workItemId}
							onChange={(event) => setWorkItemId(event.target.value)}
							placeholder="Work Item UUID"
						/>
						<Select
							value={executor}
							onValueChange={(value) => setExecutor(value as LocalExecutor)}
						>
							<SelectTrigger aria-label="Tool" className="w-40" size="sm">
								<SelectValue>
									{(val) => formatProviderName(String(val))}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{localExecutors.map((ex) => (
									<SelectItem key={ex} value={ex}>
										{formatProviderName(ex)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Input
							aria-label="Model"
							className="min-w-48 flex-1"
							size="sm"
							value={model}
							onChange={(event) => setModel(event.target.value)}
							placeholder="e.g. codex/gpt-6.2-sol"
						/>
						<Button
							type="submit"
							size="sm"
							disabled={!workItemId.trim() || !model.trim() || busy}
						>
							Pin model
						</Button>
					</form>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}

function PolicyHistorySection({
	revisions,
	workTitles,
	editorName,
	currentRevisionNumber,
	isPending,
	loadError,
	canEdit,
	busy,
	onRevert,
}: {
	revisions: RunnerPolicyRevision[];
	workTitles: ReadonlyMap<string, string>;
	editorName: (userId: string) => string;
	currentRevisionNumber: number | null;
	isPending: boolean;
	loadError: ReactNode;
	canEdit: boolean;
	busy: boolean;
	onRevert: (revision: RunnerPolicyRevision) => void;
}) {
	return (
		<SettingsSection aria-label="Policy history">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Policy history</SectionTitle>
					<SectionDescription>
						Every saved runner policy revision, what changed, and one-click
						revert.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				{loadError}
				{isPending ? (
					<LoadingArea className="h-24" label="Loading policy history" />
				) : revisions.length === 0 ? (
					!loadError && (
						<Text as="p" tone="secondary">
							No policy revisions saved yet.
						</Text>
					)
				) : (
					<div className="grid gap-2">
						{revisions.map((rev, index) => {
							const previous = revisions[index + 1]?.policy ?? null;
							const diff = diffRunnerPolicies(previous, rev.policy, workTitles);
							const reason = rev.reason?.replace(
								/\bWork [\da-f]{8}(?= (?:to|pin on|from) )/gi,
								"Unknown Work Item",
							);
							const isCurrent = rev.revision === currentRevisionNumber;
							return (
								<Surface
									key={rev.revision}
									className="grid gap-2 rounded-lg border border-kumo-line p-3"
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex flex-wrap items-center gap-2">
											<Badge variant={isCurrent ? "primary" : "secondary"}>
												Revision #{rev.revision}
												{isCurrent ? " (current)" : ""}
											</Badge>
											<Text as="span" role="caption" tone="secondary">
												<ClockCountdown
													size={13}
													className="mr-1 inline align-text-bottom"
												/>
												{absoluteTime(rev.updatedAt)} ·{" "}
												{editorName(rev.updatedBy)}
											</Text>
										</div>
										{canEdit && !isCurrent && (
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() => onRevert(rev)}
											>
												<ArrowCounterClockwise size={14} />
												Revert to #{rev.revision}
											</Button>
										)}
									</div>

									{reason && (
										<Text as="p" role="body">
											{reason}
										</Text>
									)}

									<Collapsible defaultOpen={index < 2}>
										<CollapsibleDefaultTrigger>
											{diff.length === 1
												? "1 change"
												: `${diff.length} changes`}
										</CollapsibleDefaultTrigger>
										<CollapsibleDefaultContent>
											<ul className="mt-2 grid list-disc gap-1 pl-5">
												{diff.map((line, index) => (
													<li key={`${index}:${line}`}>
														<Text as="span" role="caption" tone="secondary">
															{line}
														</Text>
													</li>
												))}
											</ul>
										</CollapsibleDefaultContent>
									</Collapsible>
								</Surface>
							);
						})}
					</div>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
