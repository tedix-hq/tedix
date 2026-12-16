import { ListLayout } from "@/components/kumo/page-shell";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
	type RunnerPolicyRevision,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	RunnerProviderApiKeySchema,
	type RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import {
	addCustomModel,
	canListProviderKeyModels,
	effectiveProviders,
	gatewayProviderId,
	orderedProviders,
	providerKeyId,
	providerKeyInstanceSecretName,
	setProviderKey,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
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
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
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
	moveSource,
	setProviderFallback,
	setTedixCredits,
} from "@/lib/runner-policy";
import {
	describeProviderTest,
	diffRunnerPolicies,
} from "@/lib/runner-policy-diff";
import {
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
	setProviderSpendLimit,
	setProviderUseForCodingWork,
} from "@/lib/runner-policy-provider-edits";
import {
	type ProviderSummary,
	resolveProviderSummaries,
} from "@/lib/runner-policy-providers-read";
import { isRevisionConflict } from "@/lib/use-os-preferences";
import {
	ProviderFallbackRow,
	ProviderRow,
	TedixCreditsRow,
} from "./coding-models-provider-row";
import { ProviderDetails, type DetailsTab } from "./coding-models-details";
import { type ProviderActions } from "./coding-models-actions";
import { AddProviderDialog, AddProviderMenu } from "./coding-models-setup";
import { providerStatus } from "./coding-models-status";
import {
	catalogForProvider,
	errorText,
	hasOwnCredential,
	type KeyHint,
	offersCodingWork,
	providerSecret,
	type ProviderSpend,
	type ProviderTestRun,
} from "./coding-models-shared";
import { SpendLimitDialog } from "./coding-models-usage-tab";
import { BackgroundModelField } from "./coding-models-background";
import { CodingWorkDialog } from "./coding-models-coding-work-dialog";
import { RemoveProviderDialog } from "./coding-models-remove-dialog";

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
	const commit = async (edit: () => OrganizationRunnerPolicy) => {
		let next: OrganizationRunnerPolicy;
		try {
			next = edit();
		} catch (error) {
			setMessage(errorText(error));
			return false;
		}
		return save.mutateAsync({ previous: policy, policy: next }).then(
			() => true,
			() => false,
		);
	};
	const secrets = secretsQuery.data?.data ?? [];
	const spendFor = (id: string): ProviderSpend | undefined =>
		spendQuery.isSuccess
			? spendQuery.data.providers.find((p) => p.providerId === id)
			: undefined;
	const checkFor = (id: string) =>
		spendQuery.data?.checks?.find((check) => check.providerId === id);
	const refreshSecrets = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.secrets.list.key(),
		});
	const keyFor = (provider: RunnerProvider): KeyHint => {
		if (!context) return { state: "loading" };
		if (!canImport) return { state: "not_permitted" };
		if (secretsQuery.isError)
			return {
				state: "unavailable",
				onRetry: refreshSecrets,
				isFetching: secretsQuery.isFetching,
			};
		if (secretsQuery.isPending) return { state: "loading" };
		const name = providerSecret(provider);
		const secret = secrets.find((s) => s.name === name);
		return secret ? { state: "hint", hint: secret.hint } : { state: "missing" };
	};
	/** Delete secrets by id; a failed delete never hides the result that led here. */
	const dropSecrets = async (ids: string[]) => {
		if (!organizationId) return;
		for (const secretId of ids)
			try {
				await osApi.secrets.delete({ organizationId, secretId });
			} catch {
				// The save outcome matters more; a leftover shows in the secrets list.
			}
		await refreshSecrets();
	};
	/** Delete the named secrets that no provider of `after` still reads. */
	const dropReplacedSecrets = async (
		names: string[],
		after: OrganizationRunnerPolicy,
	) => {
		const inUse = new Set(
			Object.values(effectiveProviders(after)).flatMap((provider) => [
				providerSecret(provider),
				...Object.values(provider.gateway?.headerSecretRefs ?? {}),
			]),
		);
		await dropSecrets(
			secrets
				.filter((s) => names.includes(s.name) && !inUse.has(s.name))
				.map((s) => s.id),
		);
	};
	/**
	 * Test the key before saving. A new provider turns on only if the test
	 * passes. A replacement leaves the current key until it passes and keeps
	 * the provider's enabled state.
	 */
	const saveKey = async (input: {
		name: string;
		settings: ProviderKeySettings;
		secret: string;
		model?: string;
	}): Promise<ProviderKeyTest> => {
		if (!organizationId || !keyDialog)
			throw new Error("The organization is still loading.");
		const expectedRevision = current?.revision ?? 0;
		const replacement = keyDialog.replacing;
		// Each attempt gets its own instance. A new key's id and secret share it,
		// which is the pairing the server checks for an administrator, and a retry
		// never overwrites a secret still referenced by saved policy.
		const instance = crypto.randomUUID();
		const id =
			replacement?.id ?? `${providerKeyId(input.settings.vendor)}-${instance}`;
		const existing = listed[id]?.apiKey;
		if (replacement && !existing)
			throw new Error("That provider no longer exists.");
		const parsedKey = RunnerProviderApiKeySchema.safeParse({
			...input.settings,
			secretRef: providerKeyInstanceSecretName(instance),
		});
		if (!parsedKey.success)
			throw new Error(
				parsedKey.error.issues[0]?.message ?? "Check the key settings.",
			);
		const apiKey = parsedKey.data;
		const written = await osApi.secrets.set({
			organizationId,
			name: apiKey.secretRef,
			value: input.secret,
		});
		await refreshSecrets();
		let result: Awaited<
			ReturnType<typeof osApi.dispatcherHealth.testProviderKey>
		>;
		try {
			result = await osApi.dispatcherHealth.testProviderKey({
				apiKey,
				model: input.model,
			});
		} catch (error) {
			await dropSecrets([written.id]);
			throw error;
		}
		if (replacement && !result.ok) {
			await dropSecrets([written.id]);
			return result;
		}
		let next = setProviderKey(policy, {
			id,
			name: input.name,
			apiKey: result.accountId
				? { ...apiKey, accountId: result.accountId }
				: apiKey,
			enabled: listed[id]?.enabled ?? result.ok,
		});
		if (
			result.ok &&
			result.model &&
			(!replacement || input.settings.vendor === "google")
		)
			next = addCustomModel(next, id, result.model);
		try {
			await save.mutateAsync({
				previous: policy,
				reason: replacement ? `Replaced key for ${id}` : undefined,
				policy: next,
				expectedRevision,
			});
		} catch (error) {
			await dropSecrets([written.id]);
			throw error;
		}
		if (existing) await dropReplacedSecrets([existing.secretRef], next);
		return result;
	};
	/**
	 * List the gateway's models and test one call before saving. A new gateway
	 * turns on only if the call passes. A replacement leaves the current key
	 * until it passes and keeps the gateway's enabled state.
	 */
	const saveGateway = async (input: {
		name: string;
		settings: GatewaySettings;
		secret: string;
		headers: Array<{ name: string; value: string }>;
		model?: string;
	}): Promise<{ id: string; test: GatewayTest }> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const expectedRevision = current?.revision ?? 0;
		const replacement = gatewayDialog?.replacing;
		const id = replacement?.id ?? gatewayProviderId(input.name) ?? "";
		if (!id) throw new Error("Name the gateway with letters or digits.");
		if (!replacement && providers[id])
			throw new Error(`A provider named ${input.name.trim()} already exists.`);
		const existing = listed[id]?.gateway;
		if (replacement && !existing)
			throw new Error("That provider no longer exists.");
		const instance = crypto.randomUUID();
		const secretRef = existing
			? providerKeyInstanceSecretName(instance)
			: gatewaySecretName(id);
		const headerName = (header: string) =>
			existing
				? `${gatewayHeaderSecretName(id, header)}_${instance.slice(0, 8).toUpperCase()}`
				: gatewayHeaderSecretName(id, header);
		// Entered headers replace the list; none entered keeps the saved one.
		const headerSecretRefs = input.headers.length
			? Object.fromEntries(
					input.headers.map((header) => [header.name, headerName(header.name)]),
				)
			: existing?.headerSecretRefs;
		const gateway = {
			...(input.settings.type === "cloudflare-ai-gateway"
				? { ...input.settings, tokenSecretRef: secretRef }
				: { ...input.settings, keySecretRef: secretRef }),
			...(headerSecretRefs ? { headerSecretRefs } : {}),
		};
		const written: string[] = [];
		let result: Awaited<
			ReturnType<typeof osApi.dispatcherHealth.testRunnerGateway>
		>;
		try {
			for (const header of input.headers)
				written.push(
					(
						await osApi.secrets.set({
							organizationId,
							name: headerName(header.name),
							value: header.value,
						})
					).id,
				);
			written.push(
				(
					await osApi.secrets.set({
						organizationId,
						name: secretRef,
						value: input.secret,
					})
				).id,
			);
			await refreshSecrets();
			result = await osApi.dispatcherHealth.testRunnerGateway({
				gateway,
				...(input.model ? { model: input.model } : {}),
			});
		} catch (error) {
			await dropSecrets(written);
			throw error;
		}
		if (existing && !result.call.ok) {
			await dropSecrets(written);
			return { id, test: result };
		}
		const next = setGatewayProvider(policy, {
			id,
			name: input.name,
			gateway,
			enabled: listed[id]?.enabled ?? result.call.ok,
			models: result.call.model ? [result.call.model] : [],
		});
		try {
			await save.mutateAsync({
				previous: policy,
				reason: listed[id] ? `Replaced key for ${id}` : undefined,
				policy: next,
				expectedRevision,
			});
		} catch (error) {
			await dropSecrets(written);
			throw error;
		}
		if (existing)
			await dropReplacedSecrets(
				[
					gatewaySecretRef(existing),
					...Object.values(existing.headerSecretRefs ?? {}),
				],
				next,
			);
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
		await dropSecrets(
			secrets.filter((s) => names.includes(s.name)).map((s) => s.id),
		);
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
			if (result.models.length === 0)
				throw new Error(
					result.modelsError ??
						(result.status === "auth_failed" || result.status === "unreachable"
							? describeProviderTest(result.status, 0)
							: "The gateway lists no models to add."),
				);
			models = result.models;
		} else {
			({ models } = await osApi.dispatcherHealth.listProviderKeyModels({
				providerId: id,
			}));
		}
		const {
			policy: next,
			added,
			leftOut,
		} = addListedProviderModels(policy, id, models);
		const limitMessage = `${leftOut} ${leftOut === 1 ? "model" : "models"} left out because the provider reached its model limit.`;
		if (added.length === 0)
			return leftOut ? limitMessage : "No new models. The list is up to date.";
		await save.mutateAsync({
			previous: policy,
			policy: next,
			expectedRevision,
		});
		const addedMessage = `Added ${added.length} ${added.length === 1 ? "model" : "models"}, hidden until you turn them on.`;
		return leftOut ? `${addedMessage} ${limitMessage}` : addedMessage;
	};
	/** One short call through the provider; lists the models it can use. */
	const runTest = (id: string) => {
		const provider = providers[id];
		if (!provider) return;
		const expectedRevision = current?.revision ?? 0;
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
						expectedRevision,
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

	// The details sheet uses the same controls and status as the corresponding row.
	const rows = ordered.map(([id, provider], index) => {
		const spend = spendFor(id);
		return {
			id,
			provider,
			status: providerStatus(provider, summaries.get(id), spend, checkFor(id)),
			spend,
			spendState: spendQuery,
			canEdit,
			busy: save.isPending,
			onToggle: (enabled: boolean) =>
				commit(() => setProviderEnabled(policy, id, enabled, provider)),
			actions: actionsFor(id, provider, index),
		};
	});
	const selected = rows.find(({ id }) => id === details.id);
	// Runner-reported model servers arrive with the health read, so wait for it.
	const unknownLinkedId =
		details.open && details.id && !selected && !healthQuery.isPending
			? details.id
			: null;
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
									onKey={() => setKeyDialog({})}
									onGateway={() => setGatewayDialog({})}
									onImport={() => setImporting(true)}
									onTemplate={(kind) => setAdding({ open: true, kind })}
								/>
							)}
						</>
					}
				>
					{unknownLinkedId && (
						<Alert
							variant="warning"
							action={
								<Button
									variant="ghost"
									size="sm"
									onClick={() =>
										setDetails((state) => ({ ...state, open: false }))
									}
								>
									Dismiss
								</Button>
							}
						>
							<AlertTitle>
								That provider is not in this organization's list
							</AlertTitle>
							<AlertDescription>
								No provider is named {unknownLinkedId}. The link may be old or
								mistyped.
							</AlertDescription>
						</Alert>
					)}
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
					<ProviderFallbackRow
						tedixIncluded={policy.providerFallback === "tedix_included"}
						creditsOff={tedixCreditsOff(policy)}
						canEdit={canEdit}
						busy={save.isPending}
						onChange={(on) => commit(() => setProviderFallback(policy, on))}
					/>
					<BackgroundModelField
						policy={policy}
						models={chatCatalog.data?.models ?? []}
						disabled={!canEdit || save.isPending}
						onChange={(backgroundModelRef) =>
							commit(() => ({ ...policy, backgroundModelRef }))
						}
					/>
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
								{rows.map(({ id, ...props }, index) => (
									<ProviderRow
										key={id}
										{...props}
										position={index + 1}
										testing={test?.id === id && test.running}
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
				open={details.open && Boolean(selected)}
				onOpenChange={(open) => setDetails((state) => ({ ...state, open }))}
			>
				<SheetContent size="2xl">
					{selected && (
						<ProviderDetails
							key={selected.id}
							{...selected}
							tab={details.tab}
							onTab={(tab) => setDetails((state) => ({ ...state, tab }))}
							live={summaries.get(selected.id)}
							keyHint={keyFor(selected.provider)}
							catalog={catalogForProvider(catalogModels, selected.provider)}
							catalogState={catalogQuery}
							test={test?.id === selected.id ? test : null}
							onHidden={(slugs, hidden) =>
								commit(() =>
									slugs.reduce(
										(next, slug) =>
											setModelHidden(next, selected.id, slug, hidden),
										policy,
									),
								)
							}
							onGoodAt={(slug, line) =>
								commit(() => setModelGoodAt(policy, selected.id, slug, line))
							}
							onEfforts={(efforts) =>
								commit(() => setProviderEfforts(policy, selected.id, efforts))
							}
							onLimitsAndPrices={(slug, values) =>
								commit(() =>
									setModelLimitsAndPrices(policy, selected.id, slug, values),
								)
							}
							onAddModels={(slugs) =>
								commit(() => {
									if (!listed[selected.id])
										throw new Error(
											"Turn on the provider before adding models.",
										);
									return slugs.reduce(
										(next, slug) => addCustomModel(next, selected.id, slug),
										policy,
									);
								})
							}
							onRefreshModels={
								selected.provider.gateway ||
								canListProviderKeyModels(selected.provider.apiKey?.vendor)
									? () => refreshModels(selected.id)
									: undefined
							}
						/>
					)}
				</SheetContent>
			</Sheet>
			<SpendLimitDialog
				open={limitFor.open}
				onOpenChange={(open) => setLimitFor((state) => ({ ...state, open }))}
				providerId={limitFor.id}
				provider={limitProvider}
				busy={save.isPending}
				onSave={(limit) => {
					if (!limitFor.id) return;
					const id = limitFor.id;
					setLimitFor((state) => ({ ...state, open: false }));
					commit(() => setProviderSpendLimit(policy, id, limit));
				}}
			/>
			<RemoveProviderDialog
				open={removing.open}
				onOpenChange={(open) => setRemoving((state) => ({ ...state, open }))}

				provider={removingProvider}
				uses={removalUses}
				confirmedUses={confirmedUses}
				checking={removalPreview.isPending}
				ready={Boolean(removalReady)}
				failed={
					removalPreview.isError ||
					chatCatalog.isError ||
					healthQuery.isError ||
					policyQuery.isError
				}
				onRetry={() => {
					if (!removing.id) return;
					setConfirmedUses(new Set());
					removalPreview.mutate(removing.id);
				}}
				onRemove={() => {
					const id = removing.id;
					if (!id || !removalReady) return;
					if (details.id === id)
						setDetails((state) => ({ ...state, open: false }));
					remove(id).catch((error) => setMessage(errorText(error)));
				}}
				onConfirmUse={(key, checked) =>
					setConfirmedUses((previous) => {
						const next = new Set(previous);
						if (checked) next.add(key);
						else next.delete(key);
						return next;
					})
				}
			/>
			<CodingWorkDialog
				open={codingWorkFor.open}
				onOpenChange={(open) =>
					setCodingWorkFor((state) => ({ ...state, open }))
				}
				name={codingWorkProvider?.name}
				busy={save.isPending}
				onConfirm={() => {
					const id = codingWorkFor.id;
					if (id) commit(() => setProviderUseForCodingWork(policy, id, true));
				}}
			/>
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
