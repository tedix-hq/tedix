import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	ProviderExecutionOriginSchema,
	type ProviderExecutionOrigin,
} from "@tedix/api-contract/schemas/provider-execution-origin";
import {
	AutoRouterExecutionPolicySchema,
	FiniteProviderExecutionPolicySchema,
} from "@tedix/api-contract/schemas/provider-execution-policy";
import {
	FiniteExecutionAuthorizationSchema,
	type FiniteExecutionAuthorization,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import { nativeExecutionEligibilityPredicate } from "./billing/historical-exposure";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { RunnableQuery } from "drizzle-orm/runnable-query";
import type { DbQueryClient } from "../query-client";
import { batchNonEmpty, chunkForBoundParams } from "../utils/batch";
import { getLogStores } from "../log-stores";
import {
	mergeLogStoreRows,
	overlappingLogPartitions,
	type ReadLogStoresOptions,
} from "../utils/log-store";
import {
	type NewProviderExecutionAttemptRow,
	type ProviderExecutionAttemptRow,
	providerExecutionAttempts as logProviderExecutionAttempts,
} from "../schema/provider-executions";
import { readProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderExecutionMatches as assertAdmissionMatch,
	buildProviderExecutionInsertStatement as buildAdmissionInsertStatement,
} from "./provider-execution-admission";
import { anyIds } from "../core-store/pg-sql";
import { providerExecutionAttempts } from "../schema-pg/tables/routing";
import { workItems } from "../schema-pg/tables/work";

export function buildProviderExecutionInsertStatement(
	db: DbQueryClient,
	input: NewProviderExecutionAttemptRow,
	guard?: ProviderExecutionAdmissionGuard,
) {
	return buildAdmissionInsertStatement(db, input, Boolean(guard), () =>
		providerExecutionGuardPredicate(input, guard),
	);
}

export async function findProviderExecutionAdmission(
	...args: Parameters<typeof providerExecutionAdmissionQuery>
) {
	const [row] = await providerExecutionAdmissionQuery(...args);
	return row ?? null;
}

export function providerExecutionAdmissionQuery(
	db: DbQueryClient,
	organizationId: string,
	idempotencyKey: string,
	guard?: ProviderExecutionAdmissionGuard,
) {
	return db
		.select()
		.from(providerExecutionAttempts)
		.where(
			and(
				eq(providerExecutionAttempts.organizationId, organizationId),
				eq(providerExecutionAttempts.idempotencyKey, idempotencyKey),
				guard ? providerExecutionRetryPredicate(guard) : undefined,
			),
		)
		.limit(1);
}

export function assertProviderExecutionMatches(
	row: ProviderExecutionAttemptRow,
	expected: NewProviderExecutionAttemptRow,
) {
	assertAdmissionMatch(row, expected);
}

/** Project only same-organization Work references from managed admission receipts. */
export async function listManagedExecutionWorkReferences(
	db: DbQueryClient,
	organizationId: string,
	idempotencyKeys: string[],
) {
	if (!idempotencyKeys.length) return [];
	const attempts = providerExecutionAttempts;
	return db
		.select({
			idempotencyKey: attempts.idempotencyKey,
			holdId: attempts.billingReservationId,
			workItemId: workItems.id,
			title: workItems.title,
		})
		.from(attempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, attempts.workItemId),
				eq(workItems.orgId, organizationId),
			),
		)
		.where(
			and(
				eq(attempts.organizationId, organizationId),
				eq(attempts.settlementMode, "managed"),
				anyIds(attempts.idempotencyKey, idempotencyKeys),
			),
		);
}

export async function getProviderExecutionsByIds(
	db: DbQueryClient,
	ids: string[],
): Promise<ProviderExecutionAttemptRow[]> {
	return selectProviderExecutionsByIds(db, ids, {
		core: (store, predicate) =>
			store.select().from(providerExecutionAttempts).where(predicate),
		logs: (store, predicate) =>
			store.select().from(logProviderExecutionAttempts).where(predicate),
	});
}

/** Trusted cross-tenant lookup for Gateway log authentication and cost attribution. */
export function getGatewayCostExecutionsByIds(
	db: DbQueryClient,
	ids: string[],
	authorizedRange: { from: string; to: string },
) {
	return selectProviderExecutionsByIds(
		db,
		ids,
		{
			core: (store, predicate) =>
				store
					.select(gatewayCostColumns(providerExecutionAttempts))
					.from(providerExecutionAttempts)
					.where(predicate),
			logs: (store, predicate) =>
				store
					.select(gatewayCostColumns(logProviderExecutionAttempts))
					.from(logProviderExecutionAttempts)
					.where(predicate),
		},
		// Look up cold sealed ranges before issuing any execution queries there.
		{ ...authorizedRange, searchWriter: true },
	);
}

/** Gateway cost facts, read alike from the core table and the D1 log partitions. */
function gatewayCostColumns<
	T extends
		| typeof providerExecutionAttempts
		| typeof logProviderExecutionAttempts,
