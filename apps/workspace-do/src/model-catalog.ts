import {
	localModelConfig,
	localModelRef,
} from "@tedix/api-contract/schemas/local-model";
import {
	findCatalogEntry,
	type ModelCatalogEntry,
	offeredInChat,
	type WorkspaceChatModelChoice,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	servesBackgroundModel,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import {
	azureGatewayConfigured,
	azureGatewayRouteConfigured,
} from "./model-azure";
import { bedrockGatewayRoute } from "@tedix/workers-ai/bedrock";
import { configured, type WorkspaceModelEnv } from "./model-support";
import { ownKeyWorkersAiEntry, workersAiModels } from "./model-workers-ai";

export type WorkspaceModelChoice = WorkspaceChatModelChoice;

/** Models this deployment can execute; labels name only where they run. */
export function configuredWorkspaceModels(
	env: WorkspaceModelEnv,
): WorkspaceModelChoice[] {
	const models: WorkspaceModelChoice[] = [];
	for (const id of localModelConfig(env)?.ids ?? [])
		models.push({ id: localModelRef(id), label: `On this computer: ${id}` });
	if (azureGatewayConfigured(env)) {
		const deployment = configured(env.AZURE_CHAT_DEPLOYMENT)!;
		models.push({
			id: `azure-openai/${deployment}`,
			label: `Azure deployment: ${deployment}`,
		});
	}
	for (const id of workersAiModels(env))
		models.push({ id, label: `Workers AI: ${id}` });
	return models;
}

/**
 * The model of a turn that names none: the first one offered, or for a turn a
 * picked tedi answers the administrator's default for a person's chat, when
 * this deployment offers it. `chatDefaultRef` is a catalog ref.
 */
export function defaultWorkspaceModelId(
	offered: readonly WorkspaceModelChoice[],
	chatDefaultRef: string | undefined,
): string | undefined {
	const preferred = chatDefaultRef
		? offered.find(
				({ id }) =>
					id === chatDefaultRef || `workers-ai/${id}` === chatDefaultRef,
			)
		: undefined;
	return (preferred ?? offered[0])?.id;
}

/** Credits-off chats use the sender's runner only when they picked no model. */
export function usesMemberRunnerForWorkspaceTurn(
	creditsOff: boolean,
	explicitModelPick: boolean,
): boolean {
	return creditsOff && !explicitModelPick;
}

/**
 * What the workspace chat offers: the administrator's published catalog, in
 * its order and with its names, limited to entries this deployment can run.
 * Every Azure entry is offered when the Azure gateway route is configured: an
 * entry names its own deployment, on the organization's own Azure key when it
 * has one and otherwise on Tedix's resource.
 */
export function catalogWorkspaceModels(
	env: WorkspaceModelEnv,
	entries: readonly ModelCatalogEntry[],
): WorkspaceModelChoice[] {
	const runnable = new Set(configuredWorkspaceModels(env).map(({ id }) => id));
	const models: WorkspaceModelChoice[] = [];
	for (const entry of entries) {
		if (!offeredInChat(entry)) continue;
		const id = runnableWorkspaceModelId(env, entry, runnable);
		if (id) {
			models.push({
				id,
				label: entry.label,
				...(entry.payer ? { payer: entry.payer } : {}),
				...(entry.reasoningEfforts?.length
					? { reasoningEfforts: entry.reasoningEfforts }
					: {}),
			});
		}
	}
	return models;
}

/** The id `createWorkspaceModel` runs a catalog entry by; null when this deployment cannot. */
function runnableWorkspaceModelId(
	env: WorkspaceModelEnv,
	entry: ModelCatalogEntry,
	runnable: ReadonlySet<string>,
): string | null {
	const vendor =
		entry.provider === "anthropic" ||
		entry.provider === "openai" ||
		entry.provider === "google";
	const id =
		entry.provider === "workers-ai"
			? entry.modelId
			: entry.provider === "azure-openai" ||
				  entry.provider === "local-openai" ||
				  entry.provider === "gateway" ||
				  entry.provider === "aws-bedrock" ||
				  vendor
				? entry.ref
				: null;
	if (!id) return null;
	const runs =
		entry.provider === "azure-openai"
			? entry.payer === "tenant" || azureGatewayRouteConfigured(env)
			: vendor
				? true
				: entry.provider === "aws-bedrock"
					? entry.payer === "tenant" ||
						Boolean(bedrockGatewayRoute(env, entry.modelId, "admission"))
					: entry.provider === "gateway"
						? Boolean(entry.gatewayBaseUrl)
						: runnable.has(id) || ownKeyWorkersAiEntry(entry);
	return runs ? id : null;
}

/** The model the organization chose for background calls, such as naming a chat. */
export interface BackgroundModelRoute {
	/** Catalog ref of the chosen model. */
	ref: string;
	/** The id `createWorkspaceModel` runs it by. */
	modelId: string;
	gatewayBaseUrl?: string;
	/** The organization's own Workers AI key pays it; see {@link ownKeyWorkersAiEntry}. */
	ownKey?: boolean;
}

/**
 * The organization's background model, never the turn's: the runner policy's
 * `backgroundModelRef`, or the platform's background default when it chose
 * none. Null when that model is not in the organization's catalog, its
 * provider may not serve background calls (Tedix-paid with Tedix credits
 * off, or a vendor without the organization's key), or this deployment
 * cannot run it. A null route skips the call; it never falls back to the
 * turn's model or to another provider. Admission still checks residency and
 * spend on every call.
 */
export function backgroundWorkspaceModel(
	env: WorkspaceModelEnv,
	catalog: ModelCatalogConfig,
	policy: OrganizationRunnerPolicy | undefined,
): BackgroundModelRoute | null {
	const ref =
		policy?.backgroundModelRef ?? catalog.defaults?.kernelRouteModelRef;
	if (!ref) return null;
	const entries = organizationModelCatalog(
		catalog,
		effectiveProviders(policy),
		policy,
	).entries;
	const entry = findCatalogEntry(ref, entries);
	if (!entry || !servesBackgroundModel(policy, entry.provider)) return null;
	const modelId = runnableWorkspaceModelId(
		env,
		entry,
		new Set(configuredWorkspaceModels(env).map(({ id }) => id)),
	);
	if (!modelId) return null;
	return {
		ref,
		modelId,
		...(entry.gatewayBaseUrl ? { gatewayBaseUrl: entry.gatewayBaseUrl } : {}),
		...(ownKeyWorkersAiEntry(entry) ? { ownKey: true } : {}),
	};
}
