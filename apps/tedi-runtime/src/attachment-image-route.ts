import {
	parseModelRef,
	resolveModelImageInput,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type {
	DataResidencyPolicy,
	ResidencyProvider,
} from "@tedix/api-contract/schemas/data-residency";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { AzureChatEnv } from "./llm";
import { selectChatModelRef } from "./turn-model-selection";

/** What an organization's model admission says about image input. */
export interface AttachmentImageFacts {
	catalog: ModelCatalogConfig;
	/** Null for an unrestricted organization. */
	residency: {
		mode: DataResidencyPolicy["mode"];
		providers: ResidencyProvider[];
	} | null;
}

/** Read the organization's catalog and, in EU mode, its residency providers. */
export async function loadAttachmentImageFacts(
	env: CoreStoreEnv,
	organizationId: string,
): Promise<AttachmentImageFacts> {
	const [{ withCoreStore, coreDb }, catalogQueries, residencyQueries] =
		await Promise.all([
			import("@tedix/db/core-store/scope"),
			import("@tedix/db/queries/model-catalog"),
			import("@tedix/db/queries/data-residency"),
		]);
	return withCoreStore(env, async () => {
		const db = coreDb(env);
		const [catalog, policy] = await Promise.all([
			catalogQueries.getModelCatalogConfig(db, organizationId),
			residencyQueries.getOrganizationResidencyPolicy(db, organizationId),
		]);
		if (!policy || policy.mode === "unrestricted")
			return { catalog, residency: null };
		return {
			catalog,
			residency: {
				mode: policy.mode as DataResidencyPolicy["mode"],
				providers: await residencyQueries.listResidencyProviders(db),
			},
		};
	});
}

/**
 * The model ref an image attachment may go to, or null when the turn's model
 * must get the attachment note instead. The model is the one the turn runs on
 * (turn model, else the tedi's surface model, else the catalog default); its
 * catalog entry must declare image input, and an EU organization must have a
 * current EU provider admitting images on that exact Azure deployment.
 * Admission checks the request again when it is sent.
 */
export function attachmentImageModelRef(input: {
	env: AzureChatEnv;
	modelRef: string | null | undefined;
	facts: AttachmentImageFacts;
	now: number;
}): string | null {
	let ref: string;
	try {
		ref = selectChatModelRef(
			input.env,
			input.modelRef ? { modelRef: input.modelRef } : null,
			null,
			input.facts.catalog,
		);
	} catch {
		return null;
	}
	if (resolveModelImageInput(ref, input.facts.catalog.entries) !== "supported")
		return null;
	const residency = input.facts.residency;
	if (!residency || residency.mode === "unrestricted") return ref;
	const parsed = parseModelRef(ref);
	if (parsed?.provider !== "azure-openai") return null;
	const admitted = residency.providers.some(
		(member) =>
			member.enabled &&
			member.jurisdiction === "eu" &&
			Date.parse(member.expiresAt) > input.now &&
			member.modalities.includes("image") &&
			member.execution.provider === "azure-openai" &&
			member.execution.requestModel === parsed.modelId &&
			!member.execution.autoRouting,
	);
	return admitted ? ref : null;
}
