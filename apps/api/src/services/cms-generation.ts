import {
	CmsGenerationInputSchema,
	type CmsGenerationInput,
	type CmsGenerationResult,
} from "@tedix/api-contract/schemas/cms-generation";
import { gatewayExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	effectiveProviders,
	gatewayForModelRef,
	orderedProviders,
} from "@tedix/api-contract/utils/runner-providers";
import { coreDb } from "@tedix/db/core-store/scope";
import { getCmsTemplateOwner } from "@tedix/db/queries/cms-control-plane";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { guardedFetch } from "@tedix/ssrf-guard";
import { resolveBillingSettlementMode } from "../lib/billing-settlement-mode";
import { recordGatewayUsage } from "./gateway-usage";
import { authorizeRuntimeInference } from "./runtime-entitlement-admission";
import { chatCompletionUsage } from "./tenant-paid-usage";

type GatewayResponse = {
	choices?: Array<{
		message?: {
			content?: string;
			images?: Array<{ image_url?: { url?: string } }>;
		};
	}>;
};

/** Gateway model names that make pictures, such as a Gemini "flash-image" model. */
const IMAGE_MODEL_NAME = /(^|[-/_.])image([-/_.]|$)/i;

type InferenceEnv = Parameters<typeof authorizeRuntimeInference>[0]["env"];

/** A text or image request for the organization's own gateways. */
export type GatewayGeneration =
	| { modality: "text"; system: string; prompt: string }
	| {
			modality: "image";
			prompt: string;
			aspectRatio: string;
			/**
			 * Model names or pinned `gateway/...` refs, tried in order. Empty
			 * means any image model the organization lists on a gateway.
			 */
			models: string[];
			runId?: string;
	  };

export async function generateCmsModel(
	env: InferenceEnv,
	raw: CmsGenerationInput,
): Promise<CmsGenerationResult> {
	const input = CmsGenerationInputSchema.parse(raw);
	const site = await getCmsTemplateOwner(coreDb(env), input.orgSlug);
	if (!site) throw new Error("CMS generation requires an active site owner");
	if (input.modality === "image" && !input.model)
		throw new Error(
			"Choose an image model on an organization gateway in the site defaults or in the image request.",
		);
	return generateOnOrganizationGateway(
		env,
		site.organizationId,
		input.modality === "text"
			? input
			: {
					modality: "image",
					prompt: input.prompt,
					aspectRatio: input.aspectRatio,
					models: input.model ? [input.model] : [],
					runId: input.jobId,
				},
		"CMS",
	);
}

/**
 * Generate on one of the organization's own gateways, admitted and metered
 * like any tenant-paid call. Text uses the background model; an image uses the
 * first requested model an enabled gateway offers.
 */
