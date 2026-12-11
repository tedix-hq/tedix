import {
	currentExecutorName,
	mapRunnerExecutorNames,
} from "@tedix/api-contract/utils/legacy-executor-name";
import {
	ArrowDown,
	ArrowUp,
	CaretDown,
	CaretRight,
	Plus,
} from "@phosphor-icons/react";
import { ListLayout } from "@/components/kumo/page-shell";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OrganizationRunnerPolicy,
	RunnerProvider,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import {
	formatContextTokens,
	formatModelsDevPrice,
	modelsDevProviderFor,
} from "@tedix/api-contract/utils/models-dev";
import {
	effectiveProviders,
	gatewayProviderId,
	orderedProviders,
	providerKeySecretName,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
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
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import { formatUsd } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import {
	dispatcherHealthQueryOptions,
	operationalContextQueryOptions,
	osQuery,
} from "@/lib/os-query-options";
import {
	ProviderKeyDialog,
	type ProviderKeySettings,
	type ProviderKeyTest,
} from "@/components/provider-key-dialog";
import {
	type GatewaySettings,
	type GatewayTest,
	ProviderGatewayDialog,
} from "@/components/provider-gateway-dialog";
import {
	addCustomModel,
	addProvider,
	describeProviderTest,
	diffRunnerPolicies,
	gatewaySecretName,
	gatewaySecretRef,
	moveSource,
	PROVIDER_KIND_LABELS,
	PROVIDER_TEMPLATES,
	type ProviderSummary,
	removeProvider,
	reportedLocalProvider,
	resolveProviderSummaries,
	setModelGoodAt,
	setGatewayProvider,
	setModelHidden,
	setProviderEnabled,
	setProviderKey,
	setProviderSpendLimit,
	setProviderUseForCodingWork,
	setTedixCredits,
} from "@/lib/runner-policy";
import { isRevisionConflict } from "@/lib/use-os-preferences";

type ProviderTestStatus = Parameters<typeof describeProviderTest>[0];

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
	const [adding, setAdding] = useState(false);
	const [keyDialog, setKeyDialog] = useState<{
		replacing?: ProviderKeySettings;
	} | null>(null);
	const [gatewayDialog, setGatewayDialog] = useState<{
		replacing?: { id: string; name: string; settings: GatewaySettings };
	} | null>(null);
	const organizationId = useQuery(operationalContextQueryOptions()).data
		?.organization?.id;
	// Only owners and admins may read secret hints; others see no hint.
	const secretsQuery = useQuery({
		...osQuery.secrets.list.queryOptions({
			input: { organizationId: organizationId ?? "" },
		}),
		enabled: canEdit && Boolean(organizationId),
		retry: false,
	});
	const spendQuery = useQuery(
		osQuery.dispatcherHealth.getProviderKeySpend.queryOptions({ input: {} }),
	);

	const save = useMutation({
		mutationFn: (input: {
			previous: OrganizationRunnerPolicy;
			policy: OrganizationRunnerPolicy;
		}) =>
			osApi.dispatcherHealth.setRunnerPolicy({
				expectedRevision: current?.revision ?? 0,
				policy: input.policy,
				reason: diffRunnerPolicies(input.previous, input.policy)
					.join("; ")
					.slice(0, 300),
			}),
		onSuccess: async (saved) => {
			setMessage(null);
			setAdding(false);
			queryClient.setQueryData(
				osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				{ current: saved },
			);
			await queryClient.invalidateQueries({
				queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.queryKey({
					input: {},
				}),
			});
		},
		onError: (error) => {
			if (isRevisionConflict(error)) {
				setMessage(CONFLICT_MESSAGE);
				void queryClient.invalidateQueries({
					queryKey: osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
				});
			} else {
				setMessage(error instanceof Error ? error.message : String(error));
			}
		},
	});

	if (!policy)
		return (
			<ListState
				query={policyQuery}
				label="providers"
				rowClassName="h-24"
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
	const commit = (edit: () => OrganizationRunnerPolicy) => {
		try {
			save.mutate({ previous: policy, policy: edit() });
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error));
		}
	};
	const secrets = secretsQuery.data?.data ?? [];
	const refreshSecrets = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.secrets.list.key(),
		});
	/** Store the key, test it live, then save the provider (off when the test fails). */
	const saveKey = async (input: {
		settings: ProviderKeySettings;
		secret: string;
	}): Promise<ProviderKeyTest> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const secretRef = providerKeySecretName(input.settings.vendor);
		await osApi.secrets.set({
			organizationId,
			name: secretRef,
			value: input.secret,
		});
		await refreshSecrets();
		const apiKey = { ...input.settings, secretRef };
		const test = await osApi.dispatcherHealth.testProviderKey({ apiKey });
		await save.mutateAsync({
			previous: policy,
			policy: setProviderKey(policy, {
				apiKey: test.accountId
					? { ...apiKey, accountId: test.accountId }
					: apiKey,
				enabled: test.ok,
			}).policy,
		});
		return test;
	};
	/**
	 * Store the gateway's key, list its models and test one call, then save the
	 * gateway (off when the test fails) with the model that answered.
	 */
	const saveGateway = async (input: {
		name: string;
		settings: GatewaySettings;
		secret: string;
		model?: string;
	}): Promise<{ id: string; test: GatewayTest }> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const id =
			gatewayDialog?.replacing?.id ?? gatewayProviderId(input.name) ?? "";
		if (!id) throw new Error("Name the gateway with letters or digits.");
		if (!gatewayDialog?.replacing && providers[id])
			throw new Error(`A provider named ${input.name.trim()} already exists.`);
		const secretRef = gatewaySecretName(id);
		const gateway =
			input.settings.type === "cloudflare-ai-gateway"
				? { ...input.settings, tokenSecretRef: secretRef }
				: { ...input.settings, keySecretRef: secretRef };
		await osApi.secrets.set({
			organizationId,
			name: secretRef,
			value: input.secret,
		});
		await refreshSecrets();
		const test = await osApi.dispatcherHealth.testRunnerGateway({
			gateway,
			...(input.model ? { model: input.model } : {}),
		});
		await save.mutateAsync({
			previous: policy,
			policy: setGatewayProvider(policy, {
				id,
				name: input.name,
				gateway,
				enabled: test.call.ok,
				models: test.call.model ? [test.call.model] : [],
			}),
		});
		return { id, test };
	};
	/** Remove the provider first, so no call reads a key that is being deleted. */
	const removeKey = async (id: string, secretRef: string) => {
		if (!organizationId) return;
		await save.mutateAsync({
			previous: policy,
			policy: removeProvider(policy, id),
		});
		const secret = secrets.find((s) => s.name === secretRef);
		if (secret)
			await osApi.secrets.delete({ organizationId, secretId: secret.id });
		await refreshSecrets();
	};

	return (
		<ListLayout
			toolbar={
				<>
					<Text role="caption" tone="secondary">
						Chat and coding use only providers that are on and models that are
						not hidden.{" "}
						{current ? `Revision #${current.revision}.` : "Not customized yet."}
					</Text>
					{canEdit && (
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="outline"
								onClick={() => setKeyDialog({})}
							>
								<Plus size={14} />
								Your key
							</Button>
							<Button
								size="sm"
								variant="outline"
								onClick={() => setGatewayDialog({})}
							>
								<Plus size={14} />
								Your gateway
							</Button>
							<Button size="sm" onClick={() => setAdding(true)}>
								<Plus size={14} />
								Add provider
							</Button>
						</div>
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
			<TedixCreditsCard
				off={tedixCreditsOff(policy)}
				canEdit={canEdit}
				busy={save.isPending}
				onChange={(on) => commit(() => setTedixCredits(policy, on))}
			/>
			<Text role="caption" tone="secondary">
				Sources, in the order they are tried.
			</Text>
			<ListState
				query={policyQuery}
				label="providers"
				rowClassName="h-24"
				isEmpty={ordered.length === 0}
				empty={
					<ListEmpty
						title="No providers yet"
						description={
							canEdit
								? "Choose Add provider, Your key or Your gateway to add one."
								: "Ask an organization owner or admin to add a provider."
						}
					/>
				}
			>
				{ordered.map(([id, provider], index, all) => (
					<ProviderCard
						key={id}
						id={id}
						position={index + 1}
						onMove={
							canEdit
								? (direction) =>
										commit(() => moveSource(policy, providers, id, direction))
								: undefined
						}
						canMoveUp={index > 0}
						canMoveDown={index < all.length - 1}
						provider={provider}
						live={summaries.get(id)}
						catalog={catalogModels.filter(
							(m) => m.provider === modelsDevProviderFor(provider),
						)}
						canEdit={canEdit}
						busy={save.isPending}
						onToggle={(enabled) =>
							commit(() =>
								setProviderEnabled(policy, id, enabled, providers[id]),
							)
						}
						onHidden={(slug, hidden) =>
							commit(() => setModelHidden(policy, id, slug, hidden))
						}
						onGoodAt={(slug, line) =>
							commit(() => setModelGoodAt(policy, id, slug, line))
						}
						onAddModel={(slug) =>
							commit(() => addCustomModel(policy, id, slug))
						}
						keyPanel={
							provider.kind === "gateway" && provider.gateway ? (
								<ProviderKeyPanel
									provider={provider}
									hint={
										secrets.find(
											(s) => s.name === gatewaySecretRef(provider.gateway!),
										)?.hint ?? null
									}
									spend={spendQuery.data?.providers.find(
										(p) => p.providerId === id,
									)}
									canEdit={canEdit}
									busy={save.isPending}
									onReplace={() => {
										const gateway = provider.gateway!;
										setGatewayDialog({
											replacing: {
												id,
												name: provider.name,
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
									}}
									onRemove={() =>
										removeKey(id, gatewaySecretRef(provider.gateway!)).catch(
											(error) =>
												setMessage(
													error instanceof Error
														? error.message
														: String(error),
												),
										)
									}
									onLimit={(limit) =>
										commit(() => setProviderSpendLimit(policy, id, limit))
									}
									onUseForCodingWork={(on) =>
										commit(() => setProviderUseForCodingWork(policy, id, on))
									}
									onTest={async () => {
										const model = Object.keys(provider.models).find(
											(id) => !provider.models[id]?.hidden,
										);
										const test = await osApi.dispatcherHealth.testRunnerGateway(
											{
												gateway: provider.gateway!,
												model,
											},
										);
										if (!provider.enabled && test.call.ok && test.call.model) {
											await save.mutateAsync({
												previous: policy,
												policy: setProviderEnabled(
													addCustomModel(policy, id, test.call.model),
													id,
													true,
												),
											});
										}
										return {
											status: test.call.ok ? "ok" : test.status,
											models: test.models,
										};
									}}
									onEnableModels={(models) =>
										commit(() =>
											models.reduce(
												(next, model) => addCustomModel(next, id, model),
												policy,
											),
										)
									}
								/>
							) : provider.kind === "api_key" && provider.apiKey ? (
								<ProviderKeyPanel
									provider={provider}
									hint={
										secrets.find((s) => s.name === provider.apiKey?.secretRef)
											?.hint ?? null
									}
									spend={spendQuery.data?.providers.find(
										(p) => p.providerId === id,
									)}
									canEdit={canEdit}
									busy={save.isPending}
									onReplace={() => {
										const { secretRef: _ref, ...settings } = provider.apiKey!;
										setKeyDialog({ replacing: settings });
									}}
									onRemove={() =>
										removeKey(id, provider.apiKey!.secretRef).catch((error) =>
											setMessage(
												error instanceof Error ? error.message : String(error),
											),
										)
									}
									onLimit={(limit) =>
										commit(() => setProviderSpendLimit(policy, id, limit))
									}
									onUseForCodingWork={(on) =>
										commit(() => setProviderUseForCodingWork(policy, id, on))
									}
									onTest={async () => {
										const test = await osApi.dispatcherHealth.testProviderKey({
											apiKey: provider.apiKey!,
										});
										return {
											status: test.status,
											models: test.models,
										};
									}}
									onEnableModels={(models) =>
										commit(() =>
											models.reduce(
												(next, model) => addCustomModel(next, id, model),
												policy,
											),
										)
									}
								/>
							) : null
						}
					/>
				))}
			</ListState>
			{keyDialog && (
				<ProviderKeyDialog
					open
					replacing={keyDialog.replacing}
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
				open={adding}
				onOpenChange={setAdding}
				onGateway={() => {
					setAdding(false);
					setGatewayDialog({});
				}}
				busy={save.isPending}
				onAdd={(input) => commit(() => addProvider(policy, input).policy)}
				catalogModels={catalogModels}
			/>
		</ListLayout>
	);
}

/**
 * The organization's switch for AI Tedix pays for. Off, Tedix runs no AI it
 * bills to the organization's credits: chat answers through Claude Code on
 * the sender's own computer, and anything else needs the organization's own
 * key or gateway.
 */
function TedixCreditsCard({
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
		<Surface className="flex flex-wrap items-center justify-between gap-3 p-4">
			<span className="grid max-w-prose">
				<Text as="span" weight="medium">
					Tedix credits: {off ? "off" : "on"}
				</Text>
				<Text as="span" role="caption" tone="secondary">
					{off
						? "Tedix runs no AI billed to your credits. Chat answers through Claude Code signed in on each person's own computer, and waits while that computer is offline. Other AI features need your own API key or gateway."
						: "Tedix may run AI for this organization and bill it to your credits. Turn this off to use only your own subscriptions, keys and gateways."}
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

function ProviderCard({
	id,
	position,
	onMove,
	canMoveUp,
	canMoveDown,
	provider,
	live,
	catalog,
	canEdit,
	busy,
	onToggle,
	onHidden,
	onGoodAt,
	onAddModel,
	keyPanel,
}: {
	id: string;
	/** Its place in the order sources are tried, from 1. */
	position: number;
	onMove?: (direction: -1 | 1) => void;
	canMoveUp: boolean;
	canMoveDown: boolean;
	provider: RunnerProvider;
	/** Key, usage and spend limit of an own-key provider. */
	keyPanel?: ReactNode;
	live: ProviderSummary | undefined;
	/** models.dev models of this provider's vendor. */
	catalog: ModelsDevModel[];
	canEdit: boolean;
	busy: boolean;
	onToggle: (enabled: boolean) => void;
	onHidden: (slug: string, hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onAddModel: (slug: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [newModel, setNewModel] = useState("");
	const [filter, setFilter] = useState("");
	const [showAll, setShowAll] = useState(false);
	const catalogById = new Map(catalog.map((m) => [m.modelId, m]));
	// Models the policy lists, then models runners report, then the rest of the
	// models.dev list. A model a gateway reports that none of them know still gets a row.
	// Your own gateway offers chat only the models it lists.
	const slugs = [
		...new Set([
			...Object.keys(provider.models),
			...(live?.liveModels.map((m) => m.id) ?? []),
			...(provider.kind === "gateway" ? [] : catalog.map((m) => m.modelId)),
		]),
	];
	const needle = filter.trim().toLowerCase();
	const matching = needle
		? slugs.filter(
				(slug) =>
					slug.toLowerCase().includes(needle) ||
					catalogById.get(slug)?.name.toLowerCase().includes(needle),
			)
		: slugs;
	const visible = showAll ? matching : matching.slice(0, MODELS_SHOWN);
	return (
		<Surface className="grid gap-3 p-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<Button
					type="button"
					variant="ghost"
					multiline
					className="flex items-center gap-2 !justify-start text-start"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{open ? <CaretDown size={14} /> : <CaretRight size={14} />}
					<span className="grid">
						<Text as="span" weight="medium">
							{position}. {provider.name}
						</Text>
						<Text as="span" role="caption" tone="secondary">
							{provider.billing}
							{provider.chatProviders?.length || provider.kind === "gateway"
								? provider.executor
									? " · chat and coding"
									: " · chat"
								: ""}
							{providerSecret(provider)
								? ` · secret ${providerSecret(provider)}`
								: ""}
						</Text>
					</span>
				</Button>
				<div className="flex items-center gap-3">
					{onMove && (
						<span className="flex items-center gap-1">
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Try ${provider.name} earlier`}
								disabled={!canMoveUp || busy}
								onClick={() => onMove(-1)}
							>
								<ArrowUp size={14} />
							</Button>
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Try ${provider.name} later`}
								disabled={!canMoveDown || busy}
								onClick={() => onMove(1)}
							>
								<ArrowDown size={14} />
							</Button>
						</span>
					)}
					<Badge variant="outline">{PROVIDER_KIND_LABELS[provider.kind]}</Badge>
					<Badge variant="secondary">
						{slugs.length} {slugs.length === 1 ? "model" : "models"}
					</Badge>
					<Switch
						aria-label={`Enable ${provider.name}`}
						checked={provider.enabled}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) => onToggle(checked === true)}
					/>
				</div>
			</div>
			{keyPanel}
			{open && (
				<div className="grid gap-3 border-t border-kumo-hairline pt-3">
					{(provider.kind === "subscription" || provider.kind === "local") && (
						<div className="grid gap-1">
							<Text role="caption" tone="secondary">
								{provider.kind === "local"
									? "Runs on these machines. Tedix only reads what they report."
									: "Signed in on these machines. Tedix never holds these logins."}
							</Text>
							{(live?.machines ?? []).length === 0 && (
								<Text role="caption" tone="secondary">
									No machine reports this right now.
								</Text>
							)}
							{(live?.machines ?? []).map((machine) => (
								<Text key={machine.source} role="caption">
									{machine.source}
									{" · "}
									{machine.connected ? "ready" : "not signed in"}
									{machine.plan ? ` · ${machine.plan}` : ""}
									{provider.kind === "local"
										? ` · ${machine.models.length} ${machine.models.length === 1 ? "model" : "models"}`
										: ""}
								</Text>
							))}
						</div>
					)}
					{slugs.length === 0 && (
						<Text role="caption" tone="secondary">
							No models yet. Add one by its id, or start a runner on a Mac that
							reports them.
						</Text>
					)}
					{slugs.length > MODELS_SHOWN && (
						<Input
							size="sm"
							aria-label={`Search ${provider.name} models`}
							placeholder={`Search ${slugs.length} models`}
							value={filter}
							onChange={(event) => setFilter(event.target.value)}
						/>
					)}
					{visible.map((slug) => (
						<ModelRow
							key={slug}
							providerName={provider.name}
							slug={slug}
							info={catalogById.get(slug)}
							model={provider.models[slug] ?? {}}
							reported={live?.liveModels.some((m) => m.id === slug) ?? false}
							canEdit={canEdit}
							busy={busy}
							onHidden={(hidden) => onHidden(slug, hidden)}
							onGoodAt={(line) => onGoodAt(slug, line)}
						/>
					))}
					{!showAll && matching.length > MODELS_SHOWN && (
						<Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
							Show {matching.length - MODELS_SHOWN} more
						</Button>
					)}
					{canEdit && (
						<form
							className="flex items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!newModel.trim()) return;
								onAddModel(newModel);
								setNewModel("");
							}}
						>
							<Input
								size="sm"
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
					<Text role="caption" tone="secondary">
						Provider id: {id}
					</Text>
				</div>
			)}
		</Surface>
	);
}

const MODELS_SHOWN = 25;

/** An own-key provider's key hint, this month's spend and its spend limit. */
function ProviderKeyPanel({
	provider,
	hint,
	spend,
	canEdit,
	busy,
	onReplace,
	onRemove,
	onLimit,
	onUseForCodingWork,
	onTest,
	onEnableModels,
}: {
	provider: RunnerProvider;
	hint: string | null;
	spend:
		| {
				costUsd: number;
				calls: number;
				lastSuccessAt: string | null;
				lastErrorAt: string | null;
				lastErrorModel: string | null;
		  }
		| undefined;
	canEdit: boolean;
	busy: boolean;
	onReplace: () => void;
	onRemove: () => void;
	onLimit: (limitUsd: number | null) => void;
	onUseForCodingWork: (on: boolean) => void;
	/** One short call through the provider; lists the models it can use. */
	onTest: () => Promise<{ status: ProviderTestStatus; models: string[] }>;
	onEnableModels: (models: string[]) => void;
}) {
	const [testing, setTesting] = useState(false);
	const [tested, setTested] = useState<{
		status: ProviderTestStatus;
		models: string[];
	} | null>(null);
	const [testError, setTestError] = useState<string | null>(null);
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const saved = provider.monthlySpendLimitUsd;
	const [limit, setLimit] = useState(saved === undefined ? "" : String(saved));
	const [confirmRemove, setConfirmRemove] = useState(false);
	const parsed = limit.trim() === "" ? null : Number(limit);
	const valid = parsed === null || (Number.isFinite(parsed) && parsed > 0);
	const changed = (parsed ?? undefined) !== saved;
	const key = provider.apiKey;
	const gateway = provider.gateway;
	return (
		<div className="grid gap-2 border-t border-kumo-hairline pt-3">
			<Text role="caption">
				Key {hint ?? "hidden"}
				{key?.region ? ` · ${key.region}` : ""}
				{key?.accountId ? ` · account ${key.accountId}` : ""}
				{key?.deployment ? ` · ${key.deployment}` : ""}
				{gateway?.type === "cloudflare-ai-gateway"
					? ` · Cloudflare AI Gateway ${gateway.gatewayId} in account ${gateway.accountId}`
					: gateway
						? ` · ${gateway.baseUrl}`
						: ""}
			</Text>
			<Text role="caption" tone="secondary">
				{spend
					? `This month: ${formatUsd(spend.costUsd)} across ${spend.calls} ${spend.calls === 1 ? "call" : "calls"}`
					: key?.vendor === "aws-bedrock"
						? "This month: no calls yet"
						: "Usage shows here once chat routes through this key"}
				{saved !== undefined ? ` · limit ${formatUsd(saved)} a month` : ""}
				{gateway ? "" : " · updates about every 15 minutes"}
			</Text>
			{spend && (
				<Text role="caption" tone="secondary">
					Last successful call:{" "}
					{spend.lastSuccessAt
						? absoluteTime(spend.lastSuccessAt)
						: "none recorded"}
					{" · "}Last error:{" "}
					{spend.lastErrorAt
						? `${absoluteTime(spend.lastErrorAt)} (${spend.lastErrorModel ?? "unknown model"})`
						: "none recorded"}
				</Text>
			)}
			{(gateway || key?.vendor === "aws-bedrock") && (
				<div className="flex flex-wrap items-center justify-between gap-3">
					<span className="grid max-w-prose">
						<Text as="span" weight="medium">
							Use for coding Work: {provider.useForCodingWork ? "on" : "off"}
						</Text>
						<Text as="span" role="caption" tone="secondary">
							{provider.useForCodingWork
								? `A runner working on a Work Item routed to ${provider.name} gets its temporary credential without asking you each time. The key must stay on, list the model and stay under its spend limit.`
								: `Each coding run routed to ${provider.name} asks you to approve its temporary credential. Turn this on to decide once for this ${gateway ? "gateway" : "key"}.`}
						</Text>
					</span>
					<Switch
						aria-label={`Use ${provider.name} for coding Work`}
						checked={provider.useForCodingWork === true}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) => onUseForCodingWork(checked === true)}
					/>
				</div>
			)}
			{canEdit && (
				<div className="flex flex-wrap items-center gap-2">
					<Input
						size="sm"
						className="w-40"
						inputMode="decimal"
						aria-label={`Monthly spend limit for ${provider.name} in US dollars`}
						placeholder="No spend limit"
						value={limit}
						onChange={(event) => setLimit(event.target.value)}
					/>
					{changed && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy || !valid}
							onClick={() => onLimit(parsed)}
						>
							{parsed === null ? "Remove limit" : "Save limit"}
						</Button>
					)}
					<Button
						size="sm"
						variant="outline"
						disabled={busy || testing}
						onClick={() => {
							setTesting(true);
							setTestError(null);
							setTested(null);
							setPicked(new Set());
							onTest()
								.then(setTested)
								.catch((error) =>
									setTestError(
										error instanceof Error ? error.message : String(error),
									),
								)
								.finally(() => setTesting(false));
						}}
					>
						{testing
							? "Testing…"
							: gateway && !provider.enabled
								? "Test and turn on"
								: "Test"}
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={onReplace}
					>
						Replace key
					</Button>
					<Button
						size="sm"
						variant={confirmRemove ? "destructive" : "ghost"}
						disabled={busy}
						onClick={() => {
							if (!confirmRemove) return setConfirmRemove(true);
							setConfirmRemove(false);
							onRemove();
						}}
					>
						{confirmRemove ? "Remove provider and key" : "Remove"}
					</Button>
				</div>
			)}
			{testError && (
				<Text role="caption" tone="secondary">
					The test did not run: {testError}
				</Text>
			)}
			{tested && (
				<div className="grid gap-2" role="status">
					<Text role="caption">
						{describeProviderTest(tested.status, tested.models.length)}
					</Text>
					{canEdit && (
						<div className="grid max-h-64 gap-1.5 overflow-y-auto">
							{tested.models.map((model) => {
								const on = model in provider.models;
								return (
									<Checkbox
										key={model}
										label={model}
										checked={on || picked.has(model)}
										disabled={on || busy}
										onCheckedChange={(checked) =>
											setPicked((current) => {
												const next = new Set(current);
												if (checked) next.add(model);
												else next.delete(model);
												return next;
											})
										}
									/>
								);
							})}
						</div>
					)}
					{canEdit && picked.size > 0 && (
						<div>
							<Button
								size="sm"
								disabled={busy}
								onClick={() => {
									onEnableModels([...picked]);
									setPicked(new Set());
								}}
							>
								Turn on {picked.size} {picked.size === 1 ? "model" : "models"}
							</Button>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

/** The organization secret a provider reads, by name only; never its value. */
function providerSecret(provider: RunnerProvider) {
	if (provider.apiKey) return provider.apiKey.secretRef;
	if (provider.gateway?.type === "cloudflare-ai-gateway")
		return provider.gateway.tokenSecretRef;
	return provider.gateway?.keySecretRef;
}

function ModelRow({
	providerName,
	slug,
	info,
	model,
	reported,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
}: {
	providerName: string;
	slug: string;
	/** What models.dev lists for this model, when it lists it. */
	info: ModelsDevModel | undefined;
	model: { goodAt?: string; hidden?: boolean };
	reported: boolean;
	canEdit: boolean;
	busy: boolean;
	onHidden: (hidden: boolean) => void;
	onGoodAt: (line: string) => void;
}) {
	const [line, setLine] = useState(model.goodAt ?? "");
	const saved = model.goodAt ?? "";
	return (
		<div className="grid gap-1.5">
			<div className="flex items-center justify-between gap-2">
				<Text as="span" role="label" weight="medium">
					{info?.name ?? slug}
					{model.goodAt && (
						<Badge variant="outline" className="ms-2">
							Recommended
						</Badge>
					)}
					{reported && (
						<Badge variant="secondary" className="ms-2">
							Reported by a runner
						</Badge>
					)}
				</Text>
				<Switch
					aria-label={`Show ${slug} for ${providerName}`}
					checked={!model.hidden}
					disabled={!canEdit || busy}
					onCheckedChange={(checked) => onHidden(checked !== true)}
				/>
			</div>
			{info && (
				<Text as="span" role="caption" tone="secondary">
					{[
						info.name === slug ? null : slug,
						formatContextTokens(info.contextTokens),
						info.imageInput ? "image input" : null,
						info.reasoningEfforts.length
							? `reasoning: ${info.reasoningEfforts.join(", ")}`
							: info.reasoning
								? "reasoning"
								: null,
						formatModelsDevPrice(info),
					]
						.filter(Boolean)
						.join(" · ")}
				</Text>
			)}
			<div className="flex items-center gap-2">
				<Input
					size="sm"
					aria-label={`What ${slug} is good at`}
					placeholder="Good at (general coding when empty)"
					maxLength={160}
					value={line}
					disabled={!canEdit}
					onChange={(event) => setLine(event.target.value)}
				/>
				{line.trim() !== saved && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => onGoodAt(line)}
					>
						Save
					</Button>
				)}
			</div>
		</div>
	);
}

/** The Add provider choice that opens the gateway screen. */
const GATEWAY_CHOICE = "gateway";
const GATEWAY_CHOICE_LABEL =
	"Your gateway (Cloudflare AI Gateway, OpenRouter, LiteLLM, Portkey)";

function AddProviderDialog({
	open,
	onOpenChange,
	onGateway,
	busy,
	onAdd,
	catalogModels,
}: {
	catalogModels: ModelsDevModel[];
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Continue on the Your gateway screen. */
	onGateway: () => void;
	busy: boolean;
	onAdd: (input: { templateKey: string; name: string }) => void;
}) {
	const [templateKey, setTemplateKey] = useState(PROVIDER_TEMPLATES[0]!.key);
	const gateway = templateKey === GATEWAY_CHOICE;
	const [name, setName] = useState("");
	const template = PROVIDER_TEMPLATES.find((t) => t.key === templateKey);
	const listed = template
		? catalogModels.filter(
				(m) => m.provider === modelsDevProviderFor(template.provider),
			)
		: [];
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>Add provider</DialogTitle>
					<DialogDescription>
						Pick the kind of provider and give it a name. Runners sign in to it
						on your machines; your own gateway serves chat from Tedix. Saving
						creates a new runner policy revision.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (gateway) onGateway();
						else onAdd({ templateKey, name });
					}}
				>
					<label className="grid gap-1.5">
						<Text role="label" weight="medium">
							Provider type
						</Text>
						<Select
							value={templateKey}
							onValueChange={(value) => setTemplateKey(String(value))}
						>
							<SelectTrigger aria-label="Provider type" size="sm">
								<SelectValue>
									{(value) =>
										value === GATEWAY_CHOICE
											? GATEWAY_CHOICE_LABEL
											: (PROVIDER_TEMPLATES.find((t) => t.key === value)
													?.label ?? String(value))
									}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={GATEWAY_CHOICE}>
									{GATEWAY_CHOICE_LABEL}
								</SelectItem>
								{PROVIDER_TEMPLATES.map((t) => (
									<SelectItem key={t.key} value={t.key}>
										{t.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</label>
					{gateway && (
						<Text role="caption" tone="secondary">
							Chat calls go straight to your gateway with your key, so they show
							in its own logs. Next, enter its address and key.
						</Text>
					)}
					{!gateway && listed.length > 0 && (
						<Text role="caption" tone="secondary">
							{listed.length} models from models.dev will be listed, for example{" "}
							{listed
								.slice(0, 3)
								.map((m) => m.name)
								.join(", ")}
							.
						</Text>
					)}
					{!gateway && (
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Name
							</Text>
							<Input
								size="sm"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder="e.g. Team Codex"
							/>
						</label>
					)}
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
							disabled={busy || (!gateway && !name.trim())}
							loading={busy}
						>
							{gateway ? "Continue" : "Add provider"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
