import type {
	OrganizationRunnerPolicy,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import { RunnerProviderApiKeySchema } from "@tedix/api-contract/schemas/runner-providers";
import {
	addCustomModel,
	gatewayProviderId,
	providerKeyId,
	providerKeyInstanceSecretName,
	setProviderKey,
} from "@tedix/api-contract/utils/runner-providers";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { osApi } from "@/lib/api";
import type {
	ProviderKeySettings,
	ProviderKeyTest,
} from "./coding-model-add-dialog";
import type { GatewaySettings, GatewayTest } from "./provider-gateway-types";
import { describeProviderTest } from "@/lib/runner-policy-diff";
import {
	addListedProviderModels,
	gatewayHeaderSecretName,
	gatewaySecretName,
	gatewaySecretRef,
	removeProvider,
	setGatewayProvider,
} from "@/lib/runner-policy-provider-edits";
import { providerSecret } from "./coding-models-shared";

export type CodingModelPolicySave = {
	previous: OrganizationRunnerPolicy;
	policy: OrganizationRunnerPolicy;
	expectedRevision?: number;
	reason?: string;
};

export function createCodingModelProviderMutations({
	policy,
	expectedRevision,
	listed,
	providers,
	organizationId,
	secrets,
	savePolicy,
	refreshSecrets,
}: {
	policy: OrganizationRunnerPolicy;
	expectedRevision: number;
	listed: RunnerProviders;
	providers: RunnerProviders;
	organizationId: string | undefined;
	secrets: ReadonlyArray<{ id: string; name: string }>;
	savePolicy: (input: CodingModelPolicySave) => Promise<unknown>;
	refreshSecrets: () => Promise<void>;
}) {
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
			await savePolicy({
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
			await savePolicy({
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
		await savePolicy({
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
		await savePolicy({
			previous: policy,
			policy: next,
			expectedRevision,
		});
		const addedMessage = `Added ${added.length} ${added.length === 1 ? "model" : "models"}, hidden until you turn them on.`;
		return leftOut ? `${addedMessage} ${limitMessage}` : addedMessage;
	};
	return { saveKey, saveGateway, remove, refreshModels };
}
