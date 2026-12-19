/** Immutable provider-rate publication and event-time lookup. */

import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { getD1BindingKey } from "../../d1-binding-key";
import {
	providerModelRateVersions as schemaProviderModelRateVersions,
	type NewProviderModelRateVersionRow,
} from "../../schema/provider-model-rates";
import {
	computeCostMicros,
	type ProviderTokenUsage,
} from "../../utils/model-pricing";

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

type RateRows = Awaited<ReturnType<typeof findProviderModelRates>>;
const rateSnapshots = new WeakMap<
	object,
	{ expiresAt: number; rows: Promise<RateRows> }
>();

/** Share the complete rate table for 60 seconds across ingestion calls in this isolate. */
export function createProviderModelRateLookup(db: DbQueryClient) {
	const key = getD1BindingKey(db.$client);
	return async (input: Parameters<typeof findProviderModelRates>[1]) => {
		const tokens = input.inputTokens ?? 0;
		const occurredAtMs = Date.parse(input.occurredAt);
		if (
			!input.deploymentScope.trim() ||
			!Number.isSafeInteger(tokens) ||
			tokens < 0 ||
			!Number.isFinite(occurredAtMs)
		)
			return [];
		const occurredAt = new Date(occurredAtMs).toISOString();
		let snapshot = rateSnapshots.get(key);
		if (!snapshot || snapshot.expiresAt <= Date.now()) {
			snapshot = {
				expiresAt: Date.now() + 60_000,
				rows: db
					.select()
					.from(coreTable(db, schemaProviderModelRateVersions))
					.then((rows) => rows),
			};
			rateSnapshots.set(key, snapshot);
		}
		let allRows;
		try {
			allRows = await snapshot.rows;
		} catch (error) {
			if (rateSnapshots.get(key) === snapshot) rateSnapshots.delete(key);
			throw error;
		}
		const rows = allRows.filter(
			(row) =>
				row.provider === input.provider &&
				row.modelId === input.modelId &&
				row.deploymentScope === input.deploymentScope,
		);
		const superseded = new Set(
			rows
				.filter((row) => row.effectiveFrom <= occurredAt)
				.map((row) => row.supersedesRateVersionId),
		);
		return rows
			.filter(
				(row) =>
					row.effectiveFrom <= occurredAt &&
					row.inputTokenMin <= tokens &&
					(row.inputTokenMax === null || row.inputTokenMax > tokens) &&
					!superseded.has(row.id),
			)
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.slice(0, 2);
	};
}

/**
 * Resolve the governed price for one provider call directly against the rate
 * table — the dispatch-side equivalent of apps/api's `priceProviderUsage`,
 * minus the fleet-authority env (a Worker holding the platform DB is already
 * inside the rate authority). Unresolvable usage returns a reason, never a
 * fabricated zero.
 */
export async function resolveDirectProviderUsagePrice(
	db: DbQueryClient | D1Database,
	identity: {
		provider: string;
		modelId: string;
		deploymentScope: string;
		occurredAt: string;
	},
	usage: ProviderTokenUsage,
): Promise<{
	costUsd: number | null;
	rateVersionId: string | null;
	reason: string | null;
}> {
	if (
		[
			usage.inputTokens,
			usage.outputTokens,
			usage.cacheReadTokens,
			usage.cacheWriteTokens,
		].some(
			(value) =>
				value === null ||
				typeof value !== "number" ||
				!Number.isSafeInteger(value) ||
				value < 0,
		) ||
		usage.cacheReadTokens! + usage.cacheWriteTokens! > usage.inputTokens!
	) {
		return { costUsd: null, rateVersionId: null, reason: "invalid_usage" };
	}
	const query = "prepare" in db ? createDbQueryClient(db) : db;
	const rows = await createProviderModelRateLookup(query)({
		...identity,
		inputTokens: usage.inputTokens ?? 0,
	});
	if (rows.length !== 1) {
		return {
			costUsd: null,
			rateVersionId: null,
			reason: rows.length === 0 ? "missing_rate" : "ambiguous_rate",
		};
	}
	const micros = computeCostMicros(rows[0]!, usage);
	return {
		costUsd: micros === null ? null : Number(micros) / 1_000_000,
		rateVersionId: rows[0]!.id,
		reason: micros === null ? "invalid_usage" : null,
	};
}

