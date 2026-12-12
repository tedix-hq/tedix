import {
	currentExecutorName,
	mapRunnerExecutorNames,
} from "@tedix/api-contract/utils/legacy-executor-name";
import {
	CaretDown,
	Check,
	DotsThree,
	Info,
	PencilSimple,
	Plus,
} from "@phosphor-icons/react";
import { ListLayout } from "@/components/kumo/page-shell";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
	RunnerProviderApiKeySchema,
	type RunnerProvider,
	type RunnerProviderKind,
	type RunnerProviderModel,
	type RunnerPolicyRevision,
	type RunnerProviders,
	runnerProviderModelSchema,
} from "@tedix/api-contract/schemas/runner-policy";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import {
	formatContextTokens,
	isModelsDevRetired,
	modelsDevModelIdForApiKey,
	modelsDevProviderFor,
} from "@tedix/api-contract/utils/models-dev";
import {
	canListProviderKeyModels,
	effectiveProviders,
	gatewayProviderId,
	isCodingKeyVendor,
	orderedProviders,
	providerKeyId,
	providerKeyInstanceSecretName,
	servesBackgroundModel,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { type ReactNode, useState } from "react";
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
import { AppLogo } from "@/components/app-logo";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Meter } from "@/components/kumo/meter";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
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
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import { formatCount, formatUsd } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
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
import {
	addCustomModel,
	addListedProviderModels,
	addProvider,
	describeProviderTest,
	diffRunnerPolicies,
	gatewayHeaderSecretName,
	gatewaySecretName,
	gatewaySecretRef,
	moveSource,
	PROVIDER_TEMPLATES,
	type ProviderSummary,
	providerRemovalUses,
	removeProvider,
	reportedLocalProvider,
	resolveProviderSummaries,
	type ModelLimitsAndPrices,
	setModelGoodAt,
	setModelLimitsAndPrices,
	setGatewayProvider,
	setModelHidden,
	setProviderEfforts,
	setProviderEnabled,
	PROVIDER_EFFORT_LEVELS,
	setProviderKey,
	setProviderSpendLimit,
	setProviderUseForCodingWork,
	setTedixCredits,
} from "@/lib/runner-policy";
import { isRevisionConflict } from "@/lib/use-os-preferences";

type ProviderTestStatus = Parameters<typeof describeProviderTest>[0];

type ProviderSpend = {
	costUsd: number;
	calls: number;
	lastSuccessAt: string | null;
	lastErrorAt: string | null;
	lastErrorModel: string | null;
	daily: { day: string; costUsd: number; calls: number }[];
	models: { model: string; tokens: number; calls: number; costUsd: number }[];
};

/** A connection test of one provider, started from its menu or its details. */
type ProviderTestRun = {
	id: string;
	running: boolean;
	result?: {
		status: ProviderTestStatus;
		models: string[];
		/** The model the test call used. */
		calledModel?: string | null;
	};
	error?: string;
};

type StatusVariant = "success" | "error" | "warning" | "secondary";

const CONFLICT_MESSAGE =
	"Someone saved a newer version of these settings first. The page now shows their version; make your change again.";

/** Short kind labels for the compact rows. */
const KIND_LABELS: Record<RunnerProviderKind, string> = {
	tedix_included: "Included",
	api_key: "Your key",
	gateway: "Your gateway",
	subscription: "Subscription",
	local: "This Mac",
};

/** Models listed in the details table before "Show more". */
const MODELS_SHOWN = 50;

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
	const storedPolicy = current?.policy ?? policyQuery.data?.inherited;
	const policy = storedPolicy && {
		...storedPolicy,
		routing: mapRunnerExecutorNames(storedPolicy.routing, currentExecutorName),
		runners: mapRunnerExecutorNames(storedPolicy.runners, currentExecutorName),
	};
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