>(table: T) {
	return {
		id: table.id,
		organizationId: table.organizationId,
		tediId: table.tediId,
		source: table.source,
		runId: table.runId,
		workItemId: table.workItemId,
		settlementMode: table.settlementMode,
		billingReservationId: table.billingReservationId,
		provider: table.provider,
		requestModel: table.requestModel,
		gatewayAccountId: table.gatewayAccountId,
		gatewayId: table.gatewayId,
		transportKind: table.transportKind,
		apiKind: table.apiKind,
		providerResource: table.providerResource,
		providerOrigin: table.providerOrigin,
		deployment: table.deployment,
		deploymentScope: table.deploymentScope,
		authorizedAt: table.authorizedAt,
		sendBefore: table.sendBefore,
		// Only Cloudflare Auto authenticates Gateway logs against its stored policy.
		policy:
			sql`case when ${table.requestModel} = 'cloudflare/auto' then ${table.policy} end`
				.mapWith(table.policy)
				.as("policy"),
		policyHash: table.policyHash,
		providerKeyId: table.providerKeyId,
		embeddedAttribution: table.embeddedAttribution,
	};
}

export type GatewayCostExecutionResult = Awaited<
	ReturnType<typeof getGatewayCostExecutionsByIds>
>[number];

async function selectProviderExecutionsByIds<T extends { id: string }>(
	db: DbQueryClient,
	ids: string[],
	read: {
		core: (store: DbQueryClient, predicate: SQL) => PromiseLike<T[]>;
		logs: (
			store: DbQueryClient,
			predicate: SQL,
		) => RunnableQuery<T[], "sqlite"> & PromiseLike<T[]>;
	},
	options?: ReadLogStoresOptions,
): Promise<T[]> {
	if (!ids.length) return [];
	const uniqueIds = [...new Set(ids)];
	const stores = getLogStores(db);
	const rows = await read.core(
		stores?.main ?? db,
		anyIds(providerExecutionAttempts.id, uniqueIds),
	);
	if (!stores) return rows;
	// The main copy wins, so only ids it lacks can need a logs partition. Waking
	// an idle partition takes seconds. Main first also cannot miss a moving row:
	// it is copied to logs before it leaves main.
	const found = new Set(rows.map((row) => row.id));
	const missing = uniqueIds.filter((id) => !found.has(id));
	if (!missing.length) return rows;
	const partitions = await overlappingLogPartitions(
		stores.partitions,
		options ?? {},
	);
	const pages = await Promise.all(
		partitions.map(async (partition) => {
			// Use primary-key IN lookups and keep each statement within D1's bind limit.
			const lookups = batchNonEmpty(
				chunkForBoundParams(missing, 100).map((chunk) =>
					read.logs(partition, inArray(logProviderExecutionAttempts.id, chunk)),
				),
			);
			if (lookups.length === 1) return lookups[0];
			return (await partition.batch(lookups)).flat();
		}),
	);
	return mergeLogStoreRows([rows, ...pages]);
}

/** Private typed preparation; never serialized or supplied as arbitrary request SQL. */
export interface ProviderExecutionAdmissionGuard {
	readonly kind: "provider_execution_admission";
}
const guards = new WeakMap<
	ProviderExecutionAdmissionGuard,
	{
		execution: NewProviderExecutionAttemptRow;
		pin: string;
		predicate: SQL;
	}
