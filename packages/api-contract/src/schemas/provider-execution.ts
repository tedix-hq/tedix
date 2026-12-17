import * as z from "zod";
import { localModelUrl } from "./local-model";

const identifier = z.string().min(1).max(300);
const bedrockRegion = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
/** A Bedrock model or inference profile id, e.g. `us.amazon.nova-micro-v1:0`. */
const bedrockModel =
	/^(?:(?:us|eu|apac|global)\.)?[a-z0-9-]+\.[a-z0-9][a-z0-9.-]*(?::\d+)?$/;

export function bedrockDeploymentScope(
	account: string,
	region: string,
	model: string,
): string {
	return JSON.stringify(["aws-bedrock", account, region, model]);
}

export function bedrockExecutionIdentity(
	input: {
		account: string;
		region: string;
		model: string;
	} & (
		| { transportKind: "direct" }
		| {
				transportKind: "binding" | "https";
				gatewayAccountId: string;
				gatewayId: string;
		  }
	),
): ProviderExecutionIdentity {
	const mantle = input.model.startsWith("anthropic.");
	return ProviderExecutionIdentitySchema.parse({
		provider: "aws-bedrock",
		requestModel: input.model,
		gatewayAccountId:
			input.transportKind === "direct" ? null : input.gatewayAccountId,
		gatewayId: input.transportKind === "direct" ? null : input.gatewayId,
		transportKind: {
			binding: "gateway-binding",
			https: "gateway-https",
			direct: "direct-https",
		}[input.transportKind],
		apiKind: mantle ? "bedrock-messages" : "bedrock-converse",
		providerResource: input.account,
		providerOrigin: mantle
			? `https://bedrock-mantle.${input.region}.api.aws`
			: `https://bedrock-runtime.${input.region}.amazonaws.com`,
		deployment: input.model,
	});
}

export function bedrockExecutionRegion(
	identity: Pick<ProviderExecutionIdentity, "providerOrigin">,
): string {
	return (
		/^https:\/\/bedrock-(?:mantle|runtime)\.([a-z0-9-]+)\./.exec(
			identity.providerOrigin ?? "",
		)?.[1] ?? ""
	);
}

