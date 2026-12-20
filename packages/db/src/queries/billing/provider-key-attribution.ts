import type {
	RunnerProviderApiKey,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	azureKeyResource,
	providerKeyId,
} from "@tedix/api-contract/utils/runner-providers";
import { and, eq, gte, isNull, like, lt, or, sql } from "drizzle-orm";
import type { coreTable } from "../../core-store/client";
import type { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import type { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";
import { BEDROCK_METER_GATEWAY_ID } from "./bedrock-usage";

/** Ledger rows of runner Attempts that ran on an organization's own key or gateway. */
export const OWN_KEY_ATTEMPT_GATEWAY_ID = "provider-key-attempt";
/**
 * Ledger rows of admin test calls (Test button, daily connection check) that
 * an organization's own key or gateway paid. They carry no execution, so they
 * never move Tedix credits, and count against that provider's spend limit.
 */
export const PROVIDER_TEST_GATEWAY_ID = "provider-test";
/**
 * Ledger rows of speech calls (transcription, spoken replies) that an
 * organization's own key paid. Like test calls they carry no execution and
 * count against that key's spend limit.
 */
export const PROVIDER_VOICE_GATEWAY_ID = "provider-voice";
/**
 * Ledger rows of a skill's Google model calls (media bridge or plain
 * generative calls) that the organization's own key paid, sent directly from
 * the skill runtime. They count against that key's spend limit.
 */
export const OWN_KEY_SKILL_GATEWAY_ID = "provider-key-skill";
/**
 * Ledger rows of document conversions (PDF to Markdown) that an
 * organization's own Workers AI key ran. Their source is
 * `<provider id>:document:<surface>`; they count against that key's limit.
 */
export const PROVIDER_DOCUMENT_GATEWAY_ID = "provider-document";
/** Ledger rows of document conversions on Tedix's Workers AI binding. */
export const TEDIX_DOCUMENT_GATEWAY_ID = "tedix-document";

export type ProviderKeySpendParams = {
	organizationId: string;
	/** Provider identity of the executions the key paid for. */
	provider:
		| "aws-bedrock"
		| "azure-openai"
		| "anthropic"
		| "openai"
		| "tenant"
		| "workers-ai"
		| "google-ai-studio";
	/**
	 * The AWS account, Azure resource or Cloudflare account the key belongs to,
	 * as recorded on each execution; null for Anthropic, OpenAI, Gemini API and
	 * gateway calls, whose executions record none.
	 */
	providerResource: string | null;
	/**
	 * Calls to one of the organization's own gateways: its provider id
	 * (`gateway/<name>`), which starts the request model of each of its calls.
	 */
	gatewayProviderId?: string;
	keyInstance?: {
		id: string;
		historical: boolean;
		region?: string;
		includeBedrockMeter: boolean;
	};
	/** Start of the spend window (ISO-8601). */
	since: string;
};

/** Use the saved instance for new calls and the original vendor key for historical calls. */
export function providerKeySpendAttribution(
	providers: RunnerProviders,
	id: string,
	key: RunnerProviderApiKey,
): Omit<ProviderKeySpendParams, "organizationId" | "since"> {
	const provider = key.vendor === "google" ? "google-ai-studio" : key.vendor;
	const resource =
		key.vendor === "azure-openai"
			? azureKeyResource(key.endpoint)
			: key.accountId;
	const region = key.vendor === "aws-bedrock" ? key.region : undefined;
	return {
		provider,
		providerResource: resource ?? null,
		keyInstance: {
			id,
			historical: id === providerKeyId(key.vendor),
			region,
			// CloudWatch aggregates the region's calls across all credentials.
			includeBedrockMeter:
				!!resource &&
				!!region &&
				!Object.entries(providers).some(
					([otherId, other]) =>
						otherId !== id &&
						other.apiKey?.vendor === "aws-bedrock" &&
						other.apiKey.accountId === resource &&
						other.apiKey.region === region,
				),
		},
	};
}

export function ledgerWindowWhere(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	params: ProviderKeySpendParams,
	until?: string,
) {
	return and(
		eq(cost.orgId, params.organizationId),
		gte(cost.snapshotAt, params.since),
		until === undefined ? undefined : lt(cost.snapshotAt, until),
		eq(cost.provider, params.provider),
	);
}

export function keyExecutionWhere(
	execution: ReturnType<
		typeof coreTable<typeof schemaProviderExecutionAttempts>
	>,
	params: ProviderKeySpendParams,
) {
	const instance = params.keyInstance;
	const historical = and(
		isNull(execution.providerKeyId),
		params.providerResource === null
			? isNull(execution.providerResource)
			: eq(execution.providerResource, params.providerResource),
		instance?.region
			? or(
					eq(
						execution.providerOrigin,
						`https://bedrock-runtime.${instance.region}.amazonaws.com`,
					),
					eq(
						execution.providerOrigin,
						`https://bedrock-mantle.${instance.region}.api.aws`,
					),
				)
			: undefined,
	);
	return and(
		eq(execution.organizationId, params.organizationId),
		eq(execution.provider, params.provider),
		sql`${execution.settlementMode} = 'external'`,
		instance
			? or(
					eq(execution.providerKeyId, instance.id),
					instance.historical ? historical : undefined,
				)
			: like(execution.requestModel, `${params.gatewayProviderId}/%`),
	);
}

// Literal ids, so Postgres can prove each arm is inside the partial index
// idx_call_costs_org_own_key_calls even under a generic plan.
function fromGateway(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	gatewayId: string,
) {
	return sql`${cost.gatewayId} = ${sql.raw(`'${gatewayId}'`)}`;
}

export function directCallsWhere(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	params: ProviderKeySpendParams,
) {
	const instance = params.keyInstance;
	const ownCall = (
		gatewayId: string,
		kind: "runner" | "test" | "voice" | "skill",
	) =>
		and(
			fromGateway(cost, gatewayId),
			instance
				? eq(cost.source, `${instance.id}:${kind}`)
				: like(cost.model, `${params.gatewayProviderId}/%`),
		);
	const bedrockMeter =
		instance?.includeBedrockMeter && instance.region && params.providerResource
			? and(
					fromGateway(cost, BEDROCK_METER_GATEWAY_ID),
					eq(cost.providerResource, params.providerResource),
					eq(cost.deployment, instance.region),
				)
			: undefined;
	return or(
		ownCall(OWN_KEY_ATTEMPT_GATEWAY_ID, "runner"),
		ownCall(PROVIDER_TEST_GATEWAY_ID, "test"),
		ownCall(PROVIDER_VOICE_GATEWAY_ID, "voice"),
		ownCall(OWN_KEY_SKILL_GATEWAY_ID, "skill"),
		and(
			fromGateway(cost, PROVIDER_DOCUMENT_GATEWAY_ID),
			instance
				? like(cost.source, `${instance.id}:document:%`)
				: like(cost.model, `${params.gatewayProviderId}/%`),
		),
		bedrockMeter,
	);
}
