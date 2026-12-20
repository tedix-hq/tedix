/** Usage pricing and current-rate resolution over published provider rates. */

import { and, asc, eq, lte, sql } from "drizzle-orm";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { getD1BindingKey } from "../../d1-binding-key";
import { providerModelRateVersions as schemaProviderModelRateVersions } from "../../schema/provider-model-rates";
import {
	computeCostMicros,
	type ProviderTokenUsage,
} from "../../utils/model-pricing";
import type { findProviderModelRates } from "./provider-model-rates";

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