>();
export async function prepareProviderExecutionAdmission(
	db: DbQueryClient,
	input: NewProviderExecutionAttemptRow,
	origin: ProviderExecutionOrigin,
	authorization: FiniteExecutionAuthorization | null = null,
) {
	input = structuredClone(input);
	authorization =
		authorization === null
			? null
			: FiniteExecutionAuthorizationSchema.parse(authorization);
	origin = ProviderExecutionOriginSchema.parse(origin);
	if (
		input.organizationId !== origin.root.owner.orgId ||
		input.tediId !== origin.root.owner.tediId ||
		(origin.kind === "accepted_native" &&
			input.runId !== origin.root.accepted.runId)
	)
		throw new Error("Execution asserted owner conflict");
	const finite = authorization
		? FiniteProviderExecutionPolicySchema.parse({
				authorizationId: authorization.id,
				authorizationRequestHash: authorization.requestHash,
				revision: authorization.revision,
				exposureSetHash: authorization.input.exposureSetHash,
				authorizedAt: input.authorizedAt,
				sendBefore: input.sendBefore,
			})
		: null;
	const identity = readProviderExecutionIdentity(input);
	const policy =
		identity.requestModel === "cloudflare/auto"
			? AutoRouterExecutionPolicySchema.parse({
					kind: "auto_router_v1",
					routing: identity.autoRouting,
					finite,
				})
			: finite;
	const execution = {
		...input,
		origin,
		originHash: await sha256Hex(JSON.stringify(origin)),
		policy,
		policyHash: policy ? await sha256Hex(JSON.stringify(policy)) : null,
	};
	const predicate = await nativeExecutionEligibilityPredicate(
		db,
		origin,
		authorization,
		{
			authorizedAt: execution.authorizedAt,
			sendBefore: execution.sendBefore,
			settlementMode: execution.settlementMode,
		},
	);
	const guard: ProviderExecutionAdmissionGuard = Object.freeze({
		kind: "provider_execution_admission",
	});
	const snapshot = structuredClone(execution);
	guards.set(guard, {
		execution: snapshot,
		pin: JSON.stringify(snapshot),
		predicate: sql`(SELECT ${predicate})`,
	});
	return { execution, guard };
}
/** Server service validates the deployment routing before this private kernel-only preparation. */
export async function prepareKernelAutoRoutingAdmission(
	input: NewProviderExecutionAttemptRow,
) {
	input = structuredClone(input);
	const identity = readProviderExecutionIdentity(input);
	if (
		identity.requestModel !== "cloudflare/auto" ||
		!identity.autoRouting ||
		input.origin != null ||
		input.originHash != null ||
		input.policy != null ||
		input.policyHash != null
	)
		throw Error(
			"Kernel Auto routing preparation requires original unguarded kernel tuple",
		);
	const policy = AutoRouterExecutionPolicySchema.parse({
		kind: "auto_router_v1",
		routing: identity.autoRouting,
		finite: null,
	});
	const execution = {
		...input,
		origin: null,
		originHash: null,
		policy,
		policyHash: await sha256Hex(JSON.stringify(policy)),
	};
	const guard: ProviderExecutionAdmissionGuard = Object.freeze({
		kind: "provider_execution_admission",
	});
	const snapshot = structuredClone(execution);
	guards.set(guard, {
		execution: snapshot,
		pin: JSON.stringify(snapshot),
		predicate: sql`(SELECT 1=1)`,
	});
	return { execution, guard };
}
function guardFacts(guard: ProviderExecutionAdmissionGuard) {
	const facts = guards.get(guard);
	if (!facts) throw new Error("Invalid private execution guard");
	return facts;
}
export function providerExecutionGuardPredicate(
	input: NewProviderExecutionAttemptRow,
	guard?: ProviderExecutionAdmissionGuard,
): SQL {
	if (!guard) {
		if (
			input.origin != null ||
			input.originHash != null ||
			input.policy != null ||
			input.policyHash != null
		)
			throw new Error("Execution provenance requires prepared guard");
		return sql`1=1`;
	}
	const facts = guardFacts(guard);
	if (JSON.stringify(input) !== facts.pin)
		throw new Error("Execution guard identity changed");
	return facts.predicate;
}
export function providerExecutionRetryPredicate(
	guard: ProviderExecutionAdmissionGuard,
): SQL {
	const { execution: e, predicate } = guardFacts(guard);
	const same = (column: string, value: string | null | undefined) =>
		sql`${sql.identifier(column)} IS NOT DISTINCT FROM ${value ?? null}::text`;
	const identity = balancedConjunction([
		sql`organization_id=${e.organizationId}`,
		sql`idempotency_key=${e.idempotencyKey}`,
		same("tedi_id", e.tediId),
		same("user_id", e.userId),
		sql`id=${e.id}`,
		same("billing_reservation_id", e.billingReservationId),
		sql`source=${e.source}`,
		same("run_id", e.runId),
		same("work_item_id", e.workItemId),
		same("trace_id", e.traceId),
		sql`settlement_mode=${e.settlementMode}`,
		e.originHash == null
			? sql`origin_hash IS NULL`
			: sql`origin_hash=${e.originHash}`,
		e.origin == null
			? sql`origin IS NULL`
			: sql`origin=${JSON.stringify(e.origin)}::text::jsonb`,
		same("policy_hash", e.policyHash),
		e.policy == null
			? sql`policy IS NULL`
			: sql`policy=${JSON.stringify(e.policy)}::text::jsonb`,
		sql`authorized_at=${e.authorizedAt}`,
		sql`send_before=${e.sendBefore}`,
		sql`provider=${e.provider}`,
		sql`request_model=${e.requestModel}`,
		same("gateway_account_id", e.gatewayAccountId),
		same("gateway_id", e.gatewayId),
		sql`transport_kind=${e.transportKind}`,
		sql`api_kind=${e.apiKind}`,
		same("provider_resource", e.providerResource),
		same("provider_origin", e.providerOrigin),
		same("deployment", e.deployment),
		sql`deployment_scope=${e.deploymentScope}`,
	]);
	// Materialize the original eligibility independently of the correlated receipt
	// identity. Balanced terms keep the expression shallow without changing the
	// owning admission predicate.
	return sql`(WITH __provider_eligibility(eligible) AS MATERIALIZED ${predicate}
 SELECT ${identity} AND eligible FROM __provider_eligibility)`;
}

function balancedConjunction(conditions: readonly [SQL, ...SQL[]]): SQL {
	const combine = (start: number, end: number): SQL => {
		if (end - start === 1) return conditions[start]!;
		const midpoint = start + Math.floor((end - start) / 2);
		return sql`(${combine(start, midpoint)} AND ${combine(midpoint, end)})`;
	};
	return combine(0, conditions.length);
}
