import {
	CmsGenerationInputSchema,
	type CmsGenerationInput,
	type CmsGenerationResult,
} from "@tedix/api-contract/schemas/cms-generation";
import { gatewayExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { coreDb } from "@tedix/db/core-store/scope";
import { getCmsTemplateOwner } from "@tedix/db/queries/cms-control-plane/deployment";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { guardedFetch } from "@tedix/ssrf-guard";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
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

// Image replies carry the picture as inline base64; text replies are one JSON
// document. Anything larger is refused before it is buffered whole.
const MAX_GATEWAY_RESPONSE_BYTES = {
	image: 20 * 1024 * 1024,
	text: 2 * 1024 * 1024,
} as const;

export async function generateCmsModel(
	env: Parameters<typeof authorizeRuntimeInference>[0]["env"],
	raw: CmsGenerationInput,
): Promise<CmsGenerationResult> {
	const input = CmsGenerationInputSchema.parse(raw);
	const db = coreDb(env);
	const site = await getCmsTemplateOwner(db, input.orgSlug);
	if (!site) throw new Error("CMS generation requires an active site owner");
	const { organizationId } = site;
	const policy = await getOrganizationRunnerPolicy(db, organizationId);
	const providers = effectiveProviders(policy);
	const requested =
		input.modality === "text" ? policy?.backgroundModelRef : input.model;
	if (!requested)
		throw new Error(
			input.modality === "text"
				? "Choose a background model on an organization gateway in Settings > Providers."
				: "Choose an image model on an organization gateway in the site defaults or in the image request.",
		);
	const pinned = requested.startsWith("gateway/");
	const refs = pinned
		? [requested]
		: orderedProviders(providers, policy?.sourceOrder).flatMap(([id]) => [
				`${id}/${requested}`,
				`${id}/google/${requested}`,
			]);
	const route = refs
		.map((ref) => ({ ref, gateway: gatewayForModelRef(providers, ref) }))
		.find(
			({ gateway }) =>
				gateway && !gateway.provider.models[gateway.model]?.hidden,
		);
	if (!route?.gateway) {
		throw new Error(
			`CMS ${input.modality} generation could not find ${requested} on an enabled organization gateway in Settings > Providers.`,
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
			"CMS generation prompt exceeds the configured model limits",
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
			runId: input.modality === "image" ? input.jobId : undefined,
			estimatedInputTokens,
			estimatedOutputTokens: output,
			idempotencyKey: `cms-${input.modality}:${crypto.randomUUID()}`,
			metadata: { residencyModality: input.modality },
		},
	});
	if (!admitted.allowed)
		throw new Error(`${admitted.code}: ${admitted.message}`);
	if (!admitted.tenantPaid || !admitted.providerApiKey || !admitted.executionId)
		throw new Error("CMS generation requires an admitted organization gateway");
	if (!admitted.sendBefore || Date.parse(admitted.sendBefore) <= Date.now())
		throw new Error("CMS model admission expired before dispatch");
	const headers = new Headers(admitted.providerHeaders);
	headers.set("authorization", `Bearer ${admitted.providerApiKey}`);
	headers.set("content-type", "application/json");

	const occurredAt = new Date().toISOString();
	const started = performance.now();
	let response: Response | undefined;
	let payload: GatewayResponse | undefined;
	const signal = AbortSignal.timeout(90_000);
	try {
		response = await guardedFetch(
			`${baseUrl}/chat/completions`,
			{ method: "POST", headers, body, signal },
			{ maxRedirects: 0 },
		).catch(() => {
			throw new Error("The organization gateway request failed");
		});
		if (!response.ok)
			throw new Error(
				`The organization gateway returned HTTP ${response.status}`,
			);
		const bytes = await readBytesCapped(
			response,
			MAX_GATEWAY_RESPONSE_BYTES[input.modality],
			signal,
		).catch(() => {
			throw new Error("The organization gateway returned an invalid response");
		});
		if (!bytes)
			throw new Error("The organization gateway response is too large");
		try {
			payload = JSON.parse(new TextDecoder().decode(bytes)) as GatewayResponse;
		} catch {
			throw new Error("The organization gateway returned an invalid response");
		}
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
			console.error("CMS generation usage could not be recorded", {
				executionId: admitted.executionId,
			});
		});
	}
}
