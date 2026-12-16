/** Tedix OS ownership of the governed tedi settings seam. */

import { LoadError, Alert } from "@/components/kumo/alert";
import { Grid } from "@/components/kumo/grid";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
} from "@/components/kumo/page";
import { CopyableId } from "@/components/kumo/page-shell";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { ConfirmDialog } from "@/components/confirm-dialog";

import { TediConsoleAccess } from "./tedi-console-access";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { canManageBrowserEgress } from "@tedix/api-contract/schemas/tedi-browser-policy";
import { BrowserConsoleSignIn } from "@/components/browser-console-sign-in";
import { ToolPolicySettingsForm } from "@/components/tedi-tool-policy-form";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import type {
	QuietHours,
	SelfImprovementPolicy,
	TediBudgets,
} from "@tedix/api-contract/schemas/tedi-config";
import { ArrowsClockwise, Trash } from "@phosphor-icons/react";
import { useState } from "react";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { getAuthenticatedOsApi, osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { tediRoleLabel } from "@/lib/tedi-description";
import {
	modelCatalogQueryOptions,
	tediDetailQueryOptions,
	tediDomainsQueryOptions,
	tediRuntimeStatusQueryOptions,
	tediSecretsQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import {
	appListQueryOptions,
	tediAppAssignmentsQueryOptions,
} from "@/lib/query-options/apps";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useStepUpAuth } from "@/lib/step-up-auth";
import {
	TEDIS_CREATE_DENIED_REASON,
	TEDIS_DELETE_DENIED_REASON,
	TEDIS_MANAGE_DENIED_REASON,
	TEDI_SECRETS_MANAGE_DENIED_REASON,
	TEDI_SECRETS_UNKNOWN_REASON,
	useCanCreateTedis,
	useCanManageTediSecrets,
	useCanReadTediSecrets,
	useCanDeleteTedis,
	useCanManageTedis,
} from "@/lib/tedi-permissions";

import { TediConnectionsSection } from "./tedi-settings-connections";
import {
	LiveChannelsForm,
	useTediSettingsChannels,
} from "./tedi-settings-channels";
import {
	SettingsRecordRow,
	ModelSettingsForm,
	SecretSettingsForm,
	CopySecretForm,
	AppAssignmentForm,
	CustomDomainForm,
	IdentitySettingsForm,
	RepositorySettingsForm,
	GovernanceSettingsForm,
	modelOverride,
	prettyJson,
	secretSettingsSchema,
	useTediAppAssignments,
	customDomainSchema,
} from "./tedi-settings-forms";

type RemovalTarget = {
	kind: "secret" | "assignment" | "domain";
	id: string;
	name: string;
};

export function TediSettingsPage({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const [retireOpen, setRetireOpen] = useState(false);
	const [secretFormOpen, setSecretFormOpen] = useState(false);
	const [copyFormOpen, setCopyFormOpen] = useState(false);
	const [copySourceId, setCopySourceId] = useState("");
	const [assignmentFormOpen, setAssignmentFormOpen] = useState(false);
	const [domainFormOpen, setDomainFormOpen] = useState(false);
	const [removalTarget, setRemovalTarget] = useState<RemovalTarget | null>(
		null,
	);
	const [removalOpen, setRemovalOpen] = useState(false);
	const navigate = useNavigate();
	const canManage = useCanManageTedis();
	const authority = useOsOperationalContext().data?.authority;
	const canManageEgress = canManageBrowserEgress(
		authority?.authType,
		authority?.role,
	);
	const canDelete = useCanDeleteTedis();
	const canCreateTedis = useCanCreateTedis();
	const canReadSecrets = useCanReadTediSecrets();
	const canManageSecrets = useCanManageTediSecrets();
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const runtime = useQuery(tediRuntimeStatusQueryOptions(tediId));
	const models = useQuery(modelCatalogQueryOptions(tediId));
	const secrets = useQuery({
		...tediSecretsQueryOptions(tediId),
		enabled: canReadSecrets,
	});
	const roster = useQuery({
		...tediRosterQueryOptions(100),
		enabled: canManageSecrets,
	});
	const sourceSecrets = useQuery({
		...tediSecretsQueryOptions(copySourceId),
		enabled: canManageSecrets && copySourceId !== "",
	});
	const domains = useQuery(tediDomainsQueryOptions(tediId));
	const assignments = useQuery(tediAppAssignmentsQueryOptions(tediId));
	const apps = useQuery(appListQueryOptions(100));

	const invalidateTedi = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.tediAppAssignments(),
			}),
		]);

	const didSave = (promise: Promise<unknown>): Promise<boolean> =>
		promise.then(() => true).catch(() => false);

	const { channelValues, saveChannels, testChannelToken } =
		useTediSettingsChannels(tediId, tedi, invalidateTedi);

	const update = useMutation({
		...osQuery.tedis.update.mutationOptions(),
		onSuccess: async () => {
			await Promise.all([
				invalidateTedi(),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.modelCatalog() }),
			]);
			toast.success("Tedi settings saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to save tedi settings")),
	});

	const run = useMutation({
		mutationFn: async (action: "wake" | "repair" | "sync") => {
			if (action === "wake") return osApi.tedis.wake({ tediId });
			if (action === "repair") return osApi.tedis.repair({ tediId });
			return osApi.tedis.syncConfig({ tediId, force: true });
		},
		onSuccess: async (_data, action) => {
			await invalidateTedi();
			toast.success(
				action === "wake"
					? "Wake requested"
					: action === "repair"
						? "Repair completed"
						: "Configuration synced",
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Runtime action failed")),
	});

	const setSecret = useMutation({
		mutationFn: (value: z.output<typeof secretSettingsSchema>) =>
			osApi.tediSecrets.set({
				tediId,
				name: value.name,
				value: value.value,
			}),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]);
			toast.success("Secret saved");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to save secret")),
	});

	const copySecret = useMutation({
		mutationFn: (value: { sourceTediId: string; name: string }) =>
			osApi.tediSecrets.copy({ tediId, ...value }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]);
			toast.success("Secret copied");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to copy secret")),
	});

	const deleteSecret = useMutation({
		mutationFn: (secretId: string) =>
			osApi.tediSecrets.delete({ tediId, secretId }),
		onMutate: async (secretId) => {
			const key = tediSecretsQueryOptions(tediId).queryKey;
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData(key);
			queryClient.setQueryData(key, (current: typeof secrets.data) =>
				current
					? {
							...current,
							data: current.data.filter((row) => row.id !== secretId),
						}
					: current,
			);
			return { previous, key };
		},
		onError: (error, _secretId, context) => {
			if (context?.previous)
				queryClient.setQueryData(context.key, context.previous);
			toast.error(errorMessage(error, "Failed to delete secret"));
		},
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
			]),
	});

	const { createAssignment, updateAssignmentRole, deleteAssignment } =
		useTediAppAssignments(tediId);

	const addDomain = useMutation({
		mutationFn: (value: z.output<typeof customDomainSchema>) =>
			osApi.tedis.addCustomDomain({ tediId, hostname: value.hostname }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() });
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to add domain")),
	});

	const removeDomain = useMutation({
		mutationFn: (domainId: string) =>
			osApi.tedis.removeCustomDomain({ tediId, domainId }),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to remove domain")),
	});

	const removal =
		removalTarget?.kind === "secret"
			? {
					title: `Delete credential ${removalTarget.name}?`,
					description:
						"The encrypted value is deleted permanently. This tedi can no longer use it.",
					confirmLabel: "Delete credential",
					pendingLabel: "Deleting…",
					mutation: deleteSecret,
				}
			: removalTarget?.kind === "assignment"
				? {
						title: `Unassign ${removalTarget.name}?`,
						description: "This tedi loses its access to the app.",
						confirmLabel: "Unassign app",
						pendingLabel: "Unassigning…",
						mutation: deleteAssignment,
					}
				: {
						title: `Remove domain ${removalTarget?.name ?? ""}?`,
						description: "The hostname stops pointing to this tedi.",
						confirmLabel: "Remove domain",
						pendingLabel: "Removing…",
						mutation: removeDomain,
					};
	const confirmRemoval = () => {
		if (!removalTarget) return;
		removal.mutation.mutate(removalTarget.id, {
			onSettled: () => setRemovalOpen(false),
		});
	};
	const askRemoval = (target: RemovalTarget) => {
		setRemovalTarget(target);
		setRemovalOpen(true);
	};

	const {
		requireStepUp: requireRotateStepUp,
		StepUpDialog: RotateStepUpDialog,
	} = useStepUpAuth({
		title: "Confirm access-key rotation",
		description:
			"Rotating replaces the tedi identity credential and refreshes runtime configuration.",
		onFailure: (message) => toast.error(message),
	});
	const rotateAccessKey = useMutation({
		mutationFn: (token: string) =>
			getAuthenticatedOsApi(token).tedis.rotateAccessKey({ tediId }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			]);
			toast.success("Tedi access key rotated and runtime config refreshed");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to rotate tedi access key")),
	});

	const retire = useMutation({
		mutationFn: () => osApi.tedis.delete({ tediId }),
		onSuccess: async () => {
			await invalidateTedi();
			setRetireOpen(false);
			toast.success(
				"Tedi retired. Its memory and past decisions are still available.",
			);
			navigate({ to: "/team", search: { tab: "tedis", page: 1 } });
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Failed to retire tedi")),
	});

	if (tedi.isPending)
		return (
			<div role="status" aria-label="Loading settings…">
				<ListSkeleton rows={3} />
			</div>
		);
	if (tedi.isError) {
		return (
			<LoadError
				error={tedi.error}
				onRetry={() => {
					void tedi.refetch();
				}}
				retrying={tedi.isFetching}
				title="Tedi settings are unavailable"
			/>
		);
	}

	const assignedAppIds = new Set(
		(assignments.data?.data ?? []).map((assignment) => assignment.appId),
	);
	const appNames = new Map(
		(apps.data?.data ?? []).map((app) => [app.id, app.name]),
	);

	return (
		<Grid gap="none" className="gap-tedix-section">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Settings</SectionTitle>
					<SectionDescription>
						Identity, models, connections, and access.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>

			{!canManage ? <Alert>{TEDIS_MANAGE_DENIED_REASON}</Alert> : null}

			<TediConsoleAccess tediId={tediId} />
			<SettingsSection heading="Identity & personality">
				<Text as="p" role="body" className="break-words">
					Role: {tediRoleLabel(tedi.data)}
				</Text>
				<IdentitySettingsForm
					values={{
						displayName: tedi.data.displayName ?? "",
						personality: tedi.data.personality ?? "",
						language: tedi.data.language ?? "en",
						timezone: tedi.data.timezone ?? "UTC",
					}}
					disabled={!canManage || update.isPending}
					onSave={(value) =>
						update.mutate({
							tediId,
							displayName: value.displayName || null,
							personality: value.personality || null,
							language: value.language,
							timezone: value.timezone,
						})
					}
				/>
			</SettingsSection>

			<SettingsSection heading="Who can use it">
				<div className="flex flex-wrap items-center gap-3">
					<Select
						value={tedi.data.scope ?? "organization"}
						items={{
							personal: "Only the owner",
							organization: "Everyone in the organization",
						}}
						disabled={!canManage || update.isPending}
						onValueChange={(value) =>
							value &&
							value !== tedi.data.scope &&
							update.mutate({
								tediId,
								scope: value as "personal" | "organization",
							})
						}
					>
						<SelectTrigger className="w-64" aria-label="Who can use it">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="personal">Only the owner</SelectItem>
							<SelectItem value="organization">
								Everyone in the organization
							</SelectItem>
						</SelectContent>
					</Select>
				</div>
				<Text role="label" tone="secondary">
					{tedi.data.scope === "personal"
						? "Only the owner can chat with this tedi or pick it in a workspace."
						: "Every member can chat with this tedi and pick it in the workspaces they can open."}{" "}
					Only the owner or an organization admin can change this.
				</Text>
			</SettingsSection>

			<SettingsSection heading="Model & runtime">
				<ModelSettingsForm
					value={tedi.data.primaryModel?.ref ?? ""}
					currentLabel={tedi.data.primaryModel?.label}
					models={models.data?.models ?? []}
					disabled={!canManage || update.isPending}
					onSave={(value) =>
						update.mutate({
							tediId,
							runtimeOverrides: modelOverride(
								tedi.data.runtimeOverrides,
								value.model,
							),
						})
					}
				/>
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						disabled={!canManage || run.isPending}
						onClick={() => run.mutate("wake")}
					>
						Wake
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={!canManage || run.isPending}
						onClick={() => run.mutate("sync")}
						icon={<ArrowsClockwise className="size-4" />}
					>
						Sync settings
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={!canManage || run.isPending}
						onClick={() => run.mutate("repair")}
					>
						Repair credentials
					</Button>
				</div>
				<Text role="label" tone="secondary">
					Status:{" "}
					{runtime.data?.runtimeStatus ?? tedi.data.runtimeStatus ?? "unknown"}.
				</Text>
			</SettingsSection>

			<SettingsSection
				heading="Live channels"
				description="Save channel settings and credentials together. Any connection problems appear after saving."
			>
				<LiveChannelsForm
					values={channelValues}
					canManage={canManage}
					canReadSecrets={canReadSecrets}
					canManageSecrets={canManageSecrets}
					isSaving={saveChannels.isPending}
					isTesting={testChannelToken.isPending}
					onSave={(value) => didSave(saveChannels.mutateAsync(value))}
					onTest={(channel, token) =>
						testChannelToken.mutate({ channel, token })
					}
				/>
			</SettingsSection>

			<TediConnectionsSection tediId={tediId} canManage={canManage} />

			<SettingsSection heading="Encrypted credentials">
				{!canReadSecrets ? (
					<Alert>{TEDI_SECRETS_UNKNOWN_REASON}</Alert>
				) : !canManageSecrets ? (
					<Alert>{TEDI_SECRETS_MANAGE_DENIED_REASON}</Alert>
				) : null}
				<ResponsiveFormSurface
					title="Add credential"
					description="Store an encrypted secret for this tedi."
					mobileOpen={secretFormOpen}
					onMobileOpenChange={setSecretFormOpen}
				>
					<SecretSettingsForm
						disabled={!canManageSecrets || setSecret.isPending}
						onSave={(value) => didSave(setSecret.mutateAsync(value))}
					/>
				</ResponsiveFormSurface>
				{canManageSecrets ? (
					<ResponsiveFormSurface
						title="Copy from another tedi"
						description="Copy an encrypted secret from another tedi. The value is never shown."
						mobileOpen={copyFormOpen}
						onMobileOpenChange={setCopyFormOpen}
					>
						<CopySecretForm
							tedis={(roster.data?.data ?? []).filter((t) => t.id !== tediId)}
							sourceTediId={copySourceId}
							sourceSecretNames={(sourceSecrets.data?.data ?? []).map(
								(row) => row.name,
							)}
							disabled={copySecret.isPending}
							onSourceChange={setCopySourceId}
							onCopy={(value) => didSave(copySecret.mutateAsync(value))}
						/>
					</ResponsiveFormSurface>
				) : null}
				<Collection aria-label="Encrypted credentials">
					{(secrets.data?.data ?? []).map((secret) => (
						<SettingsRecordRow
							key={secret.id}
							title={
								<Text as="p" role="body" tone="mono">
									{secret.name}
								</Text>
							}
							description={secret.hint}
							trailing={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`Delete ${secret.name}`}
									disabled={!canManageSecrets || deleteSecret.isPending}
									onClick={() =>
										askRemoval({
											kind: "secret",
											id: secret.id,
											name: secret.name,
										})
									}
									icon={<Trash className="size-4" />}
								></Button>
							}
						/>
					))}
				</Collection>
			</SettingsSection>

			<SettingsSection heading="App assignments">
				<ResponsiveFormSurface
					title="Assign app"
					description="Grant this tedi operator or observer access to an app."
					mobileOpen={assignmentFormOpen}
					onMobileOpenChange={setAssignmentFormOpen}
				>
					<AppAssignmentForm
						apps={(apps.data?.data ?? []).filter(
							(app) => !assignedAppIds.has(app.id),
						)}
						disabled={!canManage || createAssignment.isPending}
						onSave={(value) => didSave(createAssignment.mutateAsync(value))}
					/>
				</ResponsiveFormSurface>
				<Collection aria-label="App assignments">
					{(assignments.data?.data ?? []).map((assignment) => (
						<SettingsRecordRow
							key={assignment.id}
							title={
								<Text role="body" weight="medium">
									{appNames.get(assignment.appId) || "App name not listed"}
								</Text>
							}
							description={
								!appNames.get(assignment.appId) ? (
									<CopyableId value={assignment.appId} label="app ID" />
								) : undefined
							}
							trailing={
								<div className="flex items-center gap-2">
									<Select
										value={assignment.role}
										items={{
											operator: "Operator",
											observer: "Observer",
										}}
										disabled={!canManage || updateAssignmentRole.isPending}
										onValueChange={(value) =>
											value &&
											updateAssignmentRole.mutate({
												assignmentId: assignment.id,
												role: value as TediAppAssignmentRole,
											})
										}
									>
										<SelectTrigger className="w-32" aria-label="Assigned role">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="operator">Operator</SelectItem>
											<SelectItem value="observer">Observer</SelectItem>
										</SelectContent>
									</Select>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label="Unassign app"
										disabled={!canManage || deleteAssignment.isPending}
										onClick={() =>
											askRemoval({
												kind: "assignment",
												id: assignment.id,
												name:
													appNames.get(assignment.appId) || assignment.appId,
											})
										}
										icon={<Trash className="size-4" />}
									></Button>
								</div>
							}
						/>
					))}
				</Collection>
			</SettingsSection>

			<SettingsSection heading="Repository">
				<RepositorySettingsForm
					values={{
						repoUrl: tedi.data.repoConfig?.repoUrl ?? "",
						repoBranch: tedi.data.repoConfig?.branch ?? "main",
					}}
					disabled={!canManage || update.isPending}
					onSave={(value) =>
						update.mutate({
							tediId,
							repoConfig: value.repoUrl
								? {
										repoUrl: value.repoUrl,
										branch: value.repoBranch || undefined,
									}
								: null,
						})
					}
				/>
			</SettingsSection>
			<SettingsSection heading="Approvals and limits">
				<BrowserConsoleSignIn
					policy={tedi.data.toolPolicy}
					disabled={!canManage || !canManageEgress || update.isPending}
					onChange={(toolPolicy) => update.mutate({ tediId, toolPolicy })}
				/>
				<ToolPolicySettingsForm
					policy={tedi.data.toolPolicy}
					disabled={!canManage || update.isPending}
					canManageEgress={canManageEgress}
					onSave={(toolPolicy) => update.mutate({ tediId, toolPolicy })}
				/>
				<GovernanceSettingsForm
					values={{
						learningPolicyJson: prettyJson(tedi.data.selfImprovementPolicy),
						budgetsJson: prettyJson(tedi.data.budgets),
						quietHoursJson: prettyJson(tedi.data.quietHours),
					}}
					disabled={!canManage || update.isPending}
					onSave={(value) =>
						update.mutate({
							tediId,
							selfImprovementPolicy: JSON.parse(
								value.learningPolicyJson,
							) as SelfImprovementPolicy,
							budgets: JSON.parse(value.budgetsJson) as TediBudgets,
							quietHours: JSON.parse(value.quietHoursJson) as QuietHours,
						})
					}
				/>
			</SettingsSection>

			<SettingsSection
				heading="Custom domains"
				description="Adding a hostname creates a pending Tedix record only. DNS and certificate provisioning are separate steps."
			>
				<ResponsiveFormSurface
					title="Add custom domain"
					description="Create a pending Tedix hostname record."
					mobileOpen={domainFormOpen}
					onMobileOpenChange={setDomainFormOpen}
				>
					<CustomDomainForm
						disabled={!canManage || addDomain.isPending}
						onSave={(value) => didSave(addDomain.mutateAsync(value))}
					/>
				</ResponsiveFormSurface>
				<Collection aria-label="Custom domains">
					{(domains.data?.data ?? []).map((domain) => (
						<SettingsRecordRow
							key={domain.id}
							title={
								<>
									<Text role="body" weight="medium">
										{domain.hostname}
									</Text>
									<Badge variant="outline">{domain.status ?? "pending"}</Badge>
								</>
							}
							trailing={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`Remove ${domain.hostname}`}
									disabled={!canDelete || removeDomain.isPending}
									title={!canDelete ? TEDIS_DELETE_DENIED_REASON : undefined}
									onClick={() =>
										askRemoval({
											kind: "domain",
											id: domain.id,
											name: domain.hostname,
										})
									}
									icon={<Trash className="size-4" />}
								></Button>
							}
						/>
					))}
				</Collection>
			</SettingsSection>

			<SettingsSection heading="Lifecycle">
				<Button
					variant="outline"
					disabled={!canManage || rotateAccessKey.isPending}
					onClick={() =>
						requireRotateStepUp((token) => rotateAccessKey.mutate(token))
					}
				>
					Rotate identity access key
				</Button>
				<Button
					variant="outline"
					disabled={!canCreateTedis}
					title={!canCreateTedis ? TEDIS_CREATE_DENIED_REASON : undefined}
					onClick={() =>
						void navigate({
							to: "/team/new",
							search: { channel: "none", mode: "basic", from: tediId },
						})
					}
				>
					Duplicate
				</Button>
				<Button
					variant="destructive"
					disabled={!canDelete || retire.isPending}
					title={!canDelete ? TEDIS_DELETE_DENIED_REASON : undefined}
					onClick={() => {
						retire.reset();
						setRetireOpen(true);
					}}
				>
					Retire tedi
				</Button>
				<ConfirmDialog
					open={retireOpen}
					onOpenChange={setRetireOpen}
					title="Retire this tedi?"
					description="The worker identity and runtime stop immediately. Memory, rationale, skills, artifacts, growth history, and audit records are kept."
					confirmLabel="Retire tedi"
					pendingLabel="Retiring…"
					destructive
					isPending={retire.isPending}
					error={retire.error}
					onConfirm={() => retire.mutate()}
				/>
			</SettingsSection>
			<ConfirmDialog
				open={removalOpen}
				onOpenChange={setRemovalOpen}
				title={removal.title}
				description={removal.description}
				confirmLabel={removal.confirmLabel}
				pendingLabel={removal.pendingLabel}
				destructive
				isPending={removal.mutation.isPending}
				onConfirm={confirmRemoval}
			/>
			<RotateStepUpDialog />
		</Grid>
	);
}