function errorText(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

/** The organization secret a provider reads, by name only; never its value. */
function providerSecret(provider: RunnerProvider) {
	if (provider.apiKey) return provider.apiKey.secretRef;
	if (provider.gateway) return gatewaySecretRef(provider.gateway);
	return undefined;
}

function hasOwnCredential(provider: RunnerProvider) {
	return Boolean(
		(provider.kind === "api_key" && provider.apiKey) ||
		(provider.kind === "gateway" && provider.gateway),
	);
}

/** What chat and coding Work use this provider for. */
function providerUse(provider: RunnerProvider) {
	if (provider.chatProviders?.length || provider.kind === "gateway")
		return provider.executor ? "Chat and coding" : "Chat";
	return "Coding";
}

function offersCodingWork(provider: RunnerProvider) {
	return Boolean(
		provider.gateway ||
		(provider.kind === "api_key" &&
			provider.apiKey &&
			isCodingKeyVendor(provider.apiKey.vendor)),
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

const LOGO_DOMAINS: Record<string, string> = {
	anthropic: "anthropic.com",
	openai: "openai.com",
	"azure-openai": "azure.microsoft.com",
	azure: "azure.microsoft.com",
	"aws-bedrock": "aws.amazon.com",
	"amazon-bedrock": "aws.amazon.com",
	"workers-ai": "cloudflare.com",
	cloudflare: "cloudflare.com",
	google: "gemini.google.com",
	"google-vertex": "cloud.google.com",
	codex: "openai.com",
	"claude-code": "claude.ai",
	claude: "claude.ai",
	devin: "devin.ai",
	antigravity: "antigravity.google",
	cursor: "cursor.com",
	opencode: "opencode.ai",
	openrouter: "openrouter.ai",
};

/** The website whose icon stands for a provider, when one is known. */
function providerDomain(provider: RunnerProvider): string | null {
	if (provider.gateway?.type === "cloudflare-ai-gateway")
		return "cloudflare.com";
	if (provider.gateway?.type === "openai-compatible") {
		try {
			return new URL(provider.gateway.baseUrl).hostname
				.split(".")
				.slice(-2)
				.join(".");
		} catch {
			return null;
		}
	}
	for (const key of [
		provider.apiKey?.vendor,
		provider.executor === "opencode" ? undefined : provider.executor,
		provider.vendor,
		provider.priceList?.provider,
		provider.executor,
	])
		if (key && LOGO_DOMAINS[key]) return LOGO_DOMAINS[key];
	return null;
}

function ProviderLogo({
	provider,
	className,
}: {
	provider: RunnerProvider;
	className?: string;
}) {
	return (
		<AppLogo
			id={provider.name}
			name={provider.name}
			domain={providerDomain(provider)}
			size="sm"
			decorative
			className={className}
		/>
	);
}

type ProviderStatus = {
	label: string;
	variant: StatusVariant;
	/** One plain sentence on what the status is based on. */
	detail: string;
	checkedAt?: string;
};

function providerStatus(
	provider: RunnerProvider,
	live: ProviderSummary | undefined,
	spend: ProviderSpend | undefined,
	check: { checkedAt: string; ok: boolean } | undefined,
): ProviderStatus {
	if (!provider.enabled)
		return {
			label: "Off",
			variant: "secondary",
			detail: "Chat and coding skip this provider.",
		};
	if (check)
		return {
			label: check.ok ? "Working" : "Error",
			variant: check.ok ? "success" : "error",
			detail: check.ok
				? "The scheduled connection check passed."
				: "The scheduled connection check failed.",
			checkedAt: check.checkedAt,
		};
	if (
		spend?.lastErrorAt &&
		(!spend.lastSuccessAt || spend.lastErrorAt > spend.lastSuccessAt)
	)
		return {
			label: "Error",
			variant: "error",
			detail: `The last call failed ${absoluteTime(spend.lastErrorAt)}${spend.lastErrorModel ? ` (${spend.lastErrorModel})` : ""}.`,
		};
	if (live?.statusTone === "error")
		return { label: "Error", variant: "error", detail: live.statusLabel };
	if (spend?.lastSuccessAt)
		return {
			label: "Working",
			variant: "success",
			detail: `The last call worked ${absoluteTime(spend.lastSuccessAt)}.`,
		};
	if (live?.connected === true)
		return { label: "Working", variant: "success", detail: live.statusLabel };
	if (live?.connected === false)
		return { label: "Not ready", variant: "warning", detail: live.statusLabel };
	if (hasOwnCredential(provider))
		return {
			label: "Check pending",
			variant: "secondary",
			detail: "Waiting for a scheduled connection check.",
		};
	return {
		label: "Not checked",
		variant: "secondary",
		detail: "On. No recent check shows whether this provider works.",
	};
}

function StatusBadge({ status }: { status: ProviderStatus }) {
	return (
		<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
			<WithTooltip label={status.detail}>
				<span className="inline-flex cursor-default">
					<Badge appearance="dot" variant={status.variant}>
						{status.label}
					</Badge>
				</span>
			</WithTooltip>
			{status.checkedAt && (
				<time dateTime={status.checkedAt} className="text-xs text-kumo-subtle">
					Checked {absoluteTime(status.checkedAt)}
				</time>
			)}
		</span>
	);
}

/**
 * The organization's switch for AI Tedix pays for. Off, Tedix runs no AI it
 * bills to the organization's credits: chat answers through Claude Code on
 * the sender's own computer, and anything else needs the organization's own
 * key or gateway.
 */
function TedixCreditsRow({
	off,
	canEdit,
	busy,
	onChange,
}: {
	off: boolean;
	canEdit: boolean;
	busy: boolean;
	onChange: (on: boolean) => void;
}) {
	return (
		<Surface className="flex items-center justify-between gap-3 px-4 py-3">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="span" weight="medium">
					Tedix credits
				</Text>
				<Popover>
					<PopoverTrigger
						render={
							<Button
								size="icon-xs"
								variant="ghost"
								aria-label="What Tedix credits pay for"
							/>
						}
					>
						<Info aria-hidden size={14} />
					</PopoverTrigger>
					<PopoverContent className="max-w-80 p-3" align="start">
						<Text role="caption">
							{off
								? "Tedix runs no AI billed to your credits. Chat answers through Claude Code signed in on each person's own computer, and waits while that computer is offline. Other AI features need your own key or gateway."
								: "Tedix may run AI for this organization and bill it to your credits. Turn this off to use only your own subscriptions, keys and gateways."}
						</Text>
					</PopoverContent>
				</Popover>
				<Text as="span" role="caption" tone="secondary">
					{off ? "Off" : "On"}
				</Text>
			</span>
			<Switch
				aria-label="Tedix credits"
				checked={!off}
				disabled={!canEdit || busy}
				onCheckedChange={(checked) => onChange(checked === true)}
			/>
		</Surface>
	);
}

function AddProviderMenu({
	busy,
	canEdit,
	onKey,
	onGateway,
	onImport,
	onTemplate,
}: {
	busy: boolean;
	canEdit: boolean;
	onKey: () => void;
	onGateway: () => void;
	onImport: () => void;
	onTemplate: (kind: "subscription" | "local") => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button size="sm" disabled={busy} />}>
				<Plus aria-hidden size={14} />
				Add provider
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-72">
				<DropdownMenuGroup>
					<MenuChoice
						onClick={onKey}
						title="Your key"
						detail="Use a key from your model vendor. The vendor bills you."
					/>
					{canEdit && (
						<>
							<MenuChoice
								onClick={onGateway}
								title="Your gateway"
								detail="Cloudflare AI Gateway, OpenRouter, LiteLLM or Portkey."
							/>
							<MenuChoice
								onClick={() => onTemplate("subscription")}
								title="Subscription"
								detail="A Codex, Claude, Devin or Antigravity plan signed in on a runner."
							/>
							<MenuChoice
								onClick={() => onTemplate("local")}
								title="Local"
								detail="OpenCode with a model server on your own machines."
							/>
						</>
					)}
					<MenuChoice
						onClick={onImport}
						title="Import from OpenCode"
						detail="Paste opencode.json to add its gateways and models."
					/>
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function MenuChoice({
	title,
	detail,
	onClick,
}: {
	title: string;
	detail: string;
	onClick: () => void;
}) {
	return (
		<DropdownMenuItem onClick={onClick} className="items-start py-2">
			<span className="grid gap-0.5">
				<Text as="span" role="control" weight="medium">
					{title}
				</Text>
				<Text as="span" role="caption" tone="secondary">
					{detail}
				</Text>
			</span>
		</DropdownMenuItem>
	);
}

type ProviderActions = {
	onDetails: () => void;
	onTest?: () => void;
	onReplace?: () => void;
	onLimit?: () => void;
	onCodingWork?: () => void;
	onMove?: (direction: -1 | 1) => void;
	canMoveUp: boolean;
	canMoveDown: boolean;
	onRemove?: () => void;
};

function ProviderRow({
	position,
	provider,
	status,
	spend,
	spendState,
	testing,
	canEdit,
	busy,
	onToggle,
	actions,
}: {
	/** Its place in the order sources are tried, from 1. */
	position: number;
	provider: RunnerProvider;
	status: ProviderStatus;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	testing: boolean;
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	actions: ProviderActions;
}) {
	const limit = provider.monthlySpendLimitUsd;
	const spendLabel =
		limit === undefined
			? formatUsd(spend?.costUsd ?? 0)
			: `${formatUsd(spend?.costUsd ?? 0)} of ${formatUsd(limit)}`;
	return (
		<li className="flex items-center gap-1 border-kumo-hairline border-b pe-2 last:border-b-0 hover:bg-kumo-tint">
			<button
				type="button"
				onClick={actions.onDetails}
				aria-label={`${position}. ${provider.name}: details`}
				className="flex min-w-0 flex-1 items-center gap-3 py-2.5 ps-3 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus"
			>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="w-5 shrink-0 text-end tabular-nums max-sm:hidden"
				>
					{position}
				</Text>
				<ProviderLogo provider={provider} className="size-7" />
				<span className="grid min-w-0 flex-1 gap-0.5 sm:flex sm:items-center sm:gap-3">
					<span className="flex min-w-0 items-center gap-2">
						<Text as="span" weight="medium" className="truncate">
							{provider.name}
						</Text>
						<Badge variant="outline" className="shrink-0">
							{KIND_LABELS[provider.kind]}
						</Badge>
					</span>
					<span className="flex items-center gap-3 sm:ms-auto">
						{testing ? (
							<Badge appearance="dot" variant="info">
								Testing…
							</Badge>
						) : (
							<StatusBadge status={status} />
						)}
						{hasOwnCredential(provider) && (
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="tabular-nums sm:w-28 sm:text-end"
							>
								{spendState.isPending
									? "Loading spend…"
									: spendState.isError
										? "Spend unavailable"
										: spendLabel}
							</Text>
						)}
					</span>
				</span>
			</button>
			<Switch
				aria-label={`Enable ${provider.name}`}
				checked={provider.enabled}
				disabled={!canEdit || busy}
				onCheckedChange={(checked) => onToggle(checked === true)}
			/>
			<ProviderMenu
				provider={provider}
				canEdit={canEdit}
				busy={busy}
				testing={testing}
				actions={actions}
			/>
		</li>
	);
}

function ProviderMenu({
	provider,
	canEdit,
	busy,
	testing,
	actions,
}: {
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	testing: boolean;
	actions: ProviderActions;
}) {
	const edits = canEdit
		? [
				actions.onTest && (
					<DropdownMenuItem
						key="test"
						disabled={busy || testing}
						onClick={actions.onTest}
					>
						{testing ? "Testing…" : "Test connection"}
					</DropdownMenuItem>
				),
				actions.onReplace && (
					<DropdownMenuItem
						key="replace"
						disabled={busy}
						onClick={actions.onReplace}
					>
						Replace key
					</DropdownMenuItem>
				),
				actions.onLimit && (
					<DropdownMenuItem
						key="limit"
						disabled={busy}
						onClick={actions.onLimit}
					>
						Set spend limit…
					</DropdownMenuItem>
				),
				actions.onCodingWork && (
					<DropdownMenuItem
						key="coding"
						disabled={busy}
						onClick={actions.onCodingWork}
					>
						<Check
							aria-hidden
							size={14}
							className={provider.useForCodingWork ? "" : "invisible"}
						/>
						Use for coding Work
					</DropdownMenuItem>
				),
			].filter(Boolean)
		: [];
	const move =
		canEdit && actions.onMove
			? [
					<DropdownMenuItem
						key="up"
						disabled={busy || !actions.canMoveUp}
						onClick={() => actions.onMove?.(-1)}
					>
						Move up
					</DropdownMenuItem>,
					<DropdownMenuItem
						key="down"
						disabled={busy || !actions.canMoveDown}
						onClick={() => actions.onMove?.(1)}
					>
						Move down
					</DropdownMenuItem>,
				]
			: [];
	return (
		<DropdownMenu>
			<WithTooltip label="More actions">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Actions for ${provider.name}`}
						/>
					}
				>
					<DotsThree aria-hidden weight="bold" className="size-5" />
				</DropdownMenuTrigger>
			</WithTooltip>
			<DropdownMenuContent align="end" className="min-w-48">
				<DropdownMenuGroup>
					<DropdownMenuItem onClick={actions.onDetails}>
						Details
					</DropdownMenuItem>
					{edits}
				</DropdownMenuGroup>
				{move.length > 0 && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>{move}</DropdownMenuGroup>
					</>
				)}
				{canEdit && actions.onRemove && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							variant="destructive"
							disabled={busy}
							onClick={actions.onRemove}
						>
							Remove…
						</DropdownMenuItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

type DetailsTab = "overview" | "models" | "usage";

type QueryState = {
	isPending: boolean;
	isError: boolean;
};

function ProviderDetails({
	id,
	tab,
	onTab,
	provider,
	live,
	status,
	spend,
	spendState,
	hint,
	catalog,
	catalogState,
	test,
	canEdit,
	busy,
	onToggle,
	actions,
	onHidden,
	onGoodAt,
	onEfforts,
	onLimitsAndPrices,
	onAddModels,
	onRefreshModels,
}: {
	id: string;
	tab: DetailsTab;
	onTab: (tab: DetailsTab) => void;
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	status: ProviderStatus;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	hint: string | null;
	/** models.dev models of this provider's vendor. */
	catalog: ModelsDevModel[];
	catalogState: QueryState;
	test: ProviderTestRun | null;
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	actions: ProviderActions;
	onHidden: (slugs: string[], hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onEfforts: (efforts: string[]) => void;
	onLimitsAndPrices: (slug: string, values: ModelLimitsAndPrices) => void;
	onAddModels: (slugs: string[]) => void;
	onRefreshModels?: () => Promise<string>;
}) {
	return (
		<>
			<SheetHeader className="gap-3 pe-16">
				<div className="flex items-center gap-3">
					<ProviderLogo provider={provider} className="size-9" />
					<div className="grid min-w-0 gap-0.5">
						<SheetTitle className="truncate">{provider.name}</SheetTitle>
						<SheetDescription className="flex flex-wrap items-center gap-2">
							<Badge variant="outline">{KIND_LABELS[provider.kind]}</Badge>
							<StatusBadge status={status} />
						</SheetDescription>
					</div>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Switch
						label={provider.enabled ? "On" : "Off"}
						checked={provider.enabled}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) => onToggle(checked === true)}
					/>
					<span className="ms-auto flex items-center gap-2">
						{canEdit && actions.onTest && (
							<Button
								size="sm"
								variant="outline"
								disabled={busy || test?.running}
								onClick={actions.onTest}
							>
								{test?.running
									? "Testing…"
									: provider.gateway && !provider.enabled
										? "Test and turn on"
										: "Test connection"}
							</Button>
						)}
						<ProviderMenu
							provider={provider}
							canEdit={canEdit}
							busy={busy}
							testing={test?.running ?? false}
							actions={actions}
						/>
					</span>
				</div>
			</SheetHeader>
			<Tabs
				value={tab}
				onValueChange={(value) => onTab(value as DetailsTab)}
				className="px-4 pb-6 sm:px-6"
			>
				<TabsList aria-label={`${provider.name} details`} variant="line">
					<TabsTrigger value="overview">Overview</TabsTrigger>
					<TabsTrigger value="models">Models</TabsTrigger>
					<TabsTrigger value="usage">Usage</TabsTrigger>
				</TabsList>
				<TabsContent value="overview" className="pt-4">
					<OverviewTab
						id={id}
						provider={provider}
						live={live}
						spend={spend}
						spendState={spendState}
						hint={hint}
						test={test}
						canEdit={canEdit}
						busy={busy}
						catalog={catalog}
						onCodingWork={actions.onCodingWork}
						onEfforts={onEfforts}
						onAddModels={onAddModels}
					/>
				</TabsContent>
				<TabsContent value="models" className="pt-4">
					<ModelsTab
						provider={provider}
						live={live}
						catalog={catalog}
						catalogState={catalogState}
						canEdit={canEdit}
						busy={busy}
						onHidden={onHidden}
						onGoodAt={onGoodAt}
						onLimitsAndPrices={onLimitsAndPrices}
						onAddModels={onAddModels}
						onRefreshModels={onRefreshModels}
					/>
				</TabsContent>
				<TabsContent value="usage" className="pt-4">
					<UsageTab
						provider={provider}
						live={live}
						spend={spend}
						spendState={spendState}
					/>
				</TabsContent>
			</Tabs>
		</>
	);
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid gap-0.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-4">
			<dt className="text-kumo-subtle type-tedix-label">{term}</dt>
			<dd className="m-0 flex min-w-0 flex-wrap items-center gap-2 break-words type-tedix-body">
				{children}
			</dd>
		</div>
	);
}

/** A small "i" button that shows a secondary fact in a popover. */
function MoreInfo({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Popover>
			<PopoverTrigger
				render={<Button size="icon-xs" variant="ghost" aria-label={label} />}
			>
				<Info aria-hidden size={14} />
			</PopoverTrigger>
			<PopoverContent className="max-w-80 p-3" align="start">
				<Text role="caption">{children}</Text>
			</PopoverContent>
		</Popover>
	);
}

function SpendBar({
	costUsd,
	limitUsd,
}: {
	costUsd: number;
	limitUsd: number;
}) {
	return (
		<Meter
			className="w-full max-w-72"
			label={`${formatUsd(costUsd)} of ${formatUsd(limitUsd)} this month`}
			value={Math.min(costUsd, limitUsd)}
			max={limitUsd}
			indicatorClassName={costUsd >= limitUsd ? "bg-kumo-danger" : undefined}
		/>
	);
}

function OverviewTab({
	id,
	provider,
	live,
	spend,
	spendState,
	hint,
	test,
	canEdit,
	busy,
	catalog,
	onCodingWork,
	onEfforts,
	onAddModels,
}: {
	id: string;
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
	hint: string | null;
	test: ProviderTestRun | null;
	canEdit: boolean;
	busy: boolean;
	catalog: ModelsDevModel[];
	onCodingWork?: () => void;
	onEfforts: (efforts: string[]) => void;
	onAddModels: (slugs: string[]) => void;
}) {
	const key = provider.apiKey;
	// What this provider's models support (models.dev); all levels when none is listed.
	const supported = new Set(
		catalog
			.filter((m) => m.modelId in provider.models)
			.flatMap((m) => m.reasoningEfforts),
	);
	const offerable = PROVIDER_EFFORT_LEVELS.filter(
		(level) =>
			provider.efforts.includes(level) ||
			supported.size === 0 ||
			supported.has(level),
	);
	const gateway = provider.gateway;
	const secret = providerSecret(provider);
	const limit = provider.monthlySpendLimitUsd;
	const usedFor = providerUse(provider);
	return (
		<div className="grid gap-5">
			{test && (
				<TestResult
					test={test}
					provider={provider}
					canEdit={canEdit}
					busy={busy}
					onAddModels={onAddModels}
				/>
			)}
			<dl className="grid gap-3">
				<Fact term="Paid by">{provider.billing}</Fact>
				<Fact term="Used for">{usedFor}</Fact>
				{secret && (
					<Fact term="Key">
						<Text as="span" tone="mono">
							{hint ?? "Hidden"}
						</Text>
						<MoreInfo label="Where the key is stored">
							Stored as the organization secret {secret}. Tedix shows only its
							last characters.
						</MoreInfo>
					</Fact>
				)}
				{key?.region && <Fact term="Region">{key.region}</Fact>}
				{key?.accountId && <Fact term="Account">{key.accountId}</Fact>}
				{key?.deployment && <Fact term="Deployment">{key.deployment}</Fact>}
				{key?.endpoint && <Fact term="Address">{key.endpoint}</Fact>}
				{gateway?.type === "cloudflare-ai-gateway" && (
					<Fact term="Gateway">
						{gateway.gatewayId} in account {gateway.accountId}
					</Fact>
				)}
				{gateway?.type === "openai-compatible" && (
					<Fact term="Address">{gateway.baseUrl}</Fact>
				)}
				{hasOwnCredential(provider) &&
					(spendState.isPending || spendState.isError ? (
						<Fact term="This month">
							{spendState.isPending
								? "Loading this month's usage…"
								: "Usage could not be loaded"}
						</Fact>
					) : (
						<>
							<Fact term="Last call">
								{spend?.lastSuccessAt
									? absoluteTime(spend.lastSuccessAt)
									: "None recorded this month"}
							</Fact>
							<Fact term="Last error">
								{spend?.lastErrorAt ? (
									<>
										{absoluteTime(spend.lastErrorAt)}
										<MoreInfo label="About the last error">
											The call asked for{" "}
											{spend.lastErrorModel ?? "an unknown model"}. Tedix
											records when calls fail, not the provider's message; see
											your provider's logs for the full error.
										</MoreInfo>
									</>
								) : (
									"None recorded this month"
								)}
							</Fact>
							<Fact term="This month">
								{limit !== undefined ? (
									<SpendBar costUsd={spend?.costUsd ?? 0} limitUsd={limit} />
								) : (
									<>{formatUsd(spend?.costUsd ?? 0)} · no spend limit</>
								)}
							</Fact>
						</>
					))}
				{provider.efforts.length > 0 && (
					<Fact term="Efforts">
						<span className="flex flex-wrap items-center gap-3">
							{offerable.map((level) => {
								const on = provider.efforts.includes(level);
								return (
									<label key={level} className="flex items-center gap-1.5">
										<Checkbox
											aria-label={`${level} effort`}
											checked={on}
											disabled={
												!canEdit ||
												busy ||
												(on && provider.efforts.length === 1)
											}
											onCheckedChange={(checked) =>
												onEfforts(
													checked === true
														? [...provider.efforts, level]
														: provider.efforts.filter((e) => e !== level),
												)
											}
										/>
										<Text as="span">{level}</Text>
									</label>
								);
							})}
							<MoreInfo label="About efforts">
								Clef only picks an effort turned on here for {provider.name}.
								Models without reasoning ignore it.
							</MoreInfo>
						</span>
					</Fact>
				)}
				{onCodingWork && (
					<Fact term="Coding Work">
						{provider.useForCodingWork
							? "Runners get its credential without asking"
							: "Each run asks you to approve its credential"}
						<MoreInfo label="About coding Work">
							{provider.useForCodingWork
								? `A runner working on a Work Item routed to ${provider.name} gets its temporary credential without asking you each time. Change this from the menu.`
								: `Each coding run routed to ${provider.name} asks you to approve its temporary credential. Choose Use for coding Work in the menu to decide once.`}
						</MoreInfo>
					</Fact>
				)}
				{(provider.kind === "subscription" || provider.kind === "local") && (
					<Fact term="Machines">
						<MachineList provider={provider} live={live} />
					</Fact>
				)}
				<Fact term="Provider id">
					<Text as="span" tone="mono-secondary">
						{id}
					</Text>
				</Fact>
			</dl>
		</div>
	);
}

/** How a person signs a machine back in to each agent's plan; Tedix never holds these logins. */
const signInSteps: Record<string, { command?: string; action?: string }> = {
	codex: { command: "codex login" },
	"claude-code": { command: "claude", action: "then type /login" },
	cursor: { command: "agent login" },
	antigravity: { action: "open Antigravity and connect your account" },
	devin: { action: "open Devin and connect your account" },
};

function SignInStep({
	executor,
	machine,
}: {
	executor: string | undefined;
	machine: string;
}) {
	const step = executor ? signInSteps[executor] : undefined;
	if (!step) return null;
	return (
		<Text as="span" role="caption" tone="secondary">
			To sign in, on {machine}{" "}
			{step.command ? (
				<>
					run{" "}
					<Text as="span" tone="mono">
						{step.command}
					</Text>
					{step.action ? `, ${step.action}` : ""}
				</>
			) : (
				step.action
			)}
		</Text>
	);
}

function MachineList({
	provider,
	live,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
}) {
	const machines = live?.machines ?? [];
	if (machines.length === 0)
		return (
			<span>
				No machine reports this right now.{" "}
				{provider.kind === "local"
					? "Tedix only reads what runners report."
					: "Tedix never holds these logins."}
			</span>
		);
	return (
		<ul className="grid gap-1">
			{machines.map((machine) => (
				<li key={machine.source} className="flex flex-wrap items-center gap-2">
					<Badge
						appearance="dot"
						variant={machine.connected ? "success" : "warning"}
					>
						{machine.source}
					</Badge>
					<Text as="span" role="caption" tone="secondary">
						{machine.connected ? "Ready" : "Not signed in"}
						{machine.plan ? ` · ${machine.plan}` : ""}
						{provider.kind === "local"
							? ` · ${machine.models.length} ${machine.models.length === 1 ? "model" : "models"}`
							: ""}
						{machine.version ? ` · ${provider.name} ${machine.version}` : ""}
						{machine.account ? ` · ${machine.account}` : ""}
					</Text>
					{machine.versionIssue && (
						<Badge variant="warning">
							{machine.versionIssue === "unsupported"
								? `Older than Tedix supports${machine.recommendedVersion ? ` · use ${machine.recommendedVersion}` : ""}`
								: `Update available${machine.recommendedVersion ? ` · ${machine.recommendedVersion}` : ""}`}
						</Badge>
					)}
					{!machine.connected && provider.kind === "subscription" && (
						<SignInStep
							executor={provider.executor ?? live?.directExecutor}
							machine={machine.machineName}
						/>
					)}
				</li>
			))}
		</ul>
	);
}

function TestResult({
	test,
	provider,
	canEdit,
	busy,
	onAddModels,
}: {
	test: ProviderTestRun;
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	onAddModels: (slugs: string[]) => void;
}) {
	const [picked, setPicked] = useState<Set<string>>(new Set());
	if (test.running)
		return (
			<Alert role="status">
				<AlertTitle>Testing the connection…</AlertTitle>
				<AlertDescription>
					Tedix makes one short call through {provider.name}.
				</AlertDescription>
			</Alert>
		);
	if (test.error)
		return (
			<Alert variant="destructive" role="status">
				<AlertTitle>The test did not run</AlertTitle>
				<AlertDescription>{test.error}</AlertDescription>
			</Alert>
		);
	if (!test.result) return null;
	const { status, models, calledModel } = test.result;
	const newModels = models.filter((model) => !(model in provider.models));
	return (
		<Alert variant={status === "ok" ? "default" : "destructive"} role="status">
			<AlertTitle>
				{status === "ok" ? "Connection works" : "Test failed"}
			</AlertTitle>
			<AlertDescription className="grid gap-2">
				<span>{describeProviderTest(status, models.length)}</span>
				{calledModel && <span>Test call used {calledModel}.</span>}
				{canEdit && newModels.length > 0 && (
					<>
						<div className="grid max-h-48 gap-1.5 overflow-y-auto">
							{newModels.map((model) => (
								<Checkbox
									key={model}
									label={model}
									checked={picked.has(model)}
									disabled={busy}
									onCheckedChange={(checked) =>
										setPicked((current) => {
											const next = new Set(current);
											if (checked) next.add(model);
											else next.delete(model);
											return next;
										})
									}
								/>
							))}
						</div>
						<div>
							<Button
								size="sm"
								disabled={busy || picked.size === 0}
								onClick={() => {
									onAddModels([...picked]);
									setPicked(new Set());
								}}
							>
								Turn on {picked.size || ""}{" "}
								{picked.size === 1 ? "model" : "models"}
							</Button>
						</div>
					</>
				)}
			</AlertDescription>
		</Alert>
	);
}

/** "$3.00 / $15.00" per 1M tokens, input then output. */
function shortPrice(
	model:
		| Pick<ModelsDevModel, "inputUsdPerMillion" | "outputUsdPerMillion">
		| undefined,
) {
	if (
		!model ||
		model.inputUsdPerMillion === null ||
		model.outputUsdPerMillion === null
	)
		return null;
	return `${formatUsd(model.inputUsdPerMillion)} / ${formatUsd(model.outputUsdPerMillion)}`;
}

function ModelsTab({
	provider,
	live,
	catalog,
	catalogState,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
	onAddModels,
	onRefreshModels,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	catalog: ModelsDevModel[];
	catalogState: QueryState;
	canEdit: boolean;
	busy: boolean;
	onHidden: (slugs: string[], hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onLimitsAndPrices: (slug: string, values: ModelLimitsAndPrices) => void;
	onAddModels: (slugs: string[]) => void;
	/** Gateways only: list the gateway's models again; resolves to a plain result line. */
	onRefreshModels?: () => Promise<string>;
}) {
	const [refresh, setRefresh] = useState<{
		running: boolean;
		text?: string;
		error?: boolean;
	}>({ running: false });
	const [filter, setFilter] = useState("");
	const [shown, setShown] = useState(MODELS_SHOWN);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [newModel, setNewModel] = useState("");
	const catalogById = new Map(catalog.map((m) => [m.modelId, m]));
	const catalogProvider = catalog[0]?.provider ?? "";
	const key = provider.apiKey;
	const deployment =
		key?.vendor === "azure-openai" ? key.deployment : undefined;
	const catalogModelFor = (slug: string) =>
		catalogById.get(modelsDevModelIdForApiKey(key, slug));
	const reported = new Set(live?.liveModels.map((m) => m.id) ?? []);
	// Models the policy lists, then models runners report, then the rest of the
	// models.dev list. A model a gateway reports that none of them know still gets a row.
	// Your own gateway offers chat only the models it lists.
	const slugs = [
		...new Set([
			...Object.keys(provider.models),
			...(deployment ? [deployment] : []),
			...reported,
			...(provider.kind === "gateway" ? [] : catalog.map((m) => m.modelId)),
		]),
	];
	const needle = filter.trim().toLowerCase();
	const matching = needle
		? slugs.filter(
				(slug) =>
					slug.toLowerCase().includes(needle) ||
					catalogModelFor(slug)?.name.toLowerCase().includes(needle),
			)
		: slugs;
	const visible = matching.slice(0, shown);
	const allVisibleSelected =
		visible.length > 0 && visible.every((slug) => selected.has(slug));
	const someVisibleSelected = visible.some((slug) => selected.has(slug));
	const toggle = (slug: string, on: boolean) =>
		setSelected((current) => {
			const next = new Set(current);
			if (on) next.add(slug);
			else next.delete(slug);
			return next;
		});
	const shownCount = slugs.filter(
		(slug) => !provider.models[slug]?.hidden,
	).length;
	const forCoding =
		offersCodingWork(provider) || providerUse(provider) !== "Chat";
	return (
		<div className="grid gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<SearchInput
					containerClassName="min-w-0 flex-1 sm:max-w-72"
					aria-label={`Search ${provider.name} models`}
					placeholder={`Search ${slugs.length} ${slugs.length === 1 ? "model" : "models"}`}
					value={filter}
					onChange={(event) => {
						setFilter(event.target.value);
						setShown(MODELS_SHOWN);
					}}
				/>
				{canEdit && onRefreshModels && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy || refresh.running}
						onClick={() => {
							setRefresh({ running: true });
							onRefreshModels()
								.then((text) => setRefresh({ running: false, text }))
								.catch((error) =>
									setRefresh({
										running: false,
										text: errorText(error),
										error: true,
									}),
								);
						}}
					>
						{refresh.running ? "Refreshing…" : "Refresh models"}
					</Button>
				)}
				<Text role="caption" tone="secondary" className="ms-auto">
					{shownCount} of {slugs.length} on
				</Text>
			</div>
			{refresh.text && (
				<Text
					role="caption"
					tone={refresh.error ? "error" : "secondary"}
					aria-live="polite"
				>
					{refresh.text}
				</Text>
			)}
			{catalogState.isPending && (
				<Text role="caption" tone="secondary">
					Loading model details from models.dev…
				</Text>
			)}
			{catalogState.isError && (
				<Text role="caption" tone="secondary">
					Model details from models.dev are unavailable. The models below still
					work.
				</Text>
			)}
			{canEdit && selected.size > 0 && (
				<div
					role="toolbar"
					aria-label="Selected models"
					className="flex flex-wrap items-center gap-2 rounded-lg bg-kumo-recessed px-3 py-2"
				>
					<Text as="span" role="caption">
						{selected.size} selected
					</Text>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => {
							onHidden([...selected], false);
							setSelected(new Set());
						}}
					>
						Turn on
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => {
							onHidden([...selected], true);
							setSelected(new Set());
						}}
					>
						Turn off
					</Button>
					<Button
						size="sm"
						variant="ghost"
						className="ms-auto"
						onClick={() => setSelected(new Set())}
					>
						Clear
					</Button>
				</div>
			)}
			{slugs.length === 0 ? (
				<ListEmpty
					title="No models yet"
					description={
						canEdit
							? "Add one by its id below, or start a runner on a Mac that reports them."
							: "Start a runner on a Mac that reports them, or ask an owner to add one."
					}
				/>
			) : matching.length === 0 ? (
				<Text role="caption" tone="secondary">
					No models match “{filter.trim()}”.
				</Text>
			) : (
				// Keep horizontal table gestures and mouse presses out of the
				// drawer's pointer capture while allowing vertical touch swipes.
				<Table
					scrollLabel={`${provider.name} models`}
					data-base-ui-swipe-ignore="x"
				>
					<TableHeader>
						<TableRow>
							{canEdit && (
								<TableHead className="w-8">
									<Checkbox
										aria-label="Select all models shown"
										checked={allVisibleSelected}
										indeterminate={someVisibleSelected && !allVisibleSelected}
										onCheckedChange={(checked) =>
											setSelected((current) => {
												const next = new Set(current);
												for (const slug of visible)
													if (checked) next.add(slug);
													else next.delete(slug);
												return next;
											})
										}
									/>
								</TableHead>
							)}
							<TableHead>Model</TableHead>
							<TableHead className="max-sm:hidden">Context</TableHead>
							<TableHead>
								<span className="inline-flex items-center gap-1">
									Price per 1M
									<MoreInfo label="Where prices come from">
										Input / output price in US dollars per million tokens, from
										models.dev or the imported configuration. Your provider
										decides what you pay.
									</MoreInfo>
								</span>
							</TableHead>
							<TableHead className="w-14 text-end">On</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((slug) => (
							<ModelRow
								key={slug}
								providerName={provider.name}
								slug={slug}
								info={catalogModelFor(slug)}
								retired={
									slug in provider.models &&
									// An Azure deployment named by the organization is not a
									// models.dev id unless its base model is set.
									(key?.vendor !== "azure-openai" ||
										slug !== deployment ||
										Boolean(key.baseModel)) &&
									isModelsDevRetired(
										catalog,
										catalogProvider,
										modelsDevModelIdForApiKey(key, slug),
									)
								}
								model={provider.models[slug] ?? {}}
								reported={reported.has(slug)}
								forCoding={forCoding}
								selected={selected.has(slug)}
								onSelect={canEdit ? (on) => toggle(slug, on) : undefined}
								canEdit={canEdit}
								busy={busy}
								onHidden={(hidden) => onHidden([slug], hidden)}
								onGoodAt={(line) => onGoodAt(slug, line)}
								onLimitsAndPrices={
									provider.kind === "gateway" &&
									Object.hasOwn(provider.models, slug)
										? (values) => onLimitsAndPrices(slug, values)
										: undefined
								}
							/>
						))}
					</TableBody>
				</Table>
			)}
			{matching.length > shown && (
				<div>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => setShown((count) => count + MODELS_SHOWN)}
					>
						Show more ({matching.length - shown} left)
					</Button>
				</div>
			)}
			{canEdit && (
				<form
					className="flex items-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (!newModel.trim()) return;
						onAddModels([newModel.trim()]);
						setNewModel("");
					}}
				>
					<Input
						size="sm"
						className="min-w-0 flex-1 sm:max-w-72"
						aria-label={`Add a ${provider.name} model by id`}
						placeholder="Add a model by id"
						value={newModel}
						onChange={(event) => setNewModel(event.target.value)}
					/>
					<Button
						type="submit"
						size="sm"
						variant="outline"
						disabled={busy || !newModel.trim()}
					>
						Add model
					</Button>
				</form>
			)}
		</div>
	);
}

function ModelRow({
	providerName,
	slug,
	info,
	retired,
	model,
	reported,
	forCoding,
	selected,
	onSelect,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
}: {
	providerName: string;
	slug: string;
	/** What models.dev lists for this model, when it lists it. */
	info: ModelsDevModel | undefined;
	/** models.dev lists this vendor's models but no longer this one. */
	retired?: boolean;
	model: RunnerProviderModel;
	reported: boolean;
	/** Coding Work can run on this provider's models. */
	forCoding: boolean;
	selected: boolean;
	onSelect?: (on: boolean) => void;
	canEdit: boolean;
	busy: boolean;
	onHidden: (hidden: boolean) => void;
	onGoodAt: (line: string) => void;
	onLimitsAndPrices?: (values: ModelLimitsAndPrices) => void;
}) {
	const name = model.name ?? info?.name ?? slug;
	const price = shortPrice(
		model.cost
			? {
					inputUsdPerMillion: model.cost.input ?? null,
					outputUsdPerMillion: model.cost.output ?? null,
				}
			: info,
	);
	return (
		<TableRow data-state={selected ? "selected" : undefined}>
			{onSelect && (
				<TableCell className="w-8">
					<Checkbox
						aria-label={`Select ${name}`}
						checked={selected}
						onCheckedChange={(checked) => onSelect(checked === true)}
					/>
				</TableCell>
			)}
			<TableCell className="min-w-48 whitespace-normal">
				<span className="flex flex-wrap items-center gap-1.5">
					<Text as="span" weight="medium">
						{name}
					</Text>
					{info?.reasoning && <Badge variant="outline">Reasoning</Badge>}
					{info?.toolCall && (
						<Badge variant="outline" title="Can call tools">
							Tools
						</Badge>
					)}
					{info?.imageInput && (
						<Badge variant="outline" title="Accepts images as input">
							Images
						</Badge>
					)}
					{info?.fileInput && (
						<Badge variant="outline" title="Accepts files as input">
							Files
						</Badge>
					)}
					{forCoding && !model.hidden && info?.toolCall === false && (
						<WithTooltip label="models.dev says this model cannot call tools, so coding Work cannot use it. Turn it off so runs do not pick it.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">No tool calls</Badge>
							</span>
						</WithTooltip>
					)}
					{info && info.reasoningEfforts.length > 0 && (
						<Badge variant="outline">
							Effort ({info.reasoningEfforts.join(", ")})
						</Badge>
					)}
					{retired && (
						<WithTooltip label="models.dev no longer lists this model, so its vendor may have retired it. Calls to it may fail.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">Retired?</Badge>
							</span>
						</WithTooltip>
					)}
					{model.goodAt && (
						<WithTooltip label={`Good at: ${model.goodAt}`}>
							<span className="inline-flex cursor-default">
								<Badge variant="success">Recommended</Badge>
							</span>
						</WithTooltip>
					)}
					{reported && (
						<WithTooltip label="A runner reports this model on its machine.">
							<span className="inline-flex cursor-default">
								<Badge variant="secondary">Reported</Badge>
							</span>
						</WithTooltip>
					)}
					<GoodAtPopover
						slug={slug}
						saved={model.goodAt ?? ""}
						canEdit={canEdit}
						busy={busy}
						onSave={onGoodAt}
					/>
					{!info && onLimitsAndPrices && (
						<LimitsAndPricesPopover
							slug={slug}
							saved={model}
							canEdit={canEdit}
							busy={busy}
							onSave={onLimitsAndPrices}
						/>
					)}
				</span>
				{name !== slug && (
					<Text
						as="span"
						role="caption"
						tone="mono-secondary"
						className="block break-all"
					>
						{slug}
					</Text>
				)}
			</TableCell>
			<TableCell className="max-sm:hidden">
				<Text as="span" role="caption" tone="secondary">
					{formatContextTokens(
						model.limit?.context ?? info?.contextTokens ?? null,
					)?.replace(" context", "") ?? "—"}
				</Text>
			</TableCell>
			<TableCell>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="tabular-nums"
				>
					{price ?? "—"}
				</Text>
			</TableCell>
			<TableCell className="text-end">
				<Switch
					aria-label={`Show ${slug} for ${providerName}`}
					checked={!model.hidden}
					disabled={!canEdit || busy}
					onCheckedChange={(checked) => onHidden(checked !== true)}
				/>
			</TableCell>
		</TableRow>
	);
}

function parseOptionalNumber(text: string): number | undefined {
	const trimmed = text.trim();
	return trimmed ? Number(trimmed) : undefined;
}

/**
 * Set context size, output limit and prices for a model models.dev does not
 * list. Prices are US dollars per million tokens; empty clears a value.
 */
function LimitsAndPricesPopover({
	slug,
	saved,
	canEdit,
	busy,
	onSave,
}: {
	slug: string;
	saved: RunnerProviderModel;
	canEdit: boolean;
	busy: boolean;
	onSave: (values: ModelLimitsAndPrices) => void;
}) {
	const initial = () => ({
		context: saved.limit?.context?.toString() ?? "",
		output: saved.limit?.output?.toString() ?? "",
		input: saved.cost?.input?.toString() ?? "",
		price: saved.cost?.output?.toString() ?? "",
	});
	const [open, setOpen] = useState(false);
	const [form, setForm] = useState(initial);
	if (!canEdit) return null;
	const context = parseOptionalNumber(form.context);
	const output = parseOptionalNumber(form.output);
	const inputPrice = parseOptionalNumber(form.input);
	const outputPrice = parseOptionalNumber(form.price);
	const values: ModelLimitsAndPrices = {
		limit: { context, output },
		cost: { input: inputPrice, output: outputPrice },
	};
	const invalid =
		!runnerProviderModelSchema.safeParse(values).success ||
		(context ?? 0) > 100_000_000 ||
		(output ?? 0) > 128_000 ||
		(inputPrice ?? 0) > 100_000 ||
		(outputPrice ?? 0) > 100_000 ||
		(inputPrice === undefined) !== (outputPrice === undefined);
	const field = (
		key: keyof typeof form,
		label: string,
		placeholder: string,
	) => (
		<label className="grid gap-1">
			<Text role="caption">{label}</Text>
			<Input
				size="sm"
				inputMode="decimal"
				aria-label={`${label} of ${slug}`}
				placeholder={placeholder}
				value={form[key]}
				onChange={(event) =>
					setForm((current) => ({ ...current, [key]: event.target.value }))
				}
			/>
		</label>
	);
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) setForm(initial());
			}}
		>
			<WithTooltip label="Context size and prices">
				<PopoverTrigger
					render={
						<Button
							size="icon-xs"
							variant="ghost"
							aria-label={`Set context size and prices of ${slug}`}
						/>
					}
				>
					<Info aria-hidden size={12} />
				</PopoverTrigger>
			</WithTooltip>
			<PopoverContent className="w-80 p-3" align="start">
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (invalid) return;
						onSave(values);
						setOpen(false);
					}}
				>
					<Text role="label" weight="medium">
						Limits and prices
					</Text>
					<Text role="caption" tone="secondary">
						models.dev does not list this model. Set what your gateway charges
						so usage shows an estimated cost.
					</Text>
					{field("context", "Context tokens", "e.g. 128000")}
					{field("output", "Output limit tokens", "e.g. 8192")}
					{field("input", "Input price per 1M (USD)", "e.g. 0.50")}
					{field("price", "Output price per 1M (USD)", "e.g. 1.50")}
					{invalid && (
						<Text role="caption" tone="error">
							Enter 1 to 100 million context tokens, 1 to 128,000 output tokens,
							and both prices from $0 to $100,000. Leave any unused limits or
							both prices blank.
						</Text>
					)}
					<div className="flex justify-end gap-2">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button type="submit" size="sm" disabled={busy || invalid}>
							Save
						</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}

/** Edit the one line Clef reads about what a model is good at. */
function GoodAtPopover({
	slug,
	saved,
	canEdit,
	busy,
	onSave,
}: {
	slug: string;
	saved: string;
	canEdit: boolean;
	busy: boolean;
	onSave: (line: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [line, setLine] = useState(saved);
	if (!canEdit) return null;
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) setLine(saved);
			}}
		>
			<WithTooltip label="What it is good at">
				<PopoverTrigger
					render={
						<Button
							size="icon-xs"
							variant="ghost"
							aria-label={`Edit what ${slug} is good at`}
						/>
					}
				>
					<PencilSimple aria-hidden size={12} />
				</PopoverTrigger>
			</WithTooltip>
			<PopoverContent className="w-80 p-3" align="start">
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						onSave(line);
						setOpen(false);
					}}
				>
					<Text role="label" weight="medium">
						Good at
					</Text>
					<Input
						size="sm"
						aria-label={`What ${slug} is good at`}
						placeholder="General coding when empty"
						maxLength={160}
						value={line}
						onChange={(event) => setLine(event.target.value)}
					/>
					<Text role="caption" tone="secondary">
						A model with this line shows as Recommended, and Clef reads it when
						it picks a model.
					</Text>
					<div className="flex justify-end gap-2">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							size="sm"
							disabled={busy || line.trim() === saved}
						>
							Save
						</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}

function DailySpendChart({ daily }: { daily: ProviderSpend["daily"] }) {
	const max = Math.max(...daily.map((d) => d.costUsd), 0.000001);
	return (
		<div className="grid gap-1">
			<Text role="caption" tone="secondary">
				Spend per day (UTC)
			</Text>
			<div
				className="flex h-24 items-end gap-0.5"
				role="img"
				aria-label={`Daily spend this month: ${daily
					.map((d) => `${d.day} ${formatUsd(d.costUsd)}`)
					.join(", ")}`}
			>
				{daily.map((d) => (
					<div
						key={d.day}
						title={`${d.day}: ${formatUsd(d.costUsd)}, ${d.calls} calls`}
						className="min-w-1 flex-1 rounded-t bg-kumo-brand"
						style={{ height: `${Math.max((d.costUsd / max) * 100, 2)}%` }}
					/>
				))}
			</div>
			<div className="flex justify-between text-xs text-kumo-subtle">
				<span>{daily[0]?.day}</span>
				<span>{daily[daily.length - 1]?.day}</span>
			</div>
		</div>
	);
}

function UsageTab({
	provider,
	live,
	spend,
	spendState,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	spend: ProviderSpend | undefined;
	spendState: QueryState;
}) {
	if (hasOwnCredential(provider)) {
		if (spendState.isPending)
			return (
				<Text role="caption" tone="secondary" aria-busy="true">
					Loading this month's usage…
				</Text>
			);
		if (spendState.isError)
			return (
				<Alert variant="destructive">
					<AlertTitle>Usage could not be loaded</AlertTitle>
					<AlertDescription>Try again in a moment.</AlertDescription>
				</Alert>
			);
		const limit = provider.monthlySpendLimitUsd;
		return (
			<div className="grid gap-4">
				<div className="grid grid-cols-2 gap-3">
					<Surface className="grid gap-1 p-3">
						<Text role="caption" tone="secondary">
							Spend this month
						</Text>
						<Text role="metric">{formatUsd(spend?.costUsd ?? 0)}</Text>
					</Surface>
					<Surface className="grid gap-1 p-3">
						<Text role="caption" tone="secondary">
							Calls this month
						</Text>
						<Text role="metric">{spend?.calls ?? 0}</Text>
					</Surface>
				</div>
				{limit !== undefined ? (
					<SpendBar costUsd={spend?.costUsd ?? 0} limitUsd={limit} />
				) : (
					<Text role="caption" tone="secondary">
						No spend limit. Set one from the menu.
					</Text>
				)}
				{spend && spend.daily.length > 0 && (
					<DailySpendChart daily={spend.daily} />
				)}
				{spend && spend.models.length > 0 && (
					<table className="w-full text-left text-sm">
						<thead>
							<tr className="text-kumo-subtle">
								<th className="py-1 font-medium">Model</th>
								<th className="py-1 text-right font-medium">Tokens</th>
								<th className="py-1 text-right font-medium">Calls</th>
								<th className="py-1 text-right font-medium">Cost</th>
							</tr>
						</thead>
						<tbody>
							{spend.models.map((m) => (
								<tr key={m.model} className="border-t border-kumo-hairline">
									<td className="py-1 break-all">{m.model}</td>
									<td className="py-1 text-right tabular-nums">
										{formatCount(m.tokens)}
									</td>
									<td className="py-1 text-right tabular-nums">{m.calls}</td>
									<td className="py-1 text-right tabular-nums">
										{formatUsd(m.costUsd)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
				<Text role="caption" tone="secondary">
					{spend
						? provider.gateway
							? "Estimated from calls Tedix sent through this gateway."
							: "Estimated from priced calls; updates about every 15 minutes."
						: "No calls recorded yet this month. Usage shows here once chat or coding routes through this provider."}
				</Text>
			</div>
		);
	}
	if (provider.kind === "subscription" && live?.allowanceLeftPercent != null)
		return (
			<div className="grid gap-2">
				<Meter
					className="max-w-72"
					label="Allowance left"
					value={live.allowanceLeftPercent}
					max={100}
				/>
				{live.resetsAt && (
					<Text role="caption" tone="secondary">
						Resets {absoluteTime(live.resetsAt)}.
					</Text>
				)}
			</div>
		);
	return (
		<Text role="caption" tone="secondary">
			{provider.kind === "tedix_included"
				? "Billed to your Tedix credits. See Usage in the sidebar for totals."
				: provider.kind === "subscription"
					? "Your plan's allowance shows here once a runner reports it."
					: "Runs on your own machines; Tedix does not bill or count these calls."}
		</Text>
	);
}

function SpendLimitDialog({
	open,
	onOpenChange,
	provider,
	busy,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	provider: RunnerProvider | undefined;
	busy: boolean;
	onSave: (limitUsd: number | null) => void;
}) {
	const saved = provider?.monthlySpendLimitUsd;
	const [limit, setLimit] = useState("");
	const parsed = limit.trim() === "" ? null : Number(limit);
	const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0);
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) setLimit(saved === undefined ? "" : String(saved));
				onOpenChange(next);
			}}
		>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						Spend limit for {provider?.name ?? "provider"}
					</DialogTitle>
					<DialogDescription>
						Tedix stops sending calls here once this month's spend reaches the
						limit. Leave it empty for no limit.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid) onSave(parsed);
					}}
				>
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							US dollars a month
						</Text>
						<Input
							size="sm"
							inputMode="decimal"
							autoFocus
							placeholder="No spend limit"
							value={limit}
							onChange={(event) => setLimit(event.target.value)}
						/>
						{!valid && (
							<Text role="caption" tone="error">
								Enter an amount above zero, or leave it empty.
							</Text>
						)}
					</label>
					<DialogFooter>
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
							disabled={busy || !valid || (parsed ?? undefined) === saved}
						>
							{parsed === null && saved !== undefined
								? "Remove limit"
								: "Save limit"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function AddProviderDialog({
	open,
	kind,
	onOpenChange,
	busy,
	onAdd,
	catalogModels,
}: {
	catalogModels: ModelsDevModel[];
	open: boolean;
	kind: "subscription" | "local";
	onOpenChange: (open: boolean) => void;
	busy: boolean;
	onAdd: (input: { templateKey: string; name: string }) => void;
}) {
	const templates = PROVIDER_TEMPLATES.filter((t) => t.provider.kind === kind);
	const [templateKey, setTemplateKey] = useState("");
	const [name, setName] = useState("");
	const template = templates.find((t) => t.key === templateKey) ?? templates[0];
	const listed = template
		? catalogModels.filter(
				(m) => m.provider === modelsDevProviderFor(template.provider),
			)
		: [];
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) {
					setTemplateKey("");
					setName("");
				}
				onOpenChange(next);
			}}
		>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{kind === "local" ? "Add a local model" : "Add a subscription"}
					</DialogTitle>
					<DialogDescription>
						{kind === "local"
							? "OpenCode runs the model on your own machines. Pick where it gets its model and give it a name."
							: "Runners sign in to the plan on your machines; Tedix never holds the login. Pick the plan and give it a name."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (template) onAdd({ templateKey: template.key, name });
					}}
				>
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							{kind === "local" ? "Model source" : "Plan"}
						</Text>
						<Select
							value={template?.key ?? ""}
							onValueChange={(value) => setTemplateKey(String(value))}
						>
							<SelectTrigger
								aria-label={kind === "local" ? "Model source" : "Plan"}
								size="sm"
							>
								<SelectValue>
									{(value) =>
										templates.find((t) => t.key === value)?.label ??
										String(value)
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{templates.map((t) => (
									<SelectItem key={t.key} value={t.key}>
										{t.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</label>
					{listed.length > 0 && (
						<Text role="caption" tone="secondary">
							{listed.length} models from models.dev will be listed, for example{" "}
							{listed
								.slice(0, 3)
								.map((m) => m.name)
								.join(", ")}
							.
						</Text>
					)}
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							Name
						</Text>
						<Input
							size="sm"
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder={
								kind === "local" ? "e.g. Studio Mac" : "e.g. Team Codex"
							}
						/>
					</label>
					<DialogFooter>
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
							disabled={busy || !template || !name.trim()}
							loading={busy}
						>
							Add provider
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