/**
 * Price one call on an organization's own key from Tedix's governed rates for
 * the same vendor model, whatever deployment published them: the tenant's own
 * resource has no rate of its own, and the price must not depend on whether
 * this Worker has a Tedix deployment of the model. When deployments publish
 * different prices, the highest one is used so a spend limit is never
 * under-counted. Unresolvable usage returns a reason, never a zero.
 */
export async function resolveVendorModelUsagePrice(
	db: DbQueryClient | D1Database,
	identity: { provider: string; modelId: string; occurredAt: string },
	usage: ProviderTokenUsage,
): Promise<{
	costUsd: number | null;
	rateVersionId: string | null;
	reason: string | null;
}> {
	const inputTokens = usage.inputTokens;
	const occurredAtMs = Date.parse(identity.occurredAt);
	if (
		typeof inputTokens !== "number" ||
		!Number.isSafeInteger(inputTokens) ||
		inputTokens < 0 ||
		!Number.isFinite(occurredAtMs)
	)
		return { costUsd: null, rateVersionId: null, reason: "invalid_usage" };
	const query = "prepare" in db ? createDbQueryClient(db) : db;
	const occurredAt = new Date(occurredAtMs).toISOString();
	const rates = coreTable(query, schemaProviderModelRateVersions);
	const rows = await query
		.select()
		.from(rates)
		.where(
			and(
				eq(rates.provider, identity.provider),
				eq(rates.modelId, identity.modelId),
				lte(rates.inputTokenMin, inputTokens),
				sql`(${rates.inputTokenMax} IS NULL OR ${rates.inputTokenMax} > ${inputTokens})`,
				lte(rates.effectiveFrom, occurredAt),
				sql`NOT EXISTS (SELECT 1 FROM provider_model_rate_versions AS correction WHERE correction.supersedes_rate_version_id = ${rates.id} AND correction.effective_from <= ${occurredAt})`,
			),
		)
		.orderBy(asc(rates.id));
	let best: { micros: bigint; id: string } | null = null;
	for (const row of rows) {
		const micros = computeCostMicros(row, usage);
		if (micros === null)
			return { costUsd: null, rateVersionId: null, reason: "invalid_usage" };
		if (!best || micros > best.micros) best = { micros, id: row.id };
	}
	if (!best)
		return { costUsd: null, rateVersionId: null, reason: "missing_rate" };
	return {
		costUsd: Number(best.micros) / 1_000_000,
		rateVersionId: best.id,
		reason: null,
	};
}

/** Current list-price estimates use published rows without rewriting historical usage. */
export async function listEffectiveProviderModelRates(
	db: DbQueryClient,
	input: {
		provider: string;
		deploymentScope?: string | null;
		occurredAt: string;
	},
) {
	const scope = input.deploymentScope?.trim();
	if (
		input.deploymentScope !== undefined &&
		input.deploymentScope !== null &&
		!scope
	)
		return [];
	const occurredAtTime = new Date(input.occurredAt);
	if (Number.isNaN(occurredAtTime.getTime())) return [];
	const occurredAt = occurredAtTime.toISOString();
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
				scope
					? eq(providerModelRateVersions.deploymentScope, scope)
					: undefined,
				lte(providerModelRateVersions.effectiveFrom, occurredAt),
				sql`NOT EXISTS (SELECT 1 FROM provider_model_rate_versions AS correction WHERE correction.supersedes_rate_version_id = ${providerModelRateVersions.id} AND correction.effective_from <= ${occurredAt})`,
			),
		)
		.orderBy(asc(providerModelRateVersions.id))
		.limit(1000);
}