export async function generateOnOrganizationGateway(
	env: InferenceEnv,
	organizationId: string,
	input: GatewayGeneration,
	surface: string,
): Promise<CmsGenerationResult> {
	const db = coreDb(env);
	const policy = await getOrganizationRunnerPolicy(db, organizationId);
	const providers = effectiveProviders(policy);
	const requested =
		input.modality === "text"
			? policy?.backgroundModelRef
				? [policy.backgroundModelRef]
				: []
			: input.models;
	if (!requested.length && input.modality === "text")
		throw new Error(
			"Choose a background model on an organization gateway in Settings > Providers.",
		);
	const gateways = orderedProviders(providers, policy?.sourceOrder);
	const refs = requested.length
		? requested.flatMap((name) =>
				name.startsWith("gateway/")
					? [name]
					: gateways.flatMap(([id]) => [
							`${id}/${name}`,
							`${id}/google/${name}`,
						]),
			)
		: // The organization's own list says which of its models make pictures.
			gateways.flatMap(([id, provider]) =>
				Object.keys(provider.models)
					.filter((name) => IMAGE_MODEL_NAME.test(name))
					.map((name) => `${id}/${name}`),
			);
	const route = refs
		.map((ref) => ({ ref, gateway: gatewayForModelRef(providers, ref) }))
		.find(
			({ gateway }) =>
				gateway && !gateway.provider.models[gateway.model]?.hidden,
		);
	if (!route?.gateway) {
		throw new Error(
			requested.length
				? `${surface} ${input.modality} generation could not find ${requested.join(" or ")} on an enabled organization gateway in Settings > Providers.`
				: `${surface} generation found no image model on an enabled organization gateway. Add one whose name contains "image" in Settings > Providers.`,
		);
	}
	const { id, model, baseUrl, provider } = route.gateway;
	const endpoint = new URL(baseUrl);
	if (
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash
	)
		throw new Error(
			"The organization gateway URL must omit credentials, query parameters and fragments",
		);
	const identity = gatewayExecutionIdentity({ ref: route.ref, model, baseUrl });
	const messages = [
		...(input.modality === "text"
			? [{ role: "system", content: input.system }]
			: []),
		{ role: "user", content: input.prompt },
	];
	// Estimate from the serialized messages before sending. Keep both the model's
	// per-request input cap and space for completion in its context window.
	const estimatedInputTokens = Math.ceil(
		new TextEncoder().encode(JSON.stringify(messages)).length / 3,
	);
	const limit = provider.models[model]?.limit;
	const output = Math.min(
		input.modality === "text" ? 16_000 : 4_096,
		limit?.output ?? Infinity,
		(limit?.context ?? Infinity) - estimatedInputTokens,
	);
	if (estimatedInputTokens > (limit?.input ?? Infinity) || output < 1)
		throw new Error(
			`${surface} generation prompt exceeds the configured model limits`,
		);

	const body = JSON.stringify({
		model,
		messages,
		max_tokens: output,
		...(input.modality === "text"
			? { response_format: { type: "json_object" } }
			: {
					modalities: ["image", "text"],
					image_config: { aspect_ratio: input.aspectRatio },
				}),
	});
	const admitted = await authorizeRuntimeInference({
		db,
		env,
		plane: "organization_kernel",
		providerSource: {
			id,
			modelRef: route.ref,
			kind: "gateway",
			afterTenant: false,
			gatewayBaseUrl: baseUrl,
		},
		request: {
			organizationId,
			settlementMode: resolveBillingSettlementMode(env),
			source: "kernel",
			workItemId: null,
			execution: identity,
			runId: input.modality === "image" ? input.runId : undefined,
			estimatedInputTokens,
			estimatedOutputTokens: output,
			idempotencyKey: `${surface.toLowerCase()}-${input.modality}:${crypto.randomUUID()}`,
			metadata: { residencyModality: input.modality },
		},
	});
	if (!admitted.allowed)
		throw new Error(`${admitted.code}: ${admitted.message}`);
	if (!admitted.tenantPaid || !admitted.providerApiKey || !admitted.executionId)
		throw new Error(
			`${surface} generation requires an admitted organization gateway`,
		);
	if (!admitted.sendBefore || Date.parse(admitted.sendBefore) <= Date.now())
		throw new Error(`${surface} model admission expired before dispatch`);
	const headers = new Headers(admitted.providerHeaders);
	headers.set("authorization", `Bearer ${admitted.providerApiKey}`);
	headers.set("content-type", "application/json");

	const occurredAt = new Date().toISOString();
	const started = performance.now();
	let response: Response | undefined;
	let payload: GatewayResponse | undefined;
	try {
		response = await guardedFetch(
			`${baseUrl}/chat/completions`,
			{ method: "POST", headers, body, signal: AbortSignal.timeout(90_000) },
			{ maxRedirects: 0 },
		).catch(() => {
			throw new Error("The organization gateway request failed");
		});
		if (!response.ok)
			throw new Error(
				`The organization gateway returned HTTP ${response.status}`,
			);
		payload = await response.json<GatewayResponse>().catch(() => {
			throw new Error("The organization gateway returned an invalid response");
		});
		const message = payload.choices?.[0]?.message;
		if (input.modality === "text") {
			if (typeof message?.content !== "string" || !message.content)
				throw new Error("The organization gateway returned no text");
			return { modality: "text", model, text: message.content };
		}
		const imageUrl = message?.images?.[0]?.image_url?.url;
		const image =
			typeof imageUrl === "string" &&
			imageUrl.match(
				/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/,
			);
		if (!image || !image[1] || !image[2])
			throw new Error(
				"The organization gateway returned no supported inline image",
			);
		return {
			modality: "image",
			model,
			mimeType: image[1],
			dataBase64: image[2],
		};
	} finally {
		await recordGatewayUsage(
			env,
			{
				organizationId,
				executionId: admitted.executionId,
				occurredAt,
				callDurationMs: performance.now() - started,
				success: response?.ok === true,
				usage: chatCompletionUsage(payload),
			},
			{ cmsModality: input.modality },
		).catch(() => {
			console.error(`${surface} generation usage could not be recorded`, {
				executionId: admitted.executionId,
			});
		});
	}
}
