import type { OpenCodeGatewayImport } from "@/lib/opencode-gateway-import";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type OrganizationRunnerPolicy,
	type RunnerPolicyRevision,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	RunnerProviderApiKeySchema,
	type RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	addCustomModel,
	gatewayProviderId,
	providerKeyId,
	providerKeyInstanceSecretName,
	setProviderKey,
} from "@tedix/api-contract/utils/runner-providers";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { useState } from "react";
import { osApi } from "@/lib/api";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import type {
	ProviderKeySettings,
	ProviderKeyTest,
} from "./coding-model-add-dialog";
import type {
	GatewaySettings,
	GatewayTest,
} from "@/components/provider-gateway-dialog";
import {
	describeProviderTest,
	diffRunnerPolicies,
} from "@/lib/runner-policy-diff";
import {
	addListedProviderModels,
	gatewayHeaderSecretName,
	gatewaySecretName,
	gatewaySecretRef,
	removeProvider,
	reportedLocalProvider,
	setGatewayProvider,
} from "@/lib/runner-policy-provider-edits";
import {
	type ProviderSummary,
	resolveProviderSummaries,
} from "@/lib/runner-policy-providers-read";
import { isRevisionConflict } from "@/lib/use-os-preferences";
import {
	errorText,
	type KeyHint,
	providerSecret,
	type ProviderSpend,
	type ProviderTestRun,
} from "./coding-models-shared";

const CONFLICT_MESSAGE =
	"Someone saved a newer version of these settings first. The page now shows their version; make your change again.";

export function useCodingModels(onSaved: () => void) {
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
			onSaved();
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

	if (!policy) return { policyQuery, data: null };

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
	const saveKey = async (
		input: {
			name: string;
			settings: ProviderKeySettings;
			secret: string;
			model?: string;
		},
		replacement?: { id: string },
	): Promise<ProviderKeyTest> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const expectedRevision = current?.revision ?? 0;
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
	const saveGateway = async (
		input: {
			name: string;
			settings: GatewaySettings;
			secret: string;
			headers: Array<{ name: string; value: string }>;
			model?: string;
		},
		replacement?: { id: string },
	): Promise<{ id: string; test: GatewayTest }> => {
		if (!organizationId) throw new Error("The organization is still loading.");
		const expectedRevision = current?.revision ?? 0;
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
		// Test with the entered values before saving them: the server sends a
		// saved secret only to the address of a saved gateway that uses it.
		const result = await osApi.dispatcherHealth.testRunnerGateway({
			gateway,
			key: input.secret,
			...(input.headers.length
				? {
						headers: Object.fromEntries(
							input.headers.map((header) => [header.name, header.value]),
						),
					}
				: {}),
			...(input.model ? { model: input.model } : {}),
		});
		if (existing && !result.call.ok) return { id, test: result };
		const written: string[] = [];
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
		} catch (error) {
			await dropSecrets(written);
			throw error;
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
						policy: addCustomModel(policy, id, result.call.model),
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
	const importGateways = async (
		gateways: Array<OpenCodeGatewayImport & { key: string }>,
	) => {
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
	};

	return {
		policyQuery,
		data: {
			policy,
			current,
			policyQuery,
			healthQuery,
			chatCatalog,
			catalogQuery,
			catalogModels,
			canEdit,
			canImport,
			message,
			setMessage,
			test,
			runTest,
			listed,
			providers,
			summaries,
			commit,
			save,
			spendFor,
			checkFor,
			spendQuery,
			keyFor,
			saveKey,
			saveGateway,
			remove,
			removalPreview,
			refreshModels,
			importGateways,
		},
	};
}

export type CodingModels = NonNullable<
	ReturnType<typeof useCodingModels>["data"]
>;
