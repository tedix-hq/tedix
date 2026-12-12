import { ListLayout } from "@/components/kumo/page-shell";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
	RunnerProviderApiKeySchema,
	type RunnerProvider,
	type RunnerPolicyRevision,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import { modelsDevProviderFor } from "@tedix/api-contract/utils/models-dev";
import {
	canListProviderKeyModels,
	effectiveProviders,
	gatewayProviderId,
	orderedProviders,
	providerKeyId,
	providerKeyInstanceSecretName,
	servesBackgroundModel,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { useState } from "react";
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
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Sheet, SheetContent } from "@/components/kumo/sheet";
import { Surface } from "@/components/kumo/surface";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import {
	dispatcherHealthQueryOptions,
	modelCatalogQueryOptions,
	operationalContextQueryOptions,
	osQuery,
} from "@/lib/os-query-options";
import {
	ProviderKeyDialog,
	type ProviderKeySettings,
	type ProviderKeyTest,
} from "@/components/provider-key-dialog";
import { ProviderHistory } from "@/components/provider-history";
import {
	type GatewaySettings,
	type GatewayTest,
	ProviderGatewayDialog,
} from "@/components/provider-gateway-dialog";
import { ProviderOpenCodeImportDialog } from "@/components/provider-opencode-import-dialog";
import { moveSource, setTedixCredits } from "@/lib/runner-policy";
import {
	describeProviderTest,
	diffRunnerPolicies,
} from "@/lib/runner-policy-diff";
import {
	addCustomModel,
	addListedProviderModels,
	addProvider,
	gatewayHeaderSecretName,
	gatewaySecretName,
	gatewaySecretRef,
	providerRemovalUses,
	removeProvider,
	reportedLocalProvider,
	setModelGoodAt,
	setModelLimitsAndPrices,
	setGatewayProvider,
	setModelHidden,
	setProviderEfforts,
	setProviderEnabled,
	setProviderKey,
	setProviderSpendLimit,
	setProviderUseForCodingWork,
} from "@/lib/runner-policy-provider-edits";
import {
	type ProviderSummary,
	resolveProviderSummaries,
} from "@/lib/runner-policy-providers-read";
import { isRevisionConflict } from "@/lib/use-os-preferences";
import { ProviderRow, TedixCreditsRow } from "./coding-models-provider-row";
import { ProviderDetails, type DetailsTab } from "./coding-models-details";
import { type ProviderActions } from "./coding-models-actions";
import { AddProviderDialog, AddProviderMenu } from "./coding-models-setup";
import { providerStatus } from "./coding-models-status";
import {
	errorText,
	hasOwnCredential,
	offersCodingWork,
	providerSecret,
	type ProviderSpend,
	type ProviderTestRun,
} from "./coding-models-shared";
import { SpendLimitDialog } from "./coding-models-usage-tab";

const CONFLICT_MESSAGE =
	"Someone saved a newer version of these settings first. The page now shows their version; make your change again.";

/**
 * The organization's providers and the models each one offers, for coding
 * and chat. Chat and Clef use only enabled providers and models that are not
 * hidden; Clef reads each model's good-at line. Saves go through the runner
 * policy with its current revision.
 */
