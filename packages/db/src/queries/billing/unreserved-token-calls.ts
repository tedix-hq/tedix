/**
 * Successful token calls that carry no reservation or wallet hold, split by
 * whether the path that wrote them declared them free:
 * - a provider execution admitted with settlement `external` (the
 *   organization pays the provider, such as its own key) or `disabled`
 *   (billing is off for that call);
 * - a row written by a path whose ledger id says the organization's own key
 *   or account paid (runner Attempts, provider tests, speech, skills,
 *   document conversion, the Bedrock meter);
 * - a document conversion on Tedix's binding, which Cloudflare does not charge;
 * - a Vertex call on Tedix's own credential, recorded as usage evidence and
 *   never billed to the organization;
 * - a native live-voice Gateway row with no matched execution: live voice is
 *   metered by its provider unit as reconciliation evidence, not as tokens,
 *   and has no customer charge yet (`recordVoiceProviderUsage`).
 * Every other row is unexplained: it has no execution record, its execution
 * row is missing, or its execution was managed yet the call row lost the hold.
 */

import {
	and,
	count,
	countDistinct,
	desc,
	eq,
	gte,
	isNotNull,
	isNull,
	lt,
	max,
	ne,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../../schema/tedi-usage";
import { VERTEX_DIRECT_GATEWAY_ID } from "../tedi-usage";
import { BEDROCK_METER_GATEWAY_ID } from "./bedrock-usage";
import {
	OWN_KEY_ATTEMPT_GATEWAY_ID,
	OWN_KEY_SKILL_GATEWAY_ID,
	PROVIDER_DOCUMENT_GATEWAY_ID,
	PROVIDER_TEST_GATEWAY_ID,
	PROVIDER_VOICE_GATEWAY_ID,
	TEDIX_DOCUMENT_GATEWAY_ID,
} from "./provider-key-spend";

/** Why a call has no hold; the declared reasons come first. */
/**
 * UTC day managed inference moved from D1 reservations to wallet holds
 * (e079543c7f). A bare day compares correctly against both ISO timestamps and
 * SQLite's `CURRENT_TIMESTAMP` form, so a bound never splits the cutover day.
 */
export const WALLET_CUTOVER_DAY = "2026-11-23";

export type UnreservedCallAdmission =
	| "external"
	| "disabled"
	| "organization_key"
	| "free_conversion"
	| "tedix_paid_evidence"
	| "voice_evidence"
	| "no_execution"
	| "execution_not_found"
	| "managed_without_hold";

export const DECLARED_FREE_ADMISSIONS: readonly UnreservedCallAdmission[] = [
	"external",
	"disabled",
	"organization_key",
	"free_conversion",
	"tedix_paid_evidence",
	"voice_evidence",
];

/** Sources `mapRowToCallCost` gives a native voice row without an execution. */
const NATIVE_VOICE_SOURCES = [
	"ai-gateway-log:voice-stt",
	"ai-gateway-log:voice-tts",
];

/** Ledger ids of rows the organization's own key or account paid. */
const ORGANIZATION_KEY_GATEWAY_IDS = [
	OWN_KEY_ATTEMPT_GATEWAY_ID,
	PROVIDER_TEST_GATEWAY_ID,
	PROVIDER_VOICE_GATEWAY_ID,
	OWN_KEY_SKILL_GATEWAY_ID,
	PROVIDER_DOCUMENT_GATEWAY_ID,
	BEDROCK_METER_GATEWAY_ID,
];

/**
 * Code constants written inline: Postgres matches a GROUP BY expression to
 * its SELECT only when both are textually equal, and bound parameters differ.
 */
function literalList(values: readonly string[]): SQL {
	for (const value of values)
		if (!/^[a-z0-9:-]+$/.test(value))
			throw new Error(`Unexpected ledger id ${value}`);
	return sql.raw(values.map((value) => `'${value}'`).join(", "));
}

export interface UnreservedTokenCallWindow {
	/**
	 * Inclusive lower bound on the row's ingestion time, in the stored
	 * `YYYY-MM-DD HH:MM:SS` form or a bare `YYYY-MM-DD` day. An ISO `T` form
	 * compares wrongly against the stored text.
	 */
	sinceInclusive: string;
	/** Exclusive upper bound, in the same form. */
	untilExclusive?: string;
}

export interface UnreservedTokenCallGroup {
	source: string;
	sessionType: string;
	provider: string | null;
	admission: UnreservedCallAdmission;
	declaredFree: boolean;
	calls: number;
	organizations: number;
	tokens: number;
	newestSnapshotAt: string | null;
}

export interface UnreservedTokenCallOrganization {
	organizationId: string;
	declaredFreeCalls: number;
	undeclaredCalls: number;
	newestSnapshotAt: string | null;
}

function unreservedCallScope(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
) {
	const calls = coreTable(db, schemaTediCallCosts);
	const executions = coreTable(db, schemaProviderExecutionAttempts);
	const declaredByPath = sql`(${calls.executionId} IS NULL AND (${calls.gatewayId} IN (${literalList(
		[
			...ORGANIZATION_KEY_GATEWAY_IDS,
			TEDIX_DOCUMENT_GATEWAY_ID,
			VERTEX_DIRECT_GATEWAY_ID,
		],
	)}) OR ${calls.source} IN (${literalList(NATIVE_VOICE_SOURCES)})))`;
	const admission = sql<UnreservedCallAdmission>`CASE
		WHEN ${executions.settlementMode} IN ('external', 'disabled') THEN ${executions.settlementMode}
		WHEN ${calls.executionId} IS NULL AND ${calls.gatewayId} IN (${literalList(ORGANIZATION_KEY_GATEWAY_IDS)}) THEN 'organization_key'
		WHEN ${calls.executionId} IS NULL AND ${calls.gatewayId} IN (${literalList([TEDIX_DOCUMENT_GATEWAY_ID])}) THEN 'free_conversion'
		WHEN ${calls.executionId} IS NULL AND ${calls.gatewayId} IN (${literalList([VERTEX_DIRECT_GATEWAY_ID])}) THEN 'tedix_paid_evidence'
		WHEN ${calls.executionId} IS NULL AND ${calls.source} IN (${literalList(NATIVE_VOICE_SOURCES)}) THEN 'voice_evidence'
		WHEN ${calls.executionId} IS NULL THEN 'no_execution'
		WHEN ${executions.id} IS NULL THEN 'execution_not_found'
		ELSE 'managed_without_hold'
	END`;
	const declaredFree = sql`(${executions.settlementMode} IN ('external', 'disabled') OR ${declaredByPath})`;
	const where: SQL = and(
		isNotNull(calls.orgId),
		isNull(calls.billingReservationId),
		or(isNull(calls.provider), ne(calls.provider, "tenant")),
		isNull(calls.usageKind),
		eq(calls.success, true),
		gte(calls.createdAt, window.sinceInclusive),
		window.untilExclusive
			? lt(calls.createdAt, window.untilExclusive)
			: undefined,
	)!;
	const from =
		coreStore(db) === "d1"
			? sql`${calls} INDEXED BY idx_call_costs_created_id`
			: calls;
	return { calls, executions, admission, declaredFree, where, from };
}

/** Totals over the window: every call, split into declared free and unexplained. */
export async function readUnreservedTokenCallTotals(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
): Promise<{
	calls: number;
	declaredFreeCalls: number;
	undeclaredCalls: number;
	organizations: number;
	newestSnapshotAt: string | null;
	newestUndeclaredSnapshotAt: string | null;
}> {
	const { calls, executions, declaredFree, where, from } = unreservedCallScope(
		db,
		window,
	);
	const [row] = await db
		.select({
			calls: count(calls.id).as("calls"),
			declaredFreeCalls:
				sql<number>`COALESCE(SUM(CASE WHEN ${declaredFree} THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("declared_free_calls"),
			organizations: countDistinct(calls.orgId).as("organizations"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			newestUndeclaredSnapshotAt: sql<
				string | null
			>`MAX(CASE WHEN ${declaredFree} THEN NULL ELSE ${calls.snapshotAt} END)`.as(
				"newest_undeclared_snapshot_at",
			),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where);
	const total = Number(row?.calls ?? 0);
	const free = Number(row?.declaredFreeCalls ?? 0);
	return {
		calls: total,
		declaredFreeCalls: free,
		undeclaredCalls: total - free,
		organizations: Number(row?.organizations ?? 0),
		newestSnapshotAt: row?.newestSnapshotAt ?? null,
		newestUndeclaredSnapshotAt: row?.newestUndeclaredSnapshotAt ?? null,
	};
}

/**
 * Unreserved successful token calls grouped by the path that wrote them:
 * source, session type, provider and admission, largest first. Reads by
 * ingestion time so a late row with an old source timestamp still counts.
 */
export async function listUnreservedTokenCallGroups(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
	options: { limit: number },
): Promise<{ groups: UnreservedTokenCallGroup[]; totalGroups: number }> {
	const { calls, executions, admission, where, from } = unreservedCallScope(
		db,
		window,
	);
	const rows = await db
		.select({
			// Wrapped: the D1 index hint hides the table from column selection.
			source: sql<string>`${calls.source}`.as("source"),
			sessionType: sql<string>`${calls.sessionType}`.as("session_type"),
			provider: sql<string | null>`${calls.provider}`.as("provider"),
			admission: admission.as("admission"),
			calls: count(calls.id).as("calls"),
			organizations: countDistinct(calls.orgId).as("organizations"),
			tokens: sql<number>`COALESCE(SUM(${calls.totalTokens}), 0)`
				.mapWith(Number)
				.as("tokens"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			totalGroups: sql<number>`COUNT(*) OVER ()`
				.mapWith(Number)
				.as("total_groups"),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where)
		.groupBy(calls.source, calls.sessionType, calls.provider, admission)
		.orderBy(
			desc(count(calls.id)),
			calls.source,
			calls.sessionType,
			calls.provider,
			admission,
		)
		.limit(options.limit);
	return {
		totalGroups: Number(rows[0]?.totalGroups ?? 0),
		groups: rows.map((row) => ({
			source: row.source,
			sessionType: row.sessionType,
			provider: row.provider,
			admission: row.admission,
			declaredFree: DECLARED_FREE_ADMISSIONS.includes(row.admission),
			calls: Number(row.calls),
			organizations: Number(row.organizations),
			tokens: Number(row.tokens),
			newestSnapshotAt: row.newestSnapshotAt ?? null,
		})),
	};
}

/** The same calls per organization, most unexplained calls first. */
export async function listUnreservedTokenCallOrganizations(
	db: DbQueryClient,
	window: UnreservedTokenCallWindow,
	options: { limit: number },
): Promise<{
	organizations: UnreservedTokenCallOrganization[];
	totalOrganizations: number;
}> {
	const { calls, executions, declaredFree, where, from } = unreservedCallScope(
		db,
		window,
	);
	const free = sql<number>`SUM(CASE WHEN ${declaredFree} THEN 1 ELSE 0 END)`;
	const undeclared = sql<number>`SUM(CASE WHEN ${declaredFree} THEN 0 ELSE 1 END)`;
	const rows = await db
		.select({
			organizationId: sql<string>`${calls.orgId}`.as("organization_id"),
			declaredFreeCalls: free.mapWith(Number).as("declared_free_calls"),
			undeclaredCalls: undeclared.mapWith(Number).as("undeclared_calls"),
			newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
			totalOrganizations: sql<number>`COUNT(*) OVER ()`
				.mapWith(Number)
				.as("total_organizations"),
		})
		.from(from)
		.leftJoin(executions, eq(executions.id, calls.executionId))
		.where(where)
		.groupBy(calls.orgId)
		.orderBy(desc(undeclared), desc(free), calls.orgId)
		.limit(options.limit);
	return {
		totalOrganizations: Number(rows[0]?.totalOrganizations ?? 0),
		organizations: rows.map((row) => ({
			organizationId: row.organizationId ?? "",
			declaredFreeCalls: Number(row.declaredFreeCalls ?? 0),
			undeclaredCalls: Number(row.undeclaredCalls ?? 0),
			newestSnapshotAt: row.newestSnapshotAt ?? null,
		})),
	};
}
