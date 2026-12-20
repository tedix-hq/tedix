/** Immutable provider-rate publication and event-time lookup; usage pricing lives in provider-usage-prices. */

import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { type DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	providerModelRateVersions as schemaProviderModelRateVersions,
	type NewProviderModelRateVersionRow,
} from "../../schema/provider-model-rates";

export interface PublishProviderModelRateParams extends NewProviderModelRateVersionRow {}

/** One conditional insert is the publication fence; insert and read back share one round trip. */
export async function publishProviderModelRate(
	db: DbQueryClient,
	input: PublishProviderModelRateParams,
) {
	if (!input.deploymentScope.trim()) return null;
	const from = new Date(input.effectiveFrom).toISOString();
	const published = new Date(input.publishedAt).toISOString();
	const verified = new Date(input.verifiedAt).toISOString();
	const prior = input.supersedesRateVersionId ?? null;
	const tokenMin = input.inputTokenMin ?? 0;
	const tokenMax = input.inputTokenMax ?? null;
	if (
		!Number.isSafeInteger(tokenMin) ||
		tokenMin < 0 ||
		(tokenMax !== null &&
			(!Number.isSafeInteger(tokenMax) || tokenMax <= tokenMin))
	)
		return null;
	// The Postgres table lacks D1's amount CHECK, so both stores rely on this.
	for (const amount of [
		input.inputMicrousdPerMillion,
		input.outputMicrousdPerMillion,
		input.cacheReadMicrousdPerMillion,
		input.cacheWriteMicrousdPerMillion,
	])
		if (!Number.isSafeInteger(amount) || amount < 0)
			throw new RangeError(
				"Provider rates must be whole micro-USD amounts within the safe integer range",
			);
	const postgres = coreStore(db) === "postgres";
	const providerModelRateVersions = coreTable(
		db,
		schemaProviderModelRateVersions,
	);
	const isNot = postgres ? sql`IS DISTINCT FROM` : sql`IS NOT`;
	const is = postgres ? sql`IS NOT DISTINCT FROM` : sql`IS`;
	// Raw: a FROM-less conditional INSERT ... SELECT ... WHERE NOT EXISTS; Drizzle cannot build it.
	// Postgres cannot infer a type for a bare NULL parameter; cast both.
	const tokenMaxParam = sql`CAST(${tokenMax} AS bigint)`;
	const priorParam = sql`CAST(${prior} AS text)`;
	const insert = db.all(sql`INSERT INTO provider_model_rate_versions (
  id, provider, model_id, deployment_scope, input_token_min, input_token_max, effective_from,
  input_microusd_per_million, output_microusd_per_million, cache_read_microusd_per_million, cache_write_microusd_per_million,
  currency, evidence_uri, evidence_digest, verified_at, published_at, published_by, change_reason, supersedes_rate_version_id
 ) SELECT ${input.id}, ${input.provider}, ${input.modelId}, ${input.deploymentScope}, ${tokenMin}, ${tokenMaxParam}, ${from},
 ${input.inputMicrousdPerMillion}, ${input.outputMicrousdPerMillion}, ${input.cacheReadMicrousdPerMillion}, ${input.cacheWriteMicrousdPerMillion},
 ${input.currency}, ${input.evidenceUri}, ${input.evidenceDigest}, ${verified}, ${published}, ${input.publishedBy}, ${input.changeReason}, ${priorParam}
 WHERE ${verified} <= ${published}
 AND NOT EXISTS (
   SELECT 1 FROM provider_model_rate_versions AS existing
   WHERE existing.provider = ${input.provider} AND existing.model_id = ${input.modelId} AND existing.deployment_scope = ${input.deploymentScope}
    AND (existing.id ${isNot} ${priorParam})
    AND (existing.input_token_max IS NULL OR existing.input_token_max > ${tokenMin})
    AND (${tokenMaxParam} IS NULL OR existing.input_token_min < ${tokenMaxParam})
    AND NOT EXISTS (SELECT 1 FROM provider_model_rate_versions AS correction WHERE correction.supersedes_rate_version_id = existing.id AND correction.effective_from <= ${from})
  ) AND (
  (${priorParam} IS NULL AND ${from} > ${published}) OR (${priorParam} IS NOT NULL AND EXISTS (
   SELECT 1 FROM provider_model_rate_versions AS original
   WHERE original.id = ${priorParam} AND original.provider = ${input.provider} AND original.model_id = ${input.modelId}
    AND original.deployment_scope = ${input.deploymentScope} AND original.input_token_min = ${tokenMin}
    AND (original.input_token_max ${is} ${tokenMaxParam})
    AND (original.effective_from = ${from}
      OR (${from} > ${published} AND ${from} > original.effective_from))
    AND NOT EXISTS (SELECT 1 FROM provider_model_rate_versions AS correction WHERE correction.supersedes_rate_version_id = original.id)
  ))
 )
 RETURNING id`);
	const readBack = db
		.select()
		.from(providerModelRateVersions)
		.where(eq(providerModelRateVersions.id, input.id))
		.limit(1);
	// D1 serializes batches. Under READ COMMITTED two concurrent NOT EXISTS
	// fences can both pass, so Postgres takes a per-rate-key lock first.
	if (postgres) {
		const key = JSON.stringify([
			"provider-model-rate",
			input.provider,
			input.modelId,
			input.deploymentScope,
		]);
		const [, inserted, [row]] = await db.batch([
			db
				.select({
					lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`.as(
						"rate_lock",
					),
				})
				.from(sql`(select 1) as rate_lock_scope`),
			insert,
			readBack,
		]);
		return inserted.length ? (row ?? null) : null;
	}
	const [inserted, [row]] = await db.batch([insert, readBack]);
	return inserted.length ? (row ?? null) : null;
}

export async function listProviderModelRates(
	db: DbQueryClient,
	input: {
		provider?: string;
		modelId?: string;
		afterId?: string;
		limit?: number;
	} = {},
) {
	const providerModelRateVersions = coreTable(
		db,
		schemaProviderModelRateVersions,
	);
	return db
		.select()
		.from(providerModelRateVersions)
		.where(
			and(
				input.provider === undefined
					? undefined
					: eq(providerModelRateVersions.provider, input.provider),
				input.modelId === undefined
					? undefined
					: eq(providerModelRateVersions.modelId, input.modelId),
				input.afterId === undefined
					? undefined
					: gt(providerModelRateVersions.id, input.afterId),
			),
		)
		.orderBy(asc(providerModelRateVersions.id))
		.limit(Math.min(100, Math.max(1, input.limit ?? 50)));
}

export async function getProviderModelRateReceipt(
	db: DbQueryClient,
	rateVersionId: string,
) {
	const rates = coreTable(db, schemaProviderModelRateVersions);
	const [receipt] = await db
		.select({
			id: rates.id,
			provider: rates.provider,
			modelId: rates.modelId,
			deploymentScope: rates.deploymentScope,
			inputTokenMin: rates.inputTokenMin,
			inputTokenMax: rates.inputTokenMax,
			effectiveFrom: rates.effectiveFrom,
			inputMicrousdPerMillion: rates.inputMicrousdPerMillion,
			outputMicrousdPerMillion: rates.outputMicrousdPerMillion,
			cacheReadMicrousdPerMillion: rates.cacheReadMicrousdPerMillion,
			cacheWriteMicrousdPerMillion: rates.cacheWriteMicrousdPerMillion,
			currency: rates.currency,
			evidenceDigest: rates.evidenceDigest,
		})
		.from(rates)
		.where(eq(rates.id, rateVersionId))
		.limit(1);
	return receipt ?? null;
}

/** At most two candidates are enough to prove ambiguous resolution. */
export async function findProviderModelRates(
	db: DbQueryClient,
	input: {
		provider: string;
		modelId: string;
		deploymentScope: string;
		occurredAt: string;
		inputTokens?: number;
	},
) {
	if (!input.deploymentScope.trim()) return [];
	const inputTokens = input.inputTokens ?? 0;
	if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) return [];
	const occurredAtMs = Date.parse(input.occurredAt);
	if (!Number.isFinite(occurredAtMs)) return [];
	const occurredAt = new Date(occurredAtMs).toISOString();
	const providerModelRateVersions = coreTable(
		db,
		schemaProviderModelRateVersions,
	);
	return db
		.select()
		.from(providerModelRateVersions)
		.where(
			and(
				eq(providerModelRateVersions.provider, input.provider),
				eq(providerModelRateVersions.modelId, input.modelId),
				eq(providerModelRateVersions.deploymentScope, input.deploymentScope),
				lte(providerModelRateVersions.inputTokenMin, inputTokens),
				sql`(${providerModelRateVersions.inputTokenMax} IS NULL OR ${providerModelRateVersions.inputTokenMax} > ${inputTokens})`,
				lte(providerModelRateVersions.effectiveFrom, occurredAt),
				sql`NOT EXISTS (SELECT 1 FROM provider_model_rate_versions AS correction WHERE correction.supersedes_rate_version_id = ${providerModelRateVersions.id} AND correction.effective_from <= ${occurredAt})`,
			),
		)
		.orderBy(asc(providerModelRateVersions.id))
		.limit(2);
}