export function normalizeBedrockModel(model: string): string {
	return model.replace(/^aws-bedrock\//, "");
}
/** Exact deployment-owned native Auto Router candidate header representation. */
const autoEntry = z
	.string()
	.regex(/^[a-zA-Z0-9@][a-zA-Z0-9@/_.:-]*$/)
	.refine((value) => value === value.trim());
export const AutoRoutingIdentitySchema = z
	.strictObject({
		version: z.literal(1),
		modality: z.enum(["text", "image"]),
		mode: z.enum(["unrestricted", "restricted"]),
		allowedProviders: z.array(autoEntry).min(1).nullable(),
		allowedModels: z.array(autoEntry).min(1).nullable(),
	})
	.superRefine((r, ctx) => {
		if (
			(r.mode === "unrestricted") !==
				(r.allowedProviders === null && r.allowedModels === null) ||
			(r.modality === "image" && r.allowedModels === null)
		)
			ctx.addIssue({
				code: "custom",
				message: "Inconsistent Auto routing restrictions",
			});
	});
export type AutoRoutingIdentity = z.infer<typeof AutoRoutingIdentitySchema>;
/** Parse, clone and freeze every nested routing member before any admission await. */
export function freezeProviderExecutionIdentity(
	value: unknown,
): Readonly<ProviderExecutionIdentity> {
	const identity = ProviderExecutionIdentitySchema.parse(value);
	if (identity.autoRouting) {
		Object.freeze(identity.autoRouting.allowedProviders);
		Object.freeze(identity.autoRouting.allowedModels);
		Object.freeze(identity.autoRouting);
	}
	return Object.freeze(identity);
}
export const ProviderExecutionIdentitySchema = z
	.strictObject({
		provider: z.enum([
			"azure-openai",
			"aws-bedrock",
			"workers-ai",
			"typesafe",
			"tenant",
			"local-openai",
			"anthropic",
			"openai",
			"google-ai-studio",
		]),
		requestModel: identifier,
		autoRouting: AutoRoutingIdentitySchema.optional(),
		gatewayAccountId: identifier
			.nullable()
			.describe(
				"Null for direct TypeSafe requests, which do not pass through a Cloudflare account.",
			),
		gatewayId: identifier
			.nullable()
			.describe("Null for direct TypeSafe or Workers AI requests."),
		transportKind: z.enum([
			"gateway-https",
			"gateway-binding",
			"workers-ai-binding",
			"cloudflare-ai-https",
			"direct-https",
			"loopback",
		]),
		apiKind: z.enum([
			"azure-chat",
			"azure-responses",
			"bedrock-messages",
			"bedrock-converse",
			"workers-ai-chat",
			"typesafe-systemone",
			"tenant-chat",
			"local-openai-chat",
			"anthropic-messages",
			"openai-responses",
			"google-generate-content",
		]),
		providerResource: identifier
			.nullable()
			.describe("Null for Workers AI; Azure records the native resource name."),
		providerOrigin: z
			.url()
			.nullable()
			.describe(
				"Null for Workers AI; Azure records the exact provider resource origin.",
			),
		deployment: identifier
			.nullable()
			.describe(
				"Null for Workers AI; Azure requires the exact deployment used by the request.",
			),
	})
	.superRefine((value, ctx) => {
		if (
			value.autoRouting &&
			!(
				value.provider === "workers-ai" &&
				value.requestModel === "cloudflare/auto" &&
				value.transportKind === "gateway-https"
			)
		)
			ctx.addIssue({
				code: "custom",
				message: "Auto routing belongs only to native Auto identity",
			});
		if (
			value.transportKind !== "direct-https" &&
			value.transportKind !== "loopback" &&
			(!value.gatewayAccountId ||
				(!value.gatewayId && value.transportKind !== "workers-ai-binding"))
		)
			ctx.addIssue({
				code: "custom",
				message:
					"Cloudflare execution requires an account and, for gateway routes, a gateway",
			});
		if (value.provider === "azure-openai") {
			if (
				!value.providerResource ||
				!/^[a-z0-9-]+$/i.test(value.providerResource) ||
				value.providerOrigin !==
					`https://${value.providerResource.toLowerCase()}.openai.azure.com` ||
				value.deployment !== value.requestModel ||
				!(["azure-chat", "azure-responses"] as string[]).includes(
					value.apiKind,
				) ||
				!(
					["gateway-https", "gateway-binding", "direct-https"] as string[]
				).includes(value.transportKind) ||
				(value.transportKind === "direct-https" &&
					(value.gatewayAccountId !== null || value.gatewayId !== null))
			)
				ctx.addIssue({
					code: "custom",
					message: "Azure execution requires its exact resource and deployment",
				});
		} else if (value.provider === "aws-bedrock") {
			const region = bedrockExecutionRegion(value);
			const mantle = value.requestModel.startsWith("anthropic.");
			const origin = mantle
				? `https://bedrock-mantle.${region}.api.aws`
				: `https://bedrock-runtime.${region}.amazonaws.com`;
			if (
				!/^\d{12}$/.test(value.providerResource ?? "") ||
				!bedrockRegion.test(region) ||
				value.providerOrigin !== origin ||
				!bedrockModel.test(value.requestModel) ||
				value.deployment !== value.requestModel ||
				value.apiKind !== (mantle ? "bedrock-messages" : "bedrock-converse") ||
				(value.transportKind === "direct-https"
					? value.gatewayAccountId !== null || value.gatewayId !== null
					: !["gateway-https", "gateway-binding"].includes(value.transportKind))
			)
				ctx.addIssue({
					code: "custom",
					message:
						"Bedrock execution requires its exact AWS account, region, and model",
				});
		} else if (value.provider === "typesafe") {
			const direct = value.transportKind === "direct-https";
			if (
				value.requestModel !== (direct ? "jev-1.13.0" : "typesafe/jev") ||
				value.apiKind !== "typesafe-systemone" ||
				(!direct && value.transportKind !== "cloudflare-ai-https") ||
				value.providerResource !== null ||
				value.deployment !== null ||
				(direct
					? value.providerOrigin !== "https://api.typesafe.ai" ||
						value.gatewayAccountId !== null ||
						value.gatewayId !== null
					: value.providerOrigin !== null)
			)
				ctx.addIssue({
					code: "custom",
					message: "TypeSafe execution requires its exact native endpoint",
				});
		} else if (value.provider === "tenant") {
			// An organization model route: direct HTTPS to the org's own gateway.
			// `providerOrigin` is the route's declared origin; `deployment` is the
			// upstream model id the org policy maps `requestModel` to.
			let originOk = false;
			try {
				const url = new URL(value.providerOrigin ?? "");
				originOk = url.protocol === "https:" && !url.username && !url.password;
			} catch {
				originOk = false;
			}
			if (
				value.transportKind !== "direct-https" ||
				value.apiKind !== "tenant-chat" ||
				value.gatewayAccountId !== null ||
				value.gatewayId !== null ||
				value.providerResource !== null ||
				!originOk ||
				!value.deployment
			)
				ctx.addIssue({
					code: "custom",
					message:
						"Tenant route execution requires its declared https origin and mapped model",
				});
		} else if (
			value.provider === "anthropic" ||
			value.provider === "openai" ||
			value.provider === "google-ai-studio"
		) {
			// Only an organization's own key pays these (Settings > Providers).
			if (
				value.providerResource !== null ||
				value.providerOrigin !== VENDOR_KEY_ORIGINS[value.provider] ||
				value.deployment !== value.requestModel ||
				value.apiKind !== VENDOR_KEY_API_KINDS[value.provider] ||
				(value.transportKind === "direct-https"
					? value.gatewayAccountId !== null || value.gatewayId !== null
					: !["gateway-https", "gateway-binding"].includes(value.transportKind))
			)
				ctx.addIssue({
					code: "custom",
					message: `${value.provider} execution requires its vendor endpoint and model`,
				});
		} else if (value.provider === "local-openai") {
			const origin = localModelUrl(value.providerOrigin ?? undefined);
			if (
				!origin ||
				origin.origin !== value.providerOrigin ||
				value.transportKind !== "loopback" ||
				value.apiKind !== "local-openai-chat" ||
				value.gatewayAccountId !== null ||
				value.gatewayId !== null ||
				value.providerResource !== null ||
				value.deployment !== value.requestModel
			)
				ctx.addIssue({
					code: "custom",
					message:
						"Local OpenAI execution requires its loopback origin and model",
				});
		} else if (value.transportKind === "direct-https") {
			// A Workers AI call on an organization's own Cloudflare account.
			if (
				!/^[A-Za-z0-9]{1,64}$/.test(value.providerResource ?? "") ||
				value.providerOrigin !== WORKERS_AI_KEY_ORIGIN ||
				value.deployment !== null ||
				value.gatewayAccountId !== null ||
				value.gatewayId !== null ||
				value.apiKind !== "workers-ai-chat" ||
				!value.requestModel.startsWith("@cf/")
			)
				ctx.addIssue({
					code: "custom",
					message:
						"Workers AI key execution requires its Cloudflare account and model",
				});
		} else if (
			value.providerResource !== null ||
			value.providerOrigin !== null ||
			value.deployment !== null ||
			value.apiKind !== "workers-ai-chat" ||
			!(
				["gateway-https", "gateway-binding", "workers-ai-binding"] as string[]
			).includes(value.transportKind) ||
			(!value.requestModel.startsWith("@cf/") &&
				!(
					value.requestModel === "cloudflare/auto" &&
					value.transportKind === "gateway-https"
				))
		)
			ctx.addIssue({
				code: "custom",
				message: "Workers AI execution requires its exact account and model",
			});
	});
export type ProviderExecutionIdentity = z.infer<
	typeof ProviderExecutionIdentitySchema
>;

/**
 * `gateway/<name>` of a `gateway/<name>/<model>` ref, else null. A `tenant`
 * execution with such a request model is a call to the organization's own
 * gateway (Settings > Providers); its spend limit counts these calls.
 */
export function gatewayProviderOfRef(ref: string): string | null {
	return /^(gateway\/[a-z0-9][a-z0-9-]{0,39})\/./.exec(ref)?.[1] ?? null;
}

/**
 * A chat call to the organization's own AI gateway (a Cloudflare AI Gateway
 * or an OpenAI-compatible URL), sent straight to it with the organization's
 * key. `ref` is `gateway/<name>/<model>`; `model` is the gateway's model id.
 */
export function gatewayExecutionIdentity(input: {
	ref: string;
	baseUrl: string;
	model: string;
}): ProviderExecutionIdentity {
	return ProviderExecutionIdentitySchema.parse({
		provider: "tenant",
		requestModel: input.ref,
		gatewayAccountId: null,
		gatewayId: null,
		transportKind: "direct-https",
		apiKind: "tenant-chat",
		providerResource: null,
		providerOrigin: new URL(input.baseUrl).origin,
		deployment: input.model,
	});
}

/**
 * Upstream origins of the vendors only an organization's own key pays. The
 * Gemini API is named like AI Gateway's segment for it, `google-ai-studio`,
 * which is also the provider its gateway logs record.
 */
export const VENDOR_KEY_ORIGINS = {
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com",
	"google-ai-studio": "https://generativelanguage.googleapis.com",
} as const;
const VENDOR_KEY_API_KINDS = {
	anthropic: "anthropic-messages",
	openai: "openai-responses",
	"google-ai-studio": "google-generate-content",
} as const;
export type VendorKeyProvider = keyof typeof VENDOR_KEY_ORIGINS;

/** A chat call to Anthropic, OpenAI or the Gemini API on the organization's own key. */
export function vendorKeyExecutionIdentity(input: {
	provider: VendorKeyProvider;
	model: string;
	gateway?: { accountId: string; id: string; kind: "binding" | "https" };
}): ProviderExecutionIdentity {
	return ProviderExecutionIdentitySchema.parse({
		provider: input.provider,
		requestModel: input.model,
		gatewayAccountId: input.gateway?.accountId ?? null,
		gatewayId: input.gateway?.id ?? null,
		transportKind: input.gateway
			? input.gateway.kind === "binding"
				? "gateway-binding"
				: "gateway-https"
			: "direct-https",
		apiKind: VENDOR_KEY_API_KINDS[input.provider],
		providerResource: null,
		providerOrigin: VENDOR_KEY_ORIGINS[input.provider],
		deployment: input.model,
	});
}

/**
 * The Cloudflare account a Workers AI call names before admission when this
 * deployment has no Tedix account of its own. Admission replaces it with the
 * account of the organization's Workers AI key (Settings > Providers) and
 * refuses the call when there is none. Cloudflare account ids are hexadecimal,
 * so no real account answers to it.
 */
export const WORKERS_AI_ORGANIZATION_KEY_ACCOUNT = "-organization-key";

/** Cloudflare's API origin: an organization's own Workers AI key calls it directly. */
export const WORKERS_AI_KEY_ORIGIN = "https://api.cloudflare.com";

/**
 * A Workers AI chat call on an organization's own Cloudflare account and API
 * token. It cannot run through Tedix's AI Gateway, so it goes to Cloudflare
 * directly and its usage is reported after the call.
 */
export function workersAiKeyExecutionIdentity(input: {
	account: string;
	model: string;
}): ProviderExecutionIdentity {
	return ProviderExecutionIdentitySchema.parse({
		provider: "workers-ai",
		requestModel: input.model,
		gatewayAccountId: null,
		gatewayId: null,
		transportKind: "direct-https",
		apiKind: "workers-ai-chat",
		providerResource: input.account,
		providerOrigin: WORKERS_AI_KEY_ORIGIN,
		deployment: null,
	});
}

/** The chat completions URL of an own-key Workers AI execution. */
export function workersAiKeyChatUrl(
	identity: Pick<ProviderExecutionIdentity, "providerResource">,
): string {
	return `${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${identity.providerResource}/ai/v1/chat/completions`;
}

export function localModelExecutionIdentity(baseUrl: string, modelId: string) {
	return freezeProviderExecutionIdentity({
		provider: "local-openai",
		requestModel: modelId,
		gatewayAccountId: null,
		gatewayId: null,
		transportKind: "loopback",
		apiKind: "local-openai-chat",
		providerResource: null,
		providerOrigin: new URL(baseUrl).origin,
		deployment: modelId,
	});
}

export function providerDeploymentScope(
	identity: ProviderExecutionIdentity,
): string {
	if (
		identity.provider === "local-openai" ||
		identity.provider === "anthropic" ||
		identity.provider === "openai" ||
		identity.provider === "google-ai-studio"
	)
		return JSON.stringify([
			identity.provider,
			identity.providerOrigin,
			identity.deployment,
		]);
	if (identity.provider === "workers-ai" && identity.providerResource)
		return JSON.stringify(["workers-ai-key", identity.providerResource]);
	if (identity.provider === "aws-bedrock")
		return bedrockDeploymentScope(
			identity.providerResource!,
			bedrockExecutionRegion(identity),
			identity.requestModel,
		);
	return identity.provider === "azure-openai"
		? JSON.stringify([
				identity.provider,
				identity.gatewayAccountId,
				identity.gatewayId,
				identity.providerOrigin,
				identity.deployment,
			])
		: identity.provider === "typesafe" || identity.provider === "tenant"
			? JSON.stringify([
					identity.provider,
					identity.transportKind,
					identity.providerOrigin,
					identity.gatewayAccountId,
					identity.gatewayId,
				])
			: identity.requestModel === "cloudflare/auto"
				? JSON.stringify([
						"cloudflare-auto",
						identity.gatewayAccountId,
						identity.gatewayId,
						identity.requestModel,
					])
				: JSON.stringify([identity.provider, identity.gatewayAccountId]);
}

/**
 * The Workers AI receipt that prices an Auto Router call, or null.
 *
 * Auto Router admission happens before the router picks a model. Its price is
 * known only when the routing it was admitted under can land on exactly one
 * model; settlement prices by the routed model the Gateway reports, which must
 * be one the admitted routing allowed.
 */
export function autoRoutedPricingIdentity(
	identity: ProviderExecutionIdentity,
	routedModel?: string,
): { modelId: string; deploymentScope: string } | null {
	const allowed = identity.autoRouting?.allowedModels ?? null;
	if (identity.requestModel !== "cloudflare/auto" || !identity.autoRouting)
		return null;
	const modelId =
		routedModel === undefined
			? allowed?.length === 1
				? allowed[0]!
				: null
			: allowed === null || allowed.includes(routedModel)
				? routedModel
				: null;
	return modelId
		? {
				modelId,
				deploymentScope: JSON.stringify([
					"workers-ai",
					identity.gatewayAccountId,
				]),
			}
		: null;
}

/**
 * The Azure resource a call names before admission when Tedix has no Azure
 * resource of its own. Admission replaces it with the resource of the
 * organization's Azure key (Settings > Providers) and refuses the call when
 * there is none. Azure resource names cannot start with a hyphen, so no real
 * resource answers to it.
 */
export const AZURE_ORGANIZATION_KEY_RESOURCE = "-organization-key";

/** Admission replaces the placeholder with the selected Providers key's resource. */
export function azureDirectExecutionIdentity(
	model: string,
	apiKind: "azure-chat" | "azure-responses",
	resource = AZURE_ORGANIZATION_KEY_RESOURCE,
): ProviderExecutionIdentity {
	return ProviderExecutionIdentitySchema.parse({
		provider: "azure-openai",
		requestModel: model,
		gatewayAccountId: null,
		gatewayId: null,
		transportKind: "direct-https",
		apiKind,
		providerResource: resource,
		providerOrigin: `https://${resource}.openai.azure.com`,
		deployment: model,
	});
}

/** Parse the final trusted transport URL, never gateway custom metadata. */
export function azureExecutionIdentity(input: {
	url: string;
	model: string;
	accountId: string | undefined;
	gatewayId: string | undefined;
	transportKind: "binding" | "https";
}): ProviderExecutionIdentity {
	const url = new URL(input.url);
	input = {
		...input,
		accountId: input.accountId?.trim(),
		gatewayId: input.gatewayId?.trim(),
	};
	const prefix =
		input.transportKind === "binding"
			? `/ai-gateway/gateways/${input.gatewayId}/azure-openai/`
			: `/v1/${input.accountId}/${input.gatewayId}/azure-openai/`;
	if (
		url.hostname !==
			(input.transportKind === "binding"
				? "workers-binding.ai"
				: "gateway.ai.cloudflare.com") ||
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.hash ||
		!url.pathname.startsWith(prefix)
	)
		throw new Error("Invalid Azure execution URL");
	const tail = url.pathname.slice(prefix.length);
	const chat = /^([a-z0-9-]+)\/([^/%]+)\/chat\/completions$/i.exec(tail);
	const responses = /^([a-z0-9-]+)\/openai\/v1\/responses$/i.exec(tail);
	const resource = (chat?.[1] ?? responses?.[1])?.toLowerCase();
	if (
		!resource ||
		(chat && chat[2] !== input.model) ||
		(responses && url.search)
	)
		throw new Error("Azure execution model/path mismatch");
	return ProviderExecutionIdentitySchema.parse({
		provider: "azure-openai",
		requestModel: input.model,
		gatewayAccountId: input.accountId,
		gatewayId: input.gatewayId,
		transportKind:
			input.transportKind === "binding" ? "gateway-binding" : "gateway-https",
		apiKind: chat ? "azure-chat" : "azure-responses",
		providerResource: resource,
		providerOrigin: `https://${resource}.openai.azure.com`,
		deployment: input.model,
	});
}

/** Extract only the identity columns from a persisted execution row. */
export function readProviderExecutionIdentity(
	value: Omit<
		ProviderExecutionIdentity,
		| "providerResource"
		| "providerOrigin"
		| "deployment"
		| "gatewayAccountId"
		| "gatewayId"
	> &
		Partial<
			Pick<
				ProviderExecutionIdentity,
				| "providerResource"
				| "providerOrigin"
				| "deployment"
				| "gatewayAccountId"
				| "gatewayId"
			>
		> & { policy?: unknown; policyHash?: string | null },
): ProviderExecutionIdentity {
	const {
		provider,
		requestModel,
		gatewayAccountId,
		gatewayId,
		transportKind,
		apiKind,
		providerResource,
		providerOrigin,
		deployment,
	} = value;
	if (
		value.requestModel === "cloudflare/auto" &&
		value.policy == null &&
		!value.autoRouting
	)
		throw Error("Auto identity requires original routing evidence");
	const persisted =
		value.requestModel === "cloudflare/auto" && value.policy != null
			? AutoRouterExecutionPolicySchema.parse(value.policy)
			: null;
	if (persisted && !/^[a-f0-9]{64}$/.test(value.policyHash ?? ""))
		throw Error("Auto routing requires persisted policy hash");
	return ProviderExecutionIdentitySchema.parse({
		provider,
		requestModel,
		...(persisted
			? { autoRouting: persisted.routing }
			: value.autoRouting
				? { autoRouting: value.autoRouting }
				: {}),
		gatewayAccountId: gatewayAccountId ?? null,
		gatewayId: gatewayId ?? null,
		transportKind,
		apiKind,
		providerResource: providerResource ?? null,
		providerOrigin: providerOrigin ?? null,
		deployment: deployment ?? null,
	});
}

// Private asserted provenance. Parsing does not attest a Durable Object or authorize spending.
const originHash = z.string().regex(/^[a-f0-9]{64}$/);
const physicalId = originHash;
const nativeOwner = z.strictObject({
	orgId: identifier,
	tediId: identifier,
	objectId: physicalId,
});
const nativePath = z.array(
	z.strictObject({ className: identifier, name: z.string().min(1).max(512) }),
);
const acceptedNativeTurn = z.strictObject({
	owner: nativeOwner,
	runId: identifier,
	sessionKey: z.string().min(1).max(512),
	principalId: identifier,
	inputHash: originHash,
	requestHash: originHash,
	generation: z.number().int().positive().safe(),
});
const nativeRoot = z.strictObject({
	owner: nativeOwner,
	objectName: z.string().min(1).max(512),
	className: z.literal("AgentTediDO"),
	path: nativePath.length(0),
	generation: z.number().int().nonnegative().safe(),
});
const nativeSelected = z.strictObject({
	owner: nativeOwner,
	className: z.enum([
		"AgentTediDO",
		"ConversationFacet",
		"JudgeSessionFacet",
		"SynthesisSessionFacet",
	]),
	identityName: z.string().min(1).max(1024),
	facetName: z.string().min(1).max(512).nullable(),
	path: nativePath,
	generation: z.number().int().nonnegative().safe(),
});
const facetOperation = z.strictObject({
	parentRunId: identifier,
	operationId: identifier,
	sessionKey: z.string().min(1).max(512),
	parentGeneration: z.number().int().positive().safe(),
});
export const ProviderExecutionOriginSchema = z
	.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("accepted_native"),
			root: nativeRoot.extend({ accepted: acceptedNativeTurn }),
			selected: nativeSelected.extend({ accepted: acceptedNativeTurn }),
			operation: facetOperation.nullable(),
			configurationHash: originHash.nullable(),
		}),
		z.strictObject({
			kind: z.literal("unselected_native"),
			root: nativeRoot.extend({ generation: z.literal(0) }),
			selected: nativeSelected.extend({ generation: z.literal(0) }),
			configurationHash: originHash,
		}),
	])
	.superRefine((o, ctx) => {
		const sameOwner = (
			a: z.infer<typeof nativeOwner>,
			b: z.infer<typeof nativeOwner>,
		) =>
			a.orgId === b.orgId && a.tediId === b.tediId && a.objectId === b.objectId;
		const rootOnly = o.selected.className === "AgentTediDO";
		let valid =
			o.root.owner.orgId === o.selected.owner.orgId &&
			o.root.owner.tediId === o.selected.owner.tediId;
		if (rootOnly)
			valid &&=
				sameOwner(o.root.owner, o.selected.owner) &&
				o.selected.path.length === 0 &&
				o.selected.facetName === null &&
				o.selected.identityName === o.root.objectName &&
				o.selected.generation === o.root.generation;
		else
			valid &&=
				o.selected.owner.objectId !== o.root.owner.objectId &&
				o.selected.path.length > 0 &&
				o.selected.path.at(-1)?.className === o.selected.className &&
				o.selected.path.at(-1)?.name === o.selected.facetName;
		if (o.kind === "accepted_native") {
			valid &&=
				sameOwner(o.root.owner, o.root.accepted.owner) &&
				sameOwner(o.selected.owner, o.selected.accepted.owner) &&
				o.root.generation === o.root.accepted.generation &&
				o.selected.generation === o.selected.accepted.generation;
			if (rootOnly)
				valid &&=
					o.operation === null &&
					JSON.stringify(o.root.accepted) ===
						JSON.stringify(o.selected.accepted);
			else
				valid &&=
					o.operation !== null &&
					o.operation.parentRunId === o.root.accepted.runId &&
					o.operation.parentGeneration === o.root.generation &&
					o.operation.operationId === o.selected.accepted.runId &&
					o.operation.sessionKey === o.selected.accepted.sessionKey &&
					o.selected.accepted.sessionKey === o.root.accepted.sessionKey &&
					o.selected.accepted.principalId === o.root.accepted.principalId;
		}
		if (!valid)
			ctx.addIssue({
				code: "custom",
				message: "Inconsistent asserted native custody",
			});
	});
export type ProviderExecutionOrigin = z.infer<
	typeof ProviderExecutionOriginSchema
>;

/** Immutable finite selection and its original window; no renewal on a retry. */
export const FiniteProviderExecutionPolicySchema = z
	.strictObject({
		authorizationId: z.uuid(),
		authorizationRequestHash: originHash,
		revision: z.number().int().positive().safe(),
		exposureSetHash: originHash,
		authorizedAt: z.iso.datetime(),
		sendBefore: z.iso.datetime(),
	})
	.refine((p) => Date.parse(p.sendBefore) > Date.parse(p.authorizedAt), {
		message: "Invalid original send window",
	});
export const AutoRouterExecutionPolicySchema = z.strictObject({
	kind: z.literal("auto_router_v1"),
	routing: AutoRoutingIdentitySchema,
	finite: FiniteProviderExecutionPolicySchema.nullable(),
});
export const ProviderExecutionPolicySchema = z.union([
	FiniteProviderExecutionPolicySchema,
	AutoRouterExecutionPolicySchema,
]);
export type ProviderExecutionPolicy = z.infer<
	typeof ProviderExecutionPolicySchema
>;
