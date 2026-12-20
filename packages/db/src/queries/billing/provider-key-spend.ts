import type {
	RunnerProviderApiKey,
	RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { withinStatementBudget } from "../../core-store/statement-budget";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";
import * as attribution from "./provider-key-attribution";
import type { ProviderKeySpendParams } from "./provider-key-attribution";

export const OWN_KEY_ATTEMPT_GATEWAY_ID =
	attribution.OWN_KEY_ATTEMPT_GATEWAY_ID;
export const PROVIDER_TEST_GATEWAY_ID = attribution.PROVIDER_TEST_GATEWAY_ID;
export const PROVIDER_VOICE_GATEWAY_ID = attribution.PROVIDER_VOICE_GATEWAY_ID;
export const OWN_KEY_SKILL_GATEWAY_ID = attribution.OWN_KEY_SKILL_GATEWAY_ID;
export const PROVIDER_DOCUMENT_GATEWAY_ID =
	attribution.PROVIDER_DOCUMENT_GATEWAY_ID;
export const TEDIX_DOCUMENT_GATEWAY_ID = attribution.TEDIX_DOCUMENT_GATEWAY_ID;

export function providerKeySpendAttribution(
	providers: RunnerProviders,
	id: string,
	key: RunnerProviderApiKey,
) {
	return attribution.providerKeySpendAttribution(providers, id, key);
}

export type ProviderKeyUsageRow = {
	/** UTC day, `YYYY-MM-DD`. */
	day: string;
	model: string;
	costUsd: number;
	calls: number;
	tokens: number;
};

const LEDGER_PASS_MS = 7 * 86_400_000;

/** Read totals, missing prices and call status using the same two attribution predicates. */
export async function readProviderKeyLedger(
	db: DbClient,
	params: ProviderKeySpendParams,
	window?: { until: string; deadline: number },
) {
	const cost = coreTable(db, schemaTediCallCosts);
	const execution = coreTable(db, schemaProviderExecutionAttempts);
	const day = sql<string>`substr(${cost.snapshotAt}, 1, 10)`;
	const projection = (count: ReturnType<typeof sql>) => ({
		day: day.as("usage_day"),
		model: cost.model,
		costUsd: sql<number | null>`SUM(${cost.estimatedCostUsd})`
			.mapWith(Number)
			.as("usage_cost"),
		calls: sql<number>`SUM(${count})`.mapWith(Number).as("usage_calls"),
		tokens: sql<number>`SUM(${cost.totalTokens})`
			.mapWith(Number)
			.as("usage_tokens"),
		unpricedCalls:
			sql<number>`SUM(CASE WHEN (${cost.estimatedCostUsd} IS NULL OR ${cost.costReason} = 'tenant_paid') THEN ${count} ELSE 0 END)`
				.mapWith(Number)
				.as("usage_unpriced_calls"),
		lastSuccessAt: sql<
			string | null
		>`MAX(CASE WHEN ${eq(cost.success, true)} THEN ${cost.snapshotAt} END)`.as(
			"usage_success_at",
		),
		lastErrorAt: sql<
			string | null
		>`MAX(CASE WHEN ${eq(cost.success, false)} THEN ${cost.snapshotAt} END)`.as(
			"usage_error_at",
		),
	});
	// Only probe execution IDs found in the indexed ledger range. The scalar
	// lookup keeps Postgres from building a hash over execution history.
	const keyExecution = db
		.select({ id: execution.id })
		.from(execution)
		.where(
			and(
				eq(execution.id, cost.executionId),
				attribution.keyExecutionWhere(execution, params),
			),
		);
	const readPass = (since: string, until?: string, budgetMs?: number) => {
		const range = attribution.ledgerWindowWhere(
			cost,
			{ ...params, since },
			until,
		);
		const query = db
			.select(projection(sql`1`))
			.from(cost)
			.where(and(range, eq(cost.executionId, sql`(${keyExecution})`)))
			.groupBy(day, cost.model)
			.unionAll(
				db
					.select(projection(sql`${cost.sessionCount}`))
					.from(cost)
					.where(and(range, attribution.directCallsWhere(cost, params)))
					.groupBy(day, cost.model),
			);
		return withinStatementBudget(db, query, budgetMs, { noJit: true });
	};

	const rows = [];
	if (window) {
		const end = Date.parse(window.until);
		for (let from = Date.parse(params.since); from < end;) {
			const to = Math.min(end, from + LEDGER_PASS_MS);
			const remaining = window.deadline - Date.now();
			if (remaining <= 0)
				throw new DOMException(
					"Provider key spend deadline expired",
					"TimeoutError",
				);
			rows.push(
				...(await readPass(
					new Date(from).toISOString(),
					new Date(to).toISOString(),
					remaining,
				)),
			);
			from = to;
		}
	} else {
		rows.push(...(await readPass(params.since)));
	}
	const merged = new Map<string, ProviderKeyUsageRow>();
	let lastSuccessAt: string | null = null;
	let lastErrorAt: string | null = null;
	let lastErrorModel: string | null = null;
	let unpricedCalls = 0;
	for (const r of rows) {
		const key = `${r.day}\u0000${r.model}`;
		const row = merged.get(key) ?? {
			day: r.day,
			model: r.model,
			costUsd: 0,
			calls: 0,
			tokens: 0,
		};
		row.costUsd += r.costUsd ?? 0;
		row.calls += r.calls;
		row.tokens += r.tokens;
		unpricedCalls += r.unpricedCalls;
		if (
			r.lastSuccessAt &&
			(!lastSuccessAt || r.lastSuccessAt > lastSuccessAt)
		) {
			lastSuccessAt = r.lastSuccessAt;
		}
		if (
			r.lastErrorAt &&
			(!lastErrorAt ||
				r.lastErrorAt > lastErrorAt ||
				(r.lastErrorAt === lastErrorAt &&
					(lastErrorModel === null || r.model < lastErrorModel)))
		) {
			lastErrorAt = r.lastErrorAt;
			lastErrorModel = r.model;
		}
		merged.set(key, row);
	}
	return {
		usage: [...merged.values()],
		lastSuccessAt,
		lastErrorAt,
		lastErrorModel,
		unpricedCalls,
	};
}

export async function listProviderKeyUsage(
	db: DbClient,
	params: ProviderKeySpendParams,
) {
	return (await readProviderKeyLedger(db, params)).usage;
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
		.where(
			and(
				attribution.ledgerWindowWhere(cost, params),
				attribution.keyExecutionWhere(execution, params),
			),
		);
	const [direct] = await db
		.select({
			costUsd: sql<number | string | null>`SUM(${cost.estimatedCostUsd})`,
			calls: sql<number | string | null>`SUM(${cost.sessionCount})`,
		})
		.from(cost)
		.where(
			and(
				attribution.ledgerWindowWhere(cost, params),
				attribution.directCallsWhere(cost, params),
			),
		);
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

/** Latest recorded call status for the same attributed ledger window. */
export async function lastProviderKeyCalls(
	db: DbClient,
	params: ProviderKeySpendParams,
) {
	const { lastSuccessAt, lastErrorAt, lastErrorModel } =
		await readProviderKeyLedger(db, params);
	return { lastSuccessAt, lastErrorAt, lastErrorModel };
}