export function CodingModelsApp() {
	const queryClient = useQueryClient();
	const policyQuery = useQuery(
		osQuery.dispatcherHealth.getRunnerPolicy.queryOptions(),
	);
	const healthQuery = useQuery(dispatcherHealthQueryOptions());
	const catalogQuery = useQuery(
		osQuery.modelCatalog.listProviderModels.queryOptions({
			input: {},
			staleTime: 5 * 60_000,
		}),
	);
	const catalogModels = catalogQuery.data?.models ?? [];
	const chatCatalog = useQuery(modelCatalogQueryOptions());
	const routing = useQuery(osQuery.routingMode.get.queryOptions({ input: {} }));
	const canEdit = routing.data?.canEdit ?? false;
	const current = policyQuery.data?.current;
	const policy = current?.policy ?? policyQuery.data?.inherited;
	const [message, setMessage] = useState<string | null>(null);
	const [importing, setImporting] = useState(false);
	const [adding, setAdding] = useState<{
		open: boolean;
		kind: "subscription" | "local";
	}>({ open: false, kind: "subscription" });
	const [keyDialog, setKeyDialog] = useState<{
		instance: string;
		replacing?: { id: string; name: string; settings: ProviderKeySettings };
	} | null>(null);
	const [gatewayDialog, setGatewayDialog] = useState<{
		replacing?: {
			id: string;
			name: string;
			headerNames?: string[];
			settings: GatewaySettings;
		};
	} | null>(null);
	// Each overlay keeps its provider id after closing, so its content stays
	// in place during the exit animation.
	const [details, setDetails] = useState<{
		id: string | null;
		open: boolean;
		tab: DetailsTab;
	}>(() => {
		const id = new URLSearchParams(globalThis.location?.search).get("provider");
		return { id, open: Boolean(id), tab: id ? "usage" : "overview" };
	});
	const [limitFor, setLimitFor] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const [removing, setRemoving] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const [confirmedUses, setConfirmedUses] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [codingWorkFor, setCodingWorkFor] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const [test, setTest] = useState<ProviderTestRun | null>(null);
	const context = useQuery(operationalContextQueryOptions()).data;
	const organizationId = context?.organization?.id;
	const canImport =
		canEdit ||
		(context?.authority?.authType === "user" &&
			context.authority.role === "admin");
	// Only owners and admins may read secret hints; others see no hint.
	const secretsQuery = useQuery({
		...osQuery.secrets.list.queryOptions({
			input: { organizationId: organizationId ?? "" },
		}),
		enabled: canImport && Boolean(organizationId),
		retry: false,
	});
	const spendQuery = useQuery(
		osQuery.dispatcherHealth.getProviderKeySpend.queryOptions({ input: {} }),
	);
	const publishPolicy = async (saved: RunnerPolicyRevision) => {
		setMessage(null);
		queryClient.setQueryData(
			osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
			{ current: saved },
		);
		await queryClient.invalidateQueries({
			queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.key(),
		});
		void queryClient.invalidateQueries({
			queryKey: osQuery.modelCatalog.list.key(),
		});
		void queryClient.invalidateQueries({
			queryKey: osQuery.dispatcherHealth.getProviderKeySpend.key(),
		});
	};

	const removalPreview = useMutation({
		mutationFn: async (id: string) => {
			const readWork = async (disposition: "accepted" | "proposed") => {
				const work: Pick<WorkItem, "id" | "title" | "metadata">[] = [];
				const limit = 100;
				let offset = 0;
				while (true) {
					const page = await queryClient.fetchQuery({
						...osQuery.workItems.list.queryOptions({
							input: { disposition, limit, offset },
						}),
						staleTime: 0,
					});
					for (const { id, title, metadata } of page.data)
						work.push({ id, title, metadata });
					if (!page.pagination.hasMore) return work;
					offset += limit;
				}
			};
			const [accepted, proposed] = await Promise.all([
				readWork("accepted"),
				readWork("proposed"),
				chatCatalog.refetch({ throwOnError: true }),
				healthQuery.refetch({ throwOnError: true }),
				policyQuery.refetch({ throwOnError: true }),
			]);
			return { id, work: [...accepted, ...proposed] };
		},
	});

	const save = useMutation({
		mutationFn: (input: {
			previous: OrganizationRunnerPolicy;
			policy: OrganizationRunnerPolicy;
			expectedRevision?: number;
			reason?: string;
		}) =>
			osApi.dispatcherHealth.setRunnerPolicy({
				expectedRevision: input.expectedRevision ?? current?.revision ?? 0,
				policy: input.policy,
				reason:
					input.reason ??
					diffRunnerPolicies(input.previous, input.policy)
						.join("; ")
						.slice(0, 300),
			}),
		onSuccess: async (saved) => {
			setAdding((state) => ({ ...state, open: false }));
			await publishPolicy(saved);
		},
		onError: (error) => {
			if (isRevisionConflict(error)) {
				setMessage(CONFLICT_MESSAGE);
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				});
			} else {
				setMessage(errorText(error));
			}
		},
	});

	if (!policy)
		return (
			<ListState
				query={policyQuery}
				label="providers"
				rowClassName="h-14"
				isEmpty
				empty={
					<ListEmpty
						title="No provider settings yet"
						description="This organization has no provider settings to show. Ask an organization owner or admin to add a provider."
					/>
				}
			/>
		);

	const listed = effectiveProviders(policy);
	const backgroundModels = (chatCatalog.data?.models ?? []).filter(
		(model) =>
			model.allowed &&
			model.selectable &&
			servesBackgroundModel(policy, model.provider),
	);
	const summaries = new Map<string, ProviderSummary>(
		resolveProviderSummaries(policy, healthQuery.data?.data ?? []).map((p) => [
			p.id,
			p,
		]),
	);
	// Model servers that runners report show up, off, until the organization lists them.
	const providers: RunnerProviders = { ...listed };
	for (const [id, summary] of summaries)
		if (!providers[id] && summary.reportedKind === "local")
			providers[id] = reportedLocalProvider(summary);
	const ordered = orderedProviders(providers, policy.sourceOrder);
	const commit = (edit: () => OrganizationRunnerPolicy) => {
		try {
			save.mutate({ previous: policy, policy: edit() });
		} catch (error) {
			setMessage(errorText(error));
		}
	};
	const secrets = secretsQuery.data?.data ?? [];
	const spendFor = (id: string): ProviderSpend | undefined =>
		spendQuery.isSuccess
			? spendQuery.data.providers.find((p) => p.providerId === id)
			: undefined;
	const checkFor = (id: string) =>
		spendQuery.data?.checks?.find((check) => check.providerId === id);
	const hintFor = (provider: RunnerProvider) => {
		const name = providerSecret(provider);
		return name ? (secrets.find((s) => s.name === name)?.hint ?? null) : null;
	};
	const refreshSecrets = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.secrets.list.key(),
		});
	/** Store the key, test it live, then save the provider (off when the test fails). */
	const saveKey = async (input: {
		name: string;
		settings: ProviderKeySettings;
		secret: string;
		model?: string;
	}): Promise<ProviderKeyTest> => {
		if (!organizationId || !keyDialog)
			throw new Error("The organization is still loading.");
		const replacement = keyDialog.replacing;
		const existing = replacement && listed[replacement.id]?.apiKey;
		if (replacement && !existing)
			throw new Error("That provider no longer exists.");
		const { instance } = keyDialog;
		const id =
			replacement?.id ?? `${providerKeyId(input.settings.vendor)}-${instance}`;
		const secretRef =
			existing?.secretRef ?? providerKeyInstanceSecretName(instance);
		const apiKey = RunnerProviderApiKeySchema.parse({
			...input.settings,
			secretRef,
		});
		await osApi.secrets.set({
			organizationId,
			name: secretRef,
			value: input.secret,
		});
		await refreshSecrets();
		const result = await osApi.dispatcherHealth.testProviderKey({
			apiKey,
			model: input.model,
		});
		let next = setProviderKey(policy, {
			id,
			name: input.name,
			apiKey: result.accountId
				? { ...apiKey, accountId: result.accountId }
				: apiKey,
			enabled: result.ok,
		});
		if (
			result.ok &&
			result.model &&
			(!existing || input.settings.vendor === "google")
		)
			next = addCustomModel(next, id, result.model);
		await save.mutateAsync({
			previous: policy,
			reason: replacement ? `Replaced key for ${id}` : undefined,
			policy: next,
		});
		return result;
	};
	/**
	 * Store the gateway's key, list its models and test one call, then save the
	 * gateway (off when the test fails) with the model that answered.
	 */
	const saveGateway = async (input: {
		name: string;
		settings: GatewaySettings;
		secret: string;
		headers: Array<{ name: string; value: string }>;
		model?: string;
	}): Promise<{ id: string; test: GatewayTest }> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const id =
			gatewayDialog?.replacing?.id ?? gatewayProviderId(input.name) ?? "";
		if (!id) throw new Error("Name the gateway with letters or digits.");
		if (!gatewayDialog?.replacing && providers[id])
			throw new Error(`A provider named ${input.name.trim()} already exists.`);
		const existing = providers[id]?.gateway;
		const secretRef = existing
			? gatewaySecretRef(existing)
			: gatewaySecretName(id);
		// Entered headers replace the list; none entered keeps the saved one.
		const headerSecretRefs = input.headers.length
			? Object.fromEntries(
					input.headers.map((header) => [
						header.name,
						gatewayHeaderSecretName(id, header.name),
					]),
				)
			: providers[id]?.gateway?.headerSecretRefs;
		const gateway = {
			...(input.settings.type === "cloudflare-ai-gateway"
				? { ...input.settings, tokenSecretRef: secretRef }
				: { ...input.settings, keySecretRef: secretRef }),
			...(headerSecretRefs ? { headerSecretRefs } : {}),
		};
		for (const header of input.headers)
			await osApi.secrets.set({
				organizationId,
				name: gatewayHeaderSecretName(id, header.name),
				value: header.value,
			});
		await osApi.secrets.set({
			organizationId,
			name: secretRef,
			value: input.secret,
		});
		await refreshSecrets();
		const result = await osApi.dispatcherHealth.testRunnerGateway({
			gateway,
			...(input.model ? { model: input.model } : {}),
		});
		await save.mutateAsync({
			previous: policy,
			reason: listed[id] ? `Replaced key for ${id}` : undefined,
			policy: setGatewayProvider(policy, {
				id,
				name: input.name,
				gateway,
				enabled: result.call.ok,
				models: result.call.model ? [result.call.model] : [],
			}),
		});
		return { id, test: result };
	};
	/** Remove the provider first, so no call reads a key that is being deleted. */
	const remove = async (id: string) => {
		const provider = providers[id];
		await save.mutateAsync({
			previous: policy,
			policy: removeProvider(policy, id),
		});
		const secretRef = provider && providerSecret(provider);
		if (!organizationId || !secretRef) return;
		const names = [
			secretRef,
			...Object.values(provider?.gateway?.headerSecretRefs ?? {}),
		];
		for (const secret of secrets.filter((s) => names.includes(s.name)))
			await osApi.secrets.delete({ organizationId, secretId: secret.id });
		await refreshSecrets();
	};
	/** List the provider's models again and add any new ones hidden. */
	const refreshModels = async (id: string): Promise<string> => {
		const provider = providers[id];
		const expectedRevision = current?.revision ?? 0;
		let models: string[];
		if (provider?.gateway) {
			const result = await osApi.dispatcherHealth.testRunnerGateway({
				gateway: provider.gateway,
				model: Object.keys(provider.models).find(
					(slug) => !provider.models[slug]?.hidden,
				),
			});
			if (result.status === "auth_failed" || result.status === "unreachable")
				throw new Error(
					result.modelsError ?? describeProviderTest(result.status, 0),
				);
			if (result.models.length === 0)
				throw new Error(
					result.modelsError ?? "The gateway lists no models to add.",
				);
			models = result.models;
		} else {
			({ models } = await osApi.dispatcherHealth.listProviderKeyModels({
				providerId: id,
			}));
		}
		const { policy: next, added } = addListedProviderModels(policy, id, models);
		if (added.length === 0) return "No new models. The list is up to date.";
		await save.mutateAsync({
			previous: policy,
			policy: next,
			expectedRevision,
		});
		return `Added ${added.length} ${added.length === 1 ? "model" : "models"}, hidden until you turn them on.`;
	};
	/** One short call through the provider; lists the models it can use. */
	const runTest = (id: string) => {
		const provider = providers[id];
		if (!provider) return;
		setTest({ id, running: true });
		const call = async () => {
			if (provider.kind === "gateway" && provider.gateway) {
				const model = Object.keys(provider.models).find(
					(slug) => !provider.models[slug]?.hidden,
				);
				const result = await osApi.dispatcherHealth.testRunnerGateway({
					gateway: provider.gateway,
					model,
				});
				if (!provider.enabled && result.call.ok && result.call.model) {
					await save.mutateAsync({
						previous: policy,
						policy: setProviderEnabled(
							addCustomModel(policy, id, result.call.model),
							id,
							true,
						),
					});
				}
				return {
					status: result.call.ok ? ("ok" as const) : result.status,
					models: result.models,
					calledModel: result.call.model,
				};
			}
			if (provider.apiKey) {
				const result = await osApi.dispatcherHealth.testProviderKey({
					apiKey: provider.apiKey,
				});
				return {
					status: result.status,
					models: result.models,
					calledModel: result.model,
				};
			}
			throw new Error("Only your own keys and gateways can be tested here.");
		};
		call()
			.then((result) => setTest({ id, running: false, result }))
			.catch((error) =>
				setTest({ id, running: false, error: errorText(error) }),
			);
	};
	const replace = (id: string) => {
		const provider = providers[id];
		if (provider?.gateway) {
			const gateway = provider.gateway;
			setGatewayDialog({
				replacing: {
					id,
					name: provider.name,
					headerNames: Object.keys(gateway.headerSecretRefs ?? {}),
					settings:
						gateway.type === "cloudflare-ai-gateway"
							? {
									type: gateway.type,
									accountId: gateway.accountId,
									gatewayId: gateway.gatewayId,
								}
							: { type: gateway.type, baseUrl: gateway.baseUrl },
				},
			});
		} else if (provider?.apiKey) {
			const { secretRef: _ref, ...settings } = provider.apiKey;
			setKeyDialog({
				instance: crypto.randomUUID(),
				replacing: { id, name: provider.name, settings },
			});
		}
	};
	const openDetails = (id: string, tab: DetailsTab = "overview") =>
		setDetails({ id, open: true, tab });
	const actionsFor = (
		id: string,
		provider: RunnerProvider,
		index: number,
	): ProviderActions => ({
		onDetails: () => openDetails(id),
		onTest: hasOwnCredential(provider)
			? () => {
					openDetails(id);
					runTest(id);
				}
			: undefined,
		onReplace: hasOwnCredential(provider) ? () => replace(id) : undefined,
		onLimit: hasOwnCredential(provider)
			? () => setLimitFor({ id, open: true })
			: undefined,
		onCodingWork: offersCodingWork(provider)
			? () =>
					provider.useForCodingWork
						? commit(() => setProviderUseForCodingWork(policy, id, false))
						: setCodingWorkFor({ id, open: true })
			: undefined,
		onMove:
			listed[id] !== undefined
				? (direction) =>
						commit(() => moveSource(policy, providers, id, direction))
				: undefined,
		canMoveUp: index > 0,
		canMoveDown: index < ordered.length - 1,
		onRemove: canRemove(id, provider, listed)
			? () => {
					setConfirmedUses(new Set());
					setRemoving({ id, open: true });
					removalPreview.mutate(id);
				}
			: undefined,
	});

	const detailsProvider = details.id ? providers[details.id] : undefined;
	const limitProvider = limitFor.id ? providers[limitFor.id] : undefined;
	const removingProvider = removing.id ? providers[removing.id] : undefined;
	const removalUses =
		removing.id &&
		removalPreview.data?.id === removing.id &&
		chatCatalog.isSuccess &&
		healthQuery.isSuccess
			? providerRemovalUses({
					id: removing.id,
					policy,
					chatCatalog: chatCatalog.data,
					work: removalPreview.data.work,
					machines: summaries.get(removing.id)?.machines ?? [],
				})
			: null;
	const removalReady =
		canEdit &&
		!save.isPending &&
		!policyQuery.isFetching &&
		!chatCatalog.isFetching &&
		!healthQuery.isFetching &&
		policyQuery.isSuccess &&
		removing.id !== null &&
		removingProvider !== undefined &&
		canRemove(removing.id, removingProvider, listed) &&
		removalUses?.every((use) => confirmedUses.has(use.key));
	const codingWorkProvider = codingWorkFor.id
		? providers[codingWorkFor.id]
		: undefined;

	return (
		<Tabs defaultValue="providers" className="min-w-0">
			<TabsList aria-label="Provider settings" variant="line">
				<TabsTrigger value="providers">Providers</TabsTrigger>
				<TabsTrigger value="history">History</TabsTrigger>
			</TabsList>
			<TabsContent value="providers" className="pt-3">
				<ListLayout
					toolbar={
						<>
							<Text role="caption" tone="secondary">
								Sources are tried from the top. Chat and coding use only
								providers that are on and models that are not hidden.{" "}
								{current
									? `Revision #${current.revision}.`
									: "Not customized yet."}
							</Text>
							{canImport && (
								<AddProviderMenu
									busy={save.isPending}
									canEdit={canEdit}
									onKey={() => setKeyDialog({ instance: crypto.randomUUID() })}
									onGateway={() => setGatewayDialog({})}
									onImport={() => setImporting(true)}
									onTemplate={(kind) => setAdding({ open: true, kind })}
								/>
							)}
						</>
					}
				>
					{message && (
						<Alert variant="destructive">
							<AlertTitle>Not saved</AlertTitle>
							<AlertDescription>{message}</AlertDescription>
						</Alert>
					)}
					<TedixCreditsRow
						off={tedixCreditsOff(policy)}
						canEdit={canEdit}
						busy={save.isPending}
						onChange={(on) => commit(() => setTedixCredits(policy, on))}
					/>
					<Surface className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
						<div>
							<Text weight="medium">Background model</Text>
							<Text role="caption" tone="secondary">
								Used for chat titles, default routing, and conversation
								summaries.
							</Text>
						</div>
						<Select
							value={policy.backgroundModelRef ?? ""}
							disabled={!canEdit || save.isPending}
							onValueChange={(value) => {
								if (value === null) return;
								commit(() => ({
									...policy,
									backgroundModelRef: value || undefined,
								}));
							}}
						>
							<SelectTrigger
								aria-label="Background model"
								size="sm"
								className="max-w-full"
							>
								<SelectValue>
									{(value) =>
										value
											? (backgroundModels.find((model) => model.ref === value)
													?.label ?? String(value))
											: "Platform default"
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="">Platform default</SelectItem>
								{backgroundModels.map((model) => (
									<SelectItem key={model.ref} value={model.ref}>
										{model.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Surface>
					<ListState
						query={policyQuery}
						label="providers"
						rowClassName="h-14"
						isEmpty={ordered.length === 0}
						empty={
							<ListEmpty
								title="No providers yet"
								description={
									canEdit
										? "Choose Add provider to add your key, your gateway, a subscription or a model on your Mac."
										: "Ask an organization owner or admin to add a provider."
								}
							/>
						}
					>
						<Surface className="overflow-hidden p-0">
							<ul aria-label="Providers, in the order they are tried">
								{ordered.map(([id, provider], index) => (
									<ProviderRow
										key={id}
										position={index + 1}
										provider={provider}
										status={providerStatus(
											provider,
											summaries.get(id),
											spendFor(id),
											checkFor(id),
										)}
										spend={spendFor(id)}
										spendState={spendQuery}
										testing={test?.id === id && test.running}
										canEdit={canEdit}
										busy={save.isPending}
										onToggle={(enabled) =>
											commit(() =>
												setProviderEnabled(policy, id, enabled, providers[id]),
											)
										}
										actions={actionsFor(id, provider, index)}
									/>
								))}
							</ul>
						</Surface>
					</ListState>
				</ListLayout>
			</TabsContent>
			<TabsContent value="history" className="pt-3">
				<ProviderHistory currentRevision={current?.revision ?? 0} />
			</TabsContent>
			<Sheet
				open={details.open && Boolean(detailsProvider)}
				onOpenChange={(open) => setDetails((state) => ({ ...state, open }))}
			>
				<SheetContent size="2xl">
					{details.id && detailsProvider && (
						<ProviderDetails
							key={details.id}
							id={details.id}
							tab={details.tab}
							onTab={(tab) => setDetails((state) => ({ ...state, tab }))}
							provider={detailsProvider}
							live={summaries.get(details.id)}
							status={providerStatus(
								detailsProvider,
								summaries.get(details.id),
								spendFor(details.id),
								checkFor(details.id),
							)}
							spend={spendFor(details.id)}
							spendState={spendQuery}
							hint={hintFor(detailsProvider)}
							catalog={catalogModels.filter(
								(m) => m.provider === modelsDevProviderFor(detailsProvider),
							)}
							catalogState={catalogQuery}
							test={test?.id === details.id ? test : null}
							canEdit={canEdit}
							busy={save.isPending}
							onToggle={(enabled) =>
								commit(() =>
									setProviderEnabled(
										policy,
										details.id!,
										enabled,
										providers[details.id!],
									),
								)
							}
							actions={actionsFor(
								details.id,
								detailsProvider,
								ordered.findIndex(([id]) => id === details.id),
							)}
							onHidden={(slugs, hidden) =>
								commit(() =>
									slugs.reduce(
										(next, slug) =>
											setModelHidden(next, details.id!, slug, hidden),
										policy,
									),
								)
							}
							onGoodAt={(slug, line) =>
								commit(() => setModelGoodAt(policy, details.id!, slug, line))
							}
							onEfforts={(efforts) =>
								commit(() => setProviderEfforts(policy, details.id!, efforts))
							}
							onLimitsAndPrices={(slug, values) =>
								commit(() =>
									setModelLimitsAndPrices(policy, details.id!, slug, values),
								)
							}
							onAddModels={(slugs) =>
								commit(() =>
									slugs.reduce(
										(next, slug) => addCustomModel(next, details.id!, slug),
										policy,
									),
								)
							}
							onRefreshModels={
								detailsProvider.gateway ||
								canListProviderKeyModels(detailsProvider.apiKey?.vendor)
									? () => refreshModels(details.id!)
									: undefined
							}
						/>
					)}
				</SheetContent>
			</Sheet>
			<SpendLimitDialog
				open={limitFor.open}
				onOpenChange={(open) => setLimitFor((state) => ({ ...state, open }))}
				provider={limitProvider}
				busy={save.isPending}
				onSave={(limit) => {
					if (!limitFor.id) return;
					const id = limitFor.id;
					setLimitFor((state) => ({ ...state, open: false }));
					commit(() => setProviderSpendLimit(policy, id, limit));
				}}
			/>
			<AlertDialog
				open={removing.open}
				onOpenChange={(open) => setRemoving((state) => ({ ...state, open }))}
			>
				<AlertDialogContent size="sm">
					<AlertDialogHeader>
						<AlertDialogTitle>
							Remove {removingProvider?.name ?? "provider"}?
						</AlertDialogTitle>
						<AlertDialogDescription>
							{removingProvider && providerSecret(removingProvider)
								? "Chat and coding stop using it right away, and Tedix deletes its stored key. To use it again, add it with a new key."
								: "Chat and coding stop using it right away. You can add it again from Add provider."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<div className="grid gap-2 px-4 pb-3 sm:px-5">
						{removalPreview.isError ||
						chatCatalog.isError ||
						healthQuery.isError ||
						policyQuery.isError ? (
							<>
								<Text role="body">Couldn’t check what uses this provider.</Text>
								<Button
									size="sm"
									variant="outline"
									disabled={removalPreview.isPending}
									onClick={() => {
										if (!removing.id) return;
										setConfirmedUses(new Set());
										removalPreview.mutate(removing.id);
									}}
								>
									Try again
								</Button>
							</>
						) : !removalUses ? (
							<Text role="body">Checking what uses this provider…</Text>
						) : removalUses.length ? (
							<>
								<Text role="body" weight="medium">
									Confirm each use before removing this provider.
								</Text>
								<fieldset className="grid gap-2">
									<legend className="sr-only">Uses to confirm</legend>
									{removalUses.map(({ key, label }) => (
										<label key={key} className="flex items-start gap-2">
											<span className="flex h-lh shrink-0 items-center">
												<Checkbox
													aria-label={label}
													checked={confirmedUses.has(key)}
													onCheckedChange={(checked) =>
														setConfirmedUses((previous) => {
															const next = new Set(previous);
															if (checked) next.add(key);
															else next.delete(key);
															return next;
														})
													}
												/>
											</span>
											<Text
												as="span"
												role="body"
												className="min-w-0 wrap-anywhere"
											>
												{label}
											</Text>
										</label>
									))}
								</fieldset>
							</>
						) : (
							<Text role="body">No current uses found.</Text>
						)}
					</div>
					<AlertDialogFooter>
						<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
						<AlertDialogAction
							size="sm"
							variant="destructive"
							disabled={!removalReady}
							onClick={() => {
								const id = removing.id;
								if (!id || !removalReady) return;
								if (details.id === id)
									setDetails((state) => ({ ...state, open: false }));
								remove(id).catch((error) => setMessage(errorText(error)));
							}}
						>
							{removingProvider && providerSecret(removingProvider)
								? "Remove provider and key"
								: "Remove provider"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<AlertDialog
				open={codingWorkFor.open}
				onOpenChange={(open) =>
					setCodingWorkFor((state) => ({ ...state, open }))
				}
			>
				<AlertDialogContent size="sm">
					<AlertDialogHeader>
						<AlertDialogTitle>
							Use {codingWorkProvider?.name ?? "this provider"} for coding Work?
						</AlertDialogTitle>
						<AlertDialogDescription>
							A runner working on a Work Item routed here gets its temporary
							credential without asking you each time. The provider must stay
							on, list the model and stay under its spend limit. You can turn
							this off again from the menu.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
						<AlertDialogAction
							size="sm"
							disabled={save.isPending}
							onClick={() => {
								const id = codingWorkFor.id;
								if (id)
									commit(() => setProviderUseForCodingWork(policy, id, true));
							}}
						>
							Use for coding Work
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			{keyDialog && (
				<ProviderKeyDialog
					open
					replacing={keyDialog.replacing?.settings}
					initialName={keyDialog.replacing?.name}
					onOpenChange={(open) => {
						if (!open) setKeyDialog(null);
					}}
					onSave={saveKey}
				/>
			)}
			{gatewayDialog && (
				<ProviderGatewayDialog
					open
					replacing={gatewayDialog.replacing}
					onOpenChange={(open) => {
						if (!open) setGatewayDialog(null);
					}}
					onSave={saveGateway}
					onModels={async (id, models) => {
						await save.mutateAsync({
							previous: policy,
							policy: models.reduce(
								(next, model) => addCustomModel(next, id, model),
								policy,
							),
						});
					}}
				/>
			)}
			<AddProviderDialog
				open={adding.open}
				kind={adding.kind}
				onOpenChange={(open) => setAdding((state) => ({ ...state, open }))}
				busy={save.isPending}
				onAdd={(input) => commit(() => addProvider(policy, input).policy)}
				catalogModels={catalogModels}
			/>
			<ProviderOpenCodeImportDialog
				open={importing}
				onOpenChange={setImporting}
				existingIds={Object.keys(providers)}
				onSave={async (gateways) => {
					try {
						const saved = await osApi.dispatcherHealth.importOpenCodeGateways({
							expectedRevision: current?.revision ?? 0,
							gateways,
						});
						await Promise.all([publishPolicy(saved), refreshSecrets()]);
					} catch (error) {
						if (isRevisionConflict(error)) {
							void queryClient.invalidateQueries({
								queryKey: osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
							});
							throw new Error(CONFLICT_MESSAGE);
						}
						throw error;
					}
				}}
			/>
		</Tabs>
	);
}

/**
 * Your own keys and gateways, and providers the organization added itself.
 * Tedix's built-in sources and model servers runners report are turned off
 * instead.
 */
function canRemove(
	id: string,
	provider: RunnerProvider,
	listed: RunnerProviders,
) {
	if (!listed[id] || provider.kind === "tedix_included") return false;
	return hasOwnCredential(provider) || !platformRunnerPolicy.providers?.[id];
}
