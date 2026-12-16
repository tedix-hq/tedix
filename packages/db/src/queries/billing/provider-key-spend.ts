import type {
	RunnerProviderApiKey,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	azureKeyResource,
	providerKeyId,
} from "@tedix/api-contract/utils/runner-providers";
import { and, desc, eq, gte, isNull, like, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedis";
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

type ProviderKeySpendParams = {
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

function keyCallsWhere(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	execution: ReturnType<
		typeof coreTable<typeof schemaProviderExecutionAttempts>
	>,
	params: ProviderKeySpendParams,
	since: string | null,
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
		eq(cost.orgId, params.organizationId),
		since ? gte(cost.snapshotAt, since) : undefined,
		eq(cost.provider, params.provider),
		eq(execution.organizationId, params.organizationId),
		eq(execution.provider, params.provider),
		eq(execution.settlementMode, "external"),
		instance
			? or(
					eq(execution.providerKeyId, instance.id),
					instance.historical ? historical : undefined,
				)
			: like(execution.requestModel, `${params.gatewayProviderId}/%`),
	);
}

function directCallsWhere(
	cost: ReturnType<typeof coreTable<typeof schemaTediCallCosts>>,
	params: ProviderKeySpendParams,
) {
	const instance = params.keyInstance;
	const ownCall = (
		gatewayId: string,
		kind: "runner" | "test" | "voice" | "skill",
	) =>
		and(
			eq(cost.gatewayId, gatewayId),
			instance
				? eq(cost.source, `${instance.id}:${kind}`)
				: like(cost.model, `${params.gatewayProviderId}/%`),
		);
	const bedrockMeter =
		instance?.includeBedrockMeter && instance.region && params.providerResource
			? and(
					eq(cost.gatewayId, BEDROCK_METER_GATEWAY_ID),
					eq(cost.providerResource, params.providerResource),
					eq(cost.deployment, instance.region),
				)
			: undefined;
	return and(
		eq(cost.orgId, params.organizationId),
		gte(cost.snapshotAt, params.since),
		eq(cost.provider, params.provider),
		or(
			ownCall(OWN_KEY_ATTEMPT_GATEWAY_ID, "runner"),
			ownCall(PROVIDER_TEST_GATEWAY_ID, "test"),
			ownCall(PROVIDER_VOICE_GATEWAY_ID, "voice"),
			ownCall(OWN_KEY_SKILL_GATEWAY_ID, "skill"),
			and(
				eq(cost.gatewayId, PROVIDER_DOCUMENT_GATEWAY_ID),
				instance
					? like(cost.source, `${instance.id}:document:%`)
					: like(cost.model, `${params.gatewayProviderId}/%`),
			),
			bedrockMeter,
		),
	);
}

export type ProviderKeyUsageRow = {
	/** UTC day, `YYYY-MM-DD`. */
	day: string;
	model: string;
	costUsd: number;
	calls: number;
	tokens: number;
};

/**
 * The same calls `sumProviderKeySpend` adds up, grouped by UTC day and model,
 * so a day chart and a per-model table sum to the monthly total.
 */
export async function listProviderKeyUsage(
	db: DbClient,
	params: ProviderKeySpendParams,
): Promise<ProviderKeyUsageRow[]> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const day = sql<string>`substr(${cost.snapshotAt}, 1, 10)`;
	const joined = await db
		.select({
			day,
			model: cost.model,
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string>`COUNT(${cost.id})`,
			tokens: sql<number | string | null>`SUM(${cost.totalTokens})`,
		})
		.from(cost)
		.innerJoin(execution, eq(execution.id, cost.executionId))
		.where(keyCallsWhere(cost, execution, params, params.since))
		.groupBy(day, cost.model);
	const direct = await db
		.select({
			day,
			model: cost.model,
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string | null>`SUM(${cost.sessionCount})`,
			tokens: sql<number | string | null>`SUM(${cost.totalTokens})`,
		})
		.from(cost)
		.where(directCallsWhere(cost, params))
		.groupBy(day, cost.model);
	const merged = new Map<string, ProviderKeyUsageRow>();
	for (const r of [...joined, ...direct]) {
		const key = `${r.day}\u0000${r.model}`;
		const row = merged.get(key) ?? {
			day: r.day,
			model: r.model,
			costUsd: 0,
			calls: 0,
			tokens: 0,
		};
		row.costUsd += Number(r.costUsd ?? 0) || 0;
		row.calls += Number(r.calls ?? 0) || 0;
		row.tokens += Number(r.tokens ?? 0) || 0;
		merged.set(key, row);
	}
	return [...merged.values()];
}

