/** SQL fences that bind historical writes and admission to membership, custody, exposure sets, funding and ledger integrity. */
import { sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	FiniteExecutionAuthorization,
	FiniteExecutionRevocation,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import {
	instant,
	isSame,
	jeq,
	jget,
	jinteger,
	jtype,
	jvalid,
	never,
	nowInstant,
	postgres,
} from "./historical-sql";

export function memberFence(org: string, subject: string, userId: string) {
	return sql`EXISTS (SELECT 1 FROM organization_members WHERE organization_id=${org} AND descope_user_id=${subject} AND user_id=${userId} AND status='active' AND role IN ('owner','admin'))`;
}
export function custodyFence(org: string, tediId: string, objectName: string) {
	return sql`EXISTS (SELECT 1 FROM tedis WHERE id=${tediId} AND organization_id=${org} AND isolate_agent_id=${objectName})`;
}

/**
 * Full fixed exposure-set proof shared by decision and finite-permit fences:
 * the stored set must equal the bound member list exactly, field by field.
 */
export function exposureSetFence(
	db: DbQueryClient,
	organizationId: string,
	tediId: string,
	membersJson: string,
	count: number,
): SQL {
	if (!postgres(db))
		return sql`(SELECT COUNT(*) FROM billing_historical_exposures WHERE organization_id=${organizationId} AND tedi_id=${tediId})=${count}
 AND NOT EXISTS (SELECT 1 FROM billing_historical_exposures e WHERE e.organization_id=${organizationId} AND e.tedi_id=${tediId}
 AND NOT EXISTS (SELECT 1 FROM json_each(${membersJson}) j WHERE json_extract(j.value,'$.id')=e.id AND json_extract(j.value,'$.hash')=e.request_hash AND json(json_extract(j.value,'$.payload'))=json(e.payload) AND json_extract(j.value,'$.objectId')=e.object_id AND json_extract(j.value,'$.generation')=e.generation AND json_extract(j.value,'$.snapshotId')=e.snapshot_id AND json_extract(j.value,'$.sourceHash')=e.source_hash AND json_extract(j.value,'$.objectName')=e.object_name))`;
	return sql`(SELECT COUNT(*) FROM billing_historical_exposures WHERE organization_id=${organizationId} AND tedi_id=${tediId})=${count}
 AND NOT EXISTS (SELECT 1 FROM billing_historical_exposures e WHERE e.organization_id=${organizationId} AND e.tedi_id=${tediId}
 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${membersJson}::text::jsonb) AS j(value) WHERE (j.value #>> '{id}')=e.id AND (j.value #>> '{hash}')=e.request_hash AND (j.value -> 'payload')=e.payload AND (j.value #>> '{objectId}')=e.object_id AND (j.value #>> '{generation}')::numeric=e.generation AND (j.value #>> '{snapshotId}')=e.snapshot_id AND (j.value #>> '{sourceHash}')=e.source_hash AND (j.value #>> '{objectName}')=e.object_name))`;
}

/** Full fixed recorded-row proof. No original name is replaced by current custody. */
export function finiteExposureFence(
	db: DbQueryClient,
	p: Pick<
		FiniteExecutionAuthorization,
		"organizationId" | "tediId" | "exposures" | "exposureOperations"
	>,
) {
	const facts = JSON.stringify(
		p.exposures.map((e, i) => ({
			exposure: e,
			operationId: p.exposureOperations[i]!.operationId,
		})),
	);
	if (!postgres(db))
		return sql`(SELECT COUNT(*) FROM billing_historical_exposures WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId})=${p.exposures.length}
 AND NOT EXISTS (SELECT 1 FROM billing_historical_exposures e WHERE e.organization_id=${p.organizationId} AND e.tedi_id=${p.tediId}
 AND NOT EXISTS (SELECT 1 FROM json_each(${facts}) j WHERE json_extract(j.value,'$.exposure.id')=e.id
 AND json(json_extract(j.value,'$.exposure'))=json(e.payload)
 AND json_extract(j.value,'$.operationId')=e.operation_id
 AND json_extract(j.value,'$.exposure.rootObjectName')=e.object_name
 AND json_extract(j.value,'$.exposure.objectId')=e.object_id
 AND json_extract(j.value,'$.exposure.generation')=e.generation
 AND json_extract(j.value,'$.exposure.snapshotId')=e.snapshot_id
 AND json_extract(j.value,'$.exposure.sourceHash')=e.source_hash
 AND json_extract(j.value,'$.exposure.requestHash')=e.request_hash
 AND json_extract(j.value,'$.exposure.observedBy')=e.observed_by
 AND json_extract(j.value,'$.exposure.observedUserId')=e.observed_user_id
 AND json_extract(j.value,'$.exposure.observedAt')=e.observed_at AND e.exposure='UNKNOWN'))`;
	return sql`(SELECT COUNT(*) FROM billing_historical_exposures WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId})=${p.exposures.length}
 AND NOT EXISTS (SELECT 1 FROM billing_historical_exposures e WHERE e.organization_id=${p.organizationId} AND e.tedi_id=${p.tediId}
 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${facts}::text::jsonb) AS j(value) WHERE (j.value #>> '{exposure,id}')=e.id
 AND (j.value -> 'exposure')=e.payload
 AND (j.value #>> '{operationId}')=e.operation_id
 AND (j.value #>> '{exposure,rootObjectName}')=e.object_name
 AND (j.value #>> '{exposure,objectId}')=e.object_id
 AND (j.value #>> '{exposure,generation}')::numeric=e.generation
 AND (j.value #>> '{exposure,snapshotId}')=e.snapshot_id
 AND (j.value #>> '{exposure,sourceHash}')=e.source_hash
 AND (j.value #>> '{exposure,requestHash}')=e.request_hash
 AND (j.value #>> '{exposure,observedBy}')=e.observed_by
 AND (j.value #>> '{exposure,observedUserId}')=e.observed_user_id
 AND (j.value #>> '{exposure,observedAt}')=e.observed_at AND e.exposure='UNKNOWN'))`;
}
export function finiteFundingFence(
	db: DbQueryClient,
	p: FiniteExecutionAuthorization,
	live: boolean,
) {
	const f = p.input.funding;
	return sql`EXISTS (SELECT 1 FROM billing_accounts a JOIN billing_plan_versions v ON v.id=a.plan_version_id
 WHERE a.organization_id=${p.organizationId} AND a.status=${f.status} AND a.billing_mode=${f.billingMode}
 AND a.entitlement_version=${f.entitlementVersion} AND a.plan_version_id=${f.planVersionId} AND v.version=${f.planVersion}
 AND ${instant(db, sql`a.period_start`)}=${instant(db, f.periodStart)} AND ${instant(db, sql`a.period_end`)}=${instant(db, f.periodEnd)}
 AND ${isSame(db, sql`a.stripe_environment`, sql`${f.stripeEnvironment}`)} AND ${nowInstant(db)}>=${instant(db, sql`a.period_start`)} AND ${nowInstant(db)}<${instant(db, sql`a.period_end`)}
 AND ${instant(db, p.recordedAt)}>=${instant(db, sql`a.period_start`)} AND ${instant(db, p.recordedAt)}<${instant(db, sql`a.period_end`)}
 AND ${instant(db, p.input.expiresAt)}<=${instant(db, sql`a.period_end`)}
 AND (${live ? 1 : 0}=0 OR ${nowInstant(db)}<${instant(db, p.input.expiresAt)}))`;
}
/** Every scalar driving CAS, revocation or identity must agree with immutable JSON. */
export function finiteEventRowFence(
	db: DbQueryClient,
	p: FiniteExecutionAuthorization | FiniteExecutionRevocation,
	alias?: "a",
) {
	const table = sql.identifier(alias ?? "billing_historical_decisions");
	const col = (name: string) => sql`${table}.${sql.identifier(name)}`;
	return sql`${col("id")}=${p.id} AND ${col("organization_id")}=${p.organizationId} AND ${col("tedi_id")}=${p.tediId}
 AND ${col("revision")}=${p.revision} AND ${col("kind")}=${p.kind} AND ${isSame(db, col("decision_id"), sql`${p.decisionId}`)}
 AND ${col("operation_id")}=${p.input.operationId} AND ${col("request_hash")}=${p.requestHash}
 AND ${col("recorded_by")}=${p.recordedBy} AND ${col("recorded_user_id")}=${p.recordedUserId} AND ${col("recorded_at")}=${p.recordedAt}
 AND ${jeq(db, col("payload"), null, p)}`;
}
/** Corrupt event projections must never hide supersession/revocation or redefine revision CAS. */
export function finiteLedgerConsistencyFence(
	db: DbQueryClient,
	org: string,
	tedi: string,
) {
	const h = sql`h.payload`;
	const field = (
		path: readonly string[],
		kind: "text" | "number" | "json" = "text",
	) => jget(db, h, path, kind);
	return sql`NOT EXISTS (SELECT 1 FROM billing_historical_decisions h
 WHERE ((h.organization_id=${org} AND h.tedi_id=${tedi})
 OR CASE WHEN ${jvalid(db, h)} THEN (${field(["organizationId"])}=${org} AND ${field(["tediId"])}=${tedi}) ELSE ${never(db)} END)
 AND CASE WHEN NOT ${jvalid(db, h)} THEN 1
 WHEN (${field(["authority"])}='finite_execution_permit' OR ${field(["input", "kind"])} IN ('authorize_fresh_execution','revoke_fresh_execution')) THEN
 CASE WHEN ${field(["authority"])}='finite_execution_permit' AND ${isSame(db, sql`h.id`, field(["id"]))}
 AND ${isSame(db, sql`h.organization_id`, field(["organizationId"]))} AND ${isSame(db, sql`h.tedi_id`, field(["tediId"]))}
 AND ${jinteger(db, h, ["revision"])} AND ${isSame(db, sql`h.revision`, field(["revision"], "number"))}
 AND ${jinteger(db, h, ["input", "expectedRevision"])} AND h.revision=${field(["input", "expectedRevision"], "number")}+1
 AND ${isSame(db, sql`h.kind`, field(["kind"]))} AND ${isSame(db, sql`h.decision_id`, field(["decisionId"]))}
 AND ${isSame(db, sql`h.operation_id`, field(["input", "operationId"]))} AND ${isSame(db, sql`h.request_hash`, field(["requestHash"]))}
 AND ${isSame(db, sql`h.recorded_by`, field(["recordedBy"]))} AND ${isSame(db, sql`h.recorded_user_id`, field(["recordedUserId"]))}
 AND ${isSame(db, sql`h.recorded_at`, field(["recordedAt"]))}
 AND ((h.kind='decision' AND ${jtype(db, h, ["input", "freshRootName"])}='string' AND length(${field(["input", "freshRootName"])})>0 AND ${jtype(db, h, ["decisionId"])}='null' AND ${field(["input", "kind"])}='authorize_fresh_execution')
 OR (h.kind='revocation' AND ${jtype(db, h, ["freshRootName"])}='string' AND length(${field(["freshRootName"])})>0 AND ${jtype(db, h, ["decisionId"])}='string' AND ${isSame(db, sql`h.decision_id`, field(["input", "authorizationId"]))} AND ${field(["input", "kind"])}='revoke_fresh_execution'))
 THEN 0 ELSE 1 END ELSE 0 END=1)`;
}
