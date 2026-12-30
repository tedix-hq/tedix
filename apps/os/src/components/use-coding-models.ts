import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import { isLocalSession } from "@/lib/local-inference";
import { chatPlanBlockReason } from "@/lib/chat-plan-gate";
import type { OpenCodeGatewayImport } from "@/lib/opencode-gateway-import";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	OrganizationRunnerPolicy,
	RunnerPolicyRevision,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { addCustomModel } from "@tedix/api-contract/utils/runner-providers";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { useState } from "react";
import { osApi } from "@/lib/api";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import {
	modelCatalogQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { diffRunnerPolicies } from "@/lib/runner-policy-diff";
import { reportedLocalProvider } from "@/lib/runner-policy-provider-edits";
import {
	type ProviderSummary,
	resolveProviderSummaries,
} from "@/lib/runner-policy-providers-read";
import { isRevisionConflict } from "@/lib/use-os-preferences";
import {
	type CodingModelPolicySave,
	createCodingModelProviderMutations,
} from "./coding-model-provider-mutations";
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
	const local = isLocalSession();
	const plan = useQuery({
		...runtimeEntitlementsQueryOptions(),
		enabled: !local,
		staleTime: 60_000,
	});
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
	const [offerChatDefault, setOfferChatDefault] = useState(false);
	/** The own model that answered the last test, so the offer names one that works. */
	const [testedModel, setTestedModel] = useState<string | null>(null);
	// A new key passed its test before its provider was saved, so show that
	// until the server has checked the saved provider.
	const [manualChecks, setManualChecks] = useState<
		Record<string, { checkedAt: string; ok: boolean }>
	>({});
	const checkKey = (id: string) => JSON.stringify([organizationId, id]);
	const recordPassed = (id: string) => {
		const checkedAt = new Date().toISOString();
		setManualChecks((previous) => ({
			...previous,
			[checkKey(id)]: { checkedAt, ok: true },
		}));
	};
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
		const hasOwnProvider = (value: OrganizationRunnerPolicy | undefined) =>
			Object.values(effectiveProviders(value)).some(
				(provider) => provider.apiKey || provider.gateway,
			);
		if (!hasOwnProvider(policy) && hasOwnProvider(saved.policy))
			setOfferChatDefault(true);
		setMessage(null);
		queryClient.setQueryData(
			osQuery.dispatcherHealth.getRunnerPolicy.queryKey(),
			{ current: saved },
		);
		await queryClient.invalidateQueries({
			queryKey: osQuery.dispatcherHealth.listRunnerPolicyRevisions.key(),
		});
		void queryClient.invalidateQueries({
			queryKey: osQuery.dispatcherHealth.getRunnerPolicy.key(),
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
			const readTedis = async () => {
				const tedis = [];
				for (let offset = 0; ; offset += 100) {
					const page = await queryClient.fetchQuery({
						...tediRosterQueryOptions(100, {
							offset,
							includePrimaryModel: true,
						}),
						staleTime: 0,
					});
					tedis.push(...page.data);
					if (!page.pagination.hasMore) return tedis;
				}
			};
			const [accepted, proposed, tedis] = await Promise.all([
				readWork("accepted"),
				readWork("proposed"),
				readTedis(),
				chatCatalog.refetch({ throwOnError: true }),
				healthQuery.refetch({ throwOnError: true }),
				policyQuery.refetch({ throwOnError: true }),
			]);
			return { id, work: [...accepted, ...proposed], tedis };
		},
	});

	const save = useMutation({
		mutationFn: (input: CodingModelPolicySave) =>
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
	const checkFor = (id: string) => {
		const scheduled = spendQuery.data?.checks?.find(
			(check) => check.providerId === id,
		);
		const manual = manualChecks[checkKey(id)];
		return manual && (!scheduled || manual.checkedAt > scheduled.checkedAt)
			? manual
			: scheduled;
	};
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
	const { saveKey, saveGateway, remove, refreshModels } =
		createCodingModelProviderMutations({
			policy,
			expectedRevision: current?.revision ?? 0,
			listed,
			providers,
			organizationId,
			secrets,
			savePolicy: save.mutateAsync,
			refreshSecrets,
		});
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
			.then(async (result) => {
				// The server keeps the result; show it from there, with its time.
				await spendQuery.refetch();
				setTest({ id, running: false, result });
			})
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
			planBlock: local ? null : chatPlanBlockReason(plan.data),
			policy,
			current,
			policyQuery,
			healthQuery,
			chatCatalog,
			catalogQuery,
			catalogModels,
			canEdit,
			organizationId,
			canImport,
			offerChatDefault,
			testedModel,
			closeChatDefaultOffer: () => setOfferChatDefault(false),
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
			saveKey: async (...args: Parameters<typeof saveKey>) => {
				const saved = await saveKey(...args);
				if (saved.ok && saved.id) {
					recordPassed(saved.id);
					setTestedModel(saved.model ?? null);
				}
				return saved;
			},
			saveGateway: async (...args: Parameters<typeof saveGateway>) => {
				const saved = await saveGateway(...args);
				if (saved.test.call.ok) {
					recordPassed(saved.id);
					setTestedModel(saved.test.call.model);
				}
				return saved;
			},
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