/**
 * Estimated US dollars the organization's own provider key spent since a
 * time: the priced call costs of executions the organization paid itself
 * (external settlement) on that provider account. Calls land here when cost
 * ingestion reads their AI Gateway log, about every 15 minutes; calls to the
 * organization's own gateway and a Workers AI key's calls land when the
 * sending Worker reports their usage. Direct Bedrock calls are recorded
 * using the runner's settlement or the CloudWatch residual after gateway
 * calls have been subtracted. Admin test calls land when the test reports
 * their usage.
 */
export async function sumProviderKeySpend(
	db: DbClient,
	params: ProviderKeySpendParams,
): Promise<{ costUsd: number; calls: number }> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const [row] = await db
		.select({
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string>`COUNT(${cost.id})`,
		})
		.from(cost)
		.innerJoin(execution, eq(execution.id, cost.executionId))
		.where(keyCallsWhere(cost, execution, params, params.since));
	const [direct] = await db
		.select({
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string | null>`SUM(${cost.sessionCount})`,
		})
		.from(cost)
		.where(directCallsWhere(cost, params));
	return {
		costUsd:
			(Number(row?.costUsd ?? 0) || 0) + (Number(direct?.costUsd ?? 0) || 0),
		calls: (Number(row?.calls ?? 0) || 0) + (Number(direct?.calls ?? 0) || 0),
	};
}

/**
 * Whether Tedix's relay recorded any call of this Attempt. Relayed calls
 * already have ledger rows, so the Attempt's settlement must not add its own.
 */
export async function hasRelayedAttemptCalls(
	db: DbClient,
	params: { organizationId: string; attemptId: string },
): Promise<boolean> {
	const cost = coreTable(db, schemaTediCallCosts);
	// A range on the unique log id: relayed rows are `<gateway>:<attempt>:<call>`.
	// The organization is checked on the row: filtering on it makes SQLite
	// walk the organization's index instead.
	const prefix = `${OWN_KEY_ATTEMPT_GATEWAY_ID}:${params.attemptId}:`;
	const rows = await db
		.select({ orgId: cost.orgId })
		.from(cost)
		.where(
			and(
				gte(cost.gatewayLogId, prefix),
				lt(cost.gatewayLogId, `${prefix.slice(0, -1)};`),
			),
		)
		.limit(1);
	return rows[0]?.orgId === params.organizationId;
}

/** First instant of the current UTC month: monthly spend limits reset then. */
export function providerKeySpendMonthStart(now = new Date()) {
	return new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	).toISOString();
}

/**
 * When the provider key last had a call succeed and last had one fail since
 * the spend window starts, from the same calls `sumProviderKeySpend` counts.
 * The ledger keeps no error text, so a failure is its time and the model
 * asked for. Null when no call is recorded.
 */
export async function lastProviderKeyCalls(
	db: DbClient,
	params: ProviderKeySpendParams,
): Promise<{
	lastSuccessAt: string | null;
	lastErrorAt: string | null;
	lastErrorModel: string | null;
}> {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const joined = keyCallsWhere(cost, execution, params, params.since);
	const direct = directCallsWhere(cost, params);
	const latest = { at: sql<string | null>`MAX(${cost.snapshotAt})` };
	const lastFailure = { at: cost.snapshotAt, model: cost.model };
	const [[joinedSuccess], [directSuccess], [joinedFailure], [directFailure]] =
		await Promise.all([
			db
				.select(latest)
				.from(cost)
				.innerJoin(execution, eq(execution.id, cost.executionId))
				.where(and(joined, eq(cost.success, true))),
			db
				.select(latest)
				.from(cost)
				.where(and(direct, eq(cost.success, true))),
			db
				.select(lastFailure)
				.from(cost)
				.innerJoin(execution, eq(execution.id, cost.executionId))
				.where(and(joined, eq(cost.success, false)))
				.orderBy(desc(cost.snapshotAt))
				.limit(1),
			db
				.select(lastFailure)
				.from(cost)
				.where(and(direct, eq(cost.success, false)))
				.orderBy(desc(cost.snapshotAt))
				.limit(1),
		]);
	const [success] = [joinedSuccess?.at, directSuccess?.at]
		.filter((at): at is string => !!at)
		.sort()
		.reverse();
	const [failure] = [joinedFailure, directFailure]
		.filter((row) => !!row)
		.sort((a, b) => b.at.localeCompare(a.at));
	return {
		lastSuccessAt: success ?? null,
		lastErrorAt: failure?.at ?? null,
		lastErrorModel: failure?.model ?? null,
	};
}
