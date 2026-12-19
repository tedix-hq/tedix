/** UNKNOWN custody facts and explicit finite human permission; never allocation or historical settlement. */
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import {
	billingHistoricalDecisions as schemaBillingHistoricalDecisions,
	billingHistoricalExposures as schemaBillingHistoricalExposures,
} from "../../schema/billing-provider-costs";
import {
	HistoricalExposureSchema,
	HistoricalExposureInputSchema,
	FiniteExecutionAuthorizationSchema,
	FiniteExecutionRevocationSchema,
	type FiniteExecutionAuthorization,
	type FiniteExecutionRevocation,
	type HistoricalExposure,
	type HistoricalFreshDecision,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import {
	custodyFence,
	exposureSetFence,
	finiteEventRowFence,
	finiteExposureFence,
	finiteFundingFence,
	finiteLedgerConsistencyFence,
	memberFence,
} from "./historical-fences";
import {
	getHistoricalDecisionOperation,
	listHistoricalExposures,
} from "./historical-exposure-reads";
import { historicalRequestHash } from "./historical-request-hash";
import {
	instant,
	isDifferent,
	isSame,
	jeq,
	jget,
	jvalid,
	never,
	nowInstant,
	nowPlusSeconds,
	postgres,
} from "./historical-sql";

export async function recordHistoricalExposure(
	db: DbQueryClient,
	input: { operationId: string; payload: HistoricalExposure },
) {
	const p = HistoricalExposureSchema.parse(input.payload);
	// The physical object_id selects the archived leaf; object_name remains the
	// canonical ROOT name. Selected original identity/path live explicitly in JSON.
	// Membership and canonical root-name custody are checked in the INSERT itself.
	const exposures = coreTable(db, schemaBillingHistoricalExposures);
	// Raw: FROM-less conditional INSERT ... SELECT ... WHERE <fences>; Drizzle cannot build it.
	await db.run(sql`INSERT INTO billing_historical_exposures
 (id,organization_id,tedi_id,object_id,object_name,generation,snapshot_id,source_hash,operation_id,request_hash,exposure,payload,observed_by,observed_user_id,observed_at)
 SELECT ${p.id},${p.organizationId},${p.tediId},${p.objectId},${p.rootObjectName},${p.generation},${p.snapshotId},${p.sourceHash},${input.operationId},${p.requestHash},'UNKNOWN',${jsonParameter(db, p)},${p.observedBy},${p.observedUserId},${p.observedAt}
 WHERE ${memberFence(p.organizationId, p.observedBy, p.observedUserId)} AND ${custodyFence(p.organizationId, p.tediId, p.rootObjectName)}
 ON CONFLICT DO NOTHING`);
	const [row] = await db
		.select()
		.from(exposures)
		.where(
			and(
				eq(exposures.organizationId, p.organizationId),
				eq(exposures.tediId, p.tediId),
				eq(exposures.operationId, input.operationId),
				eq(exposures.requestHash, p.requestHash),
				eq(exposures.objectId, p.objectId),
				eq(exposures.generation, p.generation),
				eq(exposures.snapshotId, p.snapshotId),
				eq(exposures.sourceHash, p.sourceHash),
				sql`${jget(db, exposures.payload, ["rootObjectId"])}=${p.rootObjectId} AND ${jget(db, exposures.payload, ["rootObjectName"])}=${p.rootObjectName} AND ${jget(db, exposures.payload, ["className"])}=${p.className} AND ${jget(db, exposures.payload, ["objectName"])}=${p.objectName} AND ${jeq(db, exposures.payload, ["targetPath"], p.targetPath)}`,
				memberFence(p.organizationId, p.observedBy, p.observedUserId),
				custodyFence(p.organizationId, p.tediId, p.rootObjectName),
			),
		)
		.limit(1);
	return row ?? null;
}
export async function recordHistoricalDecision(
	db: DbQueryClient,
	p: HistoricalFreshDecision,
	objectName: string,
	set: {
		rows: Awaited<ReturnType<typeof listHistoricalExposures>>;
		hash: string;
	},
) {
	const i = p.input;
	const parsed = set.rows.map((row) =>
		HistoricalExposureSchema.safeParse(row.payload),
	);
	if (parsed.some((value) => !value.success)) return null;
	const exposures = parsed.map((value) => value.data!);
	const rootExposures = exposures.filter(
		(value) => value.objectId === value.rootObjectId,
	);
	if (
		set.rows.some(
			(row, index) =>
				row.organizationId !== p.organizationId ||
				row.tediId !== p.tediId ||
				row.objectName !== objectName ||
				exposures[index]!.rootObjectName !== objectName ||
				row.objectId !== exposures[index]!.objectId ||
				row.generation !== exposures[index]!.generation ||
				row.snapshotId !== exposures[index]!.snapshotId ||
				row.sourceHash !== exposures[index]!.sourceHash ||
				row.requestHash !== exposures[index]!.requestHash,
		)
	)
		return null;
	if (
		p.kind === "decision" &&
		"objectId" in i &&
		(rootExposures.length === 0 ||
			exposures.some((value) => value.rootObjectId !== i.objectId))
	)
		return null;
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const [prior] = await db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, p.organizationId),
				eq(decisions.tediId, p.tediId),
				eq(decisions.operationId, i.operationId),
				memberFence(p.organizationId, p.recordedBy, p.recordedUserId),
				custodyFence(p.organizationId, p.tediId, objectName),
			),
		)
		.limit(1);
	if (prior) return prior.requestHash === p.requestHash ? prior : null;
	const members = JSON.stringify(
		set.rows.map((r) => ({
			id: r.id,
			hash: r.requestHash,
			payload: r.payload,
			objectId: r.objectId,
			generation: r.generation,
			snapshotId: r.snapshotId,
			sourceHash: r.sourceHash,
			objectName: r.objectName,
		})),
	);
	const fullSet = exposureSetFence(
		db,
		p.organizationId,
		p.tediId,
		members,
		set.rows.length,
	);
	let operationFence;
	if (p.kind === "decision" && "funding" in i) {
		const f = i.funding;
		if (
			set.rows.length === 0 ||
			set.hash !== i.exposureSetHash ||
			rootExposures.some((r) => i.permittedGeneration <= r.generation) ||
			p.revision !== i.expectedRevision + 1 ||
			f.accountId !== p.organizationId ||
			Date.parse(i.expiresAt) <= Date.parse(p.recordedAt) ||
			Date.parse(i.expiresAt) > Date.parse(f.periodEnd)
		)
			return null;
		operationFence = sql`${fullSet} AND EXISTS (
  SELECT 1 FROM billing_accounts a JOIN billing_plan_versions v ON v.id=a.plan_version_id
  WHERE a.organization_id=${p.organizationId} AND a.status=${f.status} AND a.billing_mode=${f.billingMode}
  AND a.entitlement_version=${f.entitlementVersion} AND a.plan_version_id=${f.planVersionId} AND v.version=${f.planVersion}
  AND ${instant(db, sql`a.period_start`)}=${instant(db, f.periodStart)} AND ${instant(db, sql`a.period_end`)}=${instant(db, f.periodEnd)} AND ${isSame(db, sql`a.stripe_environment`, sql`${f.stripeEnvironment}`)}
  AND ${instant(db, sql`a.period_start`)}<=${instant(db, p.recordedAt)} AND ${instant(db, sql`a.period_end`)}>${instant(db, p.recordedAt)}
  AND ${instant(db, i.expiresAt)}<=${instant(db, sql`a.period_end`)} AND ${nowInstant(db)}<${instant(db, i.expiresAt)} AND ${nowInstant(db)}>=${instant(db, sql`a.period_start`)} AND ${nowInstant(db)}<${instant(db, sql`a.period_end`)})`;
	} else if (
		p.kind === "revocation" &&
		"decisionId" in i &&
		p.decisionId === i.decisionId &&
		p.revision === i.expectedRevision + 1
	) {
		operationFence = sql`EXISTS (SELECT 1 FROM billing_historical_decisions original WHERE original.id=${p.decisionId} AND original.organization_id=${p.organizationId} AND original.tedi_id=${p.tediId} AND original.kind='decision' AND ${jget(db, sql`original.payload`, ["authority"])}='records_only')
  AND NOT EXISTS (SELECT 1 FROM billing_historical_decisions r WHERE r.organization_id=${p.organizationId} AND r.tedi_id=${p.tediId} AND r.decision_id=${p.decisionId} AND r.kind='revocation')`;
	} else return null;
	// Raw: FROM-less conditional INSERT ... SELECT ... WHERE <fences>; Drizzle cannot build it.
	await db.run(sql`INSERT INTO billing_historical_decisions (id,organization_id,tedi_id,revision,kind,decision_id,operation_id,request_hash,payload,recorded_by,recorded_user_id,recorded_at)
 SELECT ${p.id},${p.organizationId},${p.tediId},${p.revision},${p.kind},${p.decisionId},${i.operationId},${p.requestHash},${jsonParameter(db, p)},${p.recordedBy},${p.recordedUserId},${p.recordedAt}
 WHERE ${memberFence(p.organizationId, p.recordedBy, p.recordedUserId)} AND ${custodyFence(p.organizationId, p.tediId, objectName)}
 AND COALESCE((SELECT MAX(revision) FROM billing_historical_decisions WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId}),0)=${i.expectedRevision}
 AND ${operationFence} ON CONFLICT DO NOTHING`);
	// An exact retry returns the ORIGINAL event, even if expired/revoked; never renews it.
	const [row] = await db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, p.organizationId),
				eq(decisions.tediId, p.tediId),
				eq(decisions.operationId, i.operationId),
				eq(decisions.requestHash, p.requestHash),
				memberFence(p.organizationId, p.recordedBy, p.recordedUserId),
				custodyFence(p.organizationId, p.tediId, objectName),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Exact readback within unchanged custody/funding is evidence only, even expired/revoked; never renewal. */
export async function readFiniteExecutionAuthorizationForHuman(
	db: DbQueryClient,
	p: FiniteExecutionAuthorization,
) {
	p = FiniteExecutionAuthorizationSchema.parse(p);
	if (
		p.requestHash !==
			(await historicalRequestHash([
				p.organizationId,
				p.recordedBy,
				p.recordedUserId,
				p.input,
			])) ||
		p.input.exposureSetHash !==
			(await historicalRequestHash(
				p.exposures.map((e) => [e.id, e.requestHash]),
			))
	)
		return null;
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const [row] = await db
		.select()
		.from(decisions)
		.where(
			and(
				finiteEventRowFence(db, p),
				memberFence(p.organizationId, p.recordedBy, p.recordedUserId),
				custodyFence(p.organizationId, p.tediId, p.input.freshRootName),
				finiteExposureFence(db, p),
				finiteFundingFence(db, p, false),
			),
		)
		.limit(1);
	return row ?? null;
}
export async function recordFiniteExecutionAuthorization(
	db: DbQueryClient,
	p: FiniteExecutionAuthorization,
) {
	p = FiniteExecutionAuthorizationSchema.parse(p);
	if (
		p.requestHash !==
			(await historicalRequestHash([
				p.organizationId,
				p.recordedBy,
				p.recordedUserId,
				p.input,
			])) ||
		p.input.funding.accountId !== p.organizationId ||
		p.revision !== p.input.expectedRevision + 1 ||
		p.input.exposureSetHash !==
			(await historicalRequestHash(
				p.exposures.map((e) => [e.id, e.requestHash]),
			))
	)
		return null;
	const prior = await getHistoricalDecisionOperation(
		db,
		p.organizationId,
		p.tediId,
		p.input.operationId,
	);
	if (prior) {
		const parsed = FiniteExecutionAuthorizationSchema.safeParse(prior.payload);
		return parsed.success && prior.requestHash === p.requestHash
			? readFiniteExecutionAuthorizationForHuman(db, parsed.data)
			: null;
	}
	// Raw: FROM-less conditional INSERT ... SELECT ... WHERE <fences>; Drizzle cannot build it.
	await db.run(sql`INSERT INTO billing_historical_decisions (id,organization_id,tedi_id,revision,kind,decision_id,operation_id,request_hash,payload,recorded_by,recorded_user_id,recorded_at)
 SELECT ${p.id},${p.organizationId},${p.tediId},${p.revision},'decision',NULL,${p.input.operationId},${p.requestHash},${jsonParameter(db, p)},${p.recordedBy},${p.recordedUserId},${p.recordedAt}
 WHERE ${memberFence(p.organizationId, p.recordedBy, p.recordedUserId)} AND ${custodyFence(p.organizationId, p.tediId, p.input.freshRootName)}
 AND ${finiteLedgerConsistencyFence(db, p.organizationId, p.tediId)}
 AND COALESCE((SELECT MAX(revision) FROM billing_historical_decisions WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId}),0)=${p.input.expectedRevision}
 AND ${finiteExposureFence(db, p)} AND ${finiteFundingFence(db, p, true)} ON CONFLICT DO NOTHING`);
	return readFiniteExecutionAuthorizationForHuman(db, p);
}
export async function recordFiniteExecutionRevocation(
	db: DbQueryClient,
	p: FiniteExecutionRevocation,
) {
	p = FiniteExecutionRevocationSchema.parse(p);
	if (
		p.revision !== p.input.expectedRevision + 1 ||
		p.requestHash !==
			(await historicalRequestHash([
				p.organizationId,
				p.recordedBy,
				p.recordedUserId,
				p.input,
			]))
	)
		return null;
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const original = await db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.id, p.decisionId),
				eq(decisions.organizationId, p.organizationId),
				eq(decisions.tediId, p.tediId),
			),
		)
		.limit(1);
	const grant = FiniteExecutionAuthorizationSchema.safeParse(
		original[0]?.payload,
	);
	if (
		!grant.success ||
		grant.data.input.freshRootName !== p.freshRootName ||
		grant.data.input.freshRootId !== p.freshRootId
	)
		return null;
	const prior = await getHistoricalDecisionOperation(
		db,
		p.organizationId,
		p.tediId,
		p.input.operationId,
	);
	let retained = p;
	if (prior) {
		const parsed = FiniteExecutionRevocationSchema.safeParse(prior.payload);
		if (
			!parsed.success ||
			prior.requestHash !== p.requestHash ||
			parsed.data.recordedBy !== p.recordedBy ||
			parsed.data.recordedUserId !== p.recordedUserId ||
			parsed.data.freshRootName !== p.freshRootName ||
			parsed.data.freshRootId !== p.freshRootId ||
			JSON.stringify(parsed.data.input) !== JSON.stringify(p.input)
		)
			return null;
		retained = parsed.data;
	}
	// Revocation remains possible after funding/permit expiry; it allocates nothing.
	// Raw: FROM-less conditional INSERT ... SELECT ... WHERE <fences>; Drizzle cannot build it.
	if (!prior)
		await db.run(sql`INSERT INTO billing_historical_decisions (id,organization_id,tedi_id,revision,kind,decision_id,operation_id,request_hash,payload,recorded_by,recorded_user_id,recorded_at)
 SELECT ${p.id},${p.organizationId},${p.tediId},${p.revision},'revocation',${p.decisionId},${p.input.operationId},${p.requestHash},${jsonParameter(db, p)},${p.recordedBy},${p.recordedUserId},${p.recordedAt}
 WHERE ${memberFence(p.organizationId, p.recordedBy, p.recordedUserId)} AND ${custodyFence(p.organizationId, p.tediId, p.freshRootName)}
 AND ${finiteLedgerConsistencyFence(db, p.organizationId, p.tediId)}
 AND COALESCE((SELECT MAX(revision) FROM billing_historical_decisions WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId}),0)=${p.input.expectedRevision}
 AND EXISTS (SELECT 1 FROM billing_historical_decisions WHERE ${finiteEventRowFence(db, grant.data)})
 AND NOT EXISTS (SELECT 1 FROM billing_historical_decisions WHERE organization_id=${p.organizationId} AND tedi_id=${p.tediId} AND kind='revocation' AND decision_id=${p.decisionId}) ON CONFLICT DO NOTHING`);
	const [row] = await db
		.select()
		.from(decisions)
		.where(
			and(
				finiteEventRowFence(db, retained),
				sql`EXISTS (SELECT 1 FROM billing_historical_decisions a WHERE ${finiteEventRowFence(db, grant.data, "a")})`,
				memberFence(p.organizationId, p.recordedBy, p.recordedUserId),
				custodyFence(p.organizationId, p.tediId, p.freshRootName),
			),
		)
		.limit(1);
	return row && FiniteExecutionRevocationSchema.safeParse(row.payload).success
		? row
		: null;
}
/** Owning policy predicate for later atomic admission; B must also verify genuine accepted origin and ordinary funding. A does not invoke provider admission. */
export async function finiteExecutionEligibilityPredicate(
	db: DbQueryClient,
	p: FiniteExecutionAuthorization,
	origin: {
		rootObjectId: string;
		rootObjectName: string;
		rootGeneration: number;
		objectId: string;
		className: string;
		generation: number;
		settlementMode: string;
		sendBefore: string;
	},
) {
	p = FiniteExecutionAuthorizationSchema.parse(p);
	if (
		p.requestHash !==
			(await historicalRequestHash([
				p.organizationId,
				p.recordedBy,
				p.recordedUserId,
				p.input,
			])) ||
		p.input.exposureSetHash !==
			(await historicalRequestHash(
				p.exposures.map((e) => [e.id, e.requestHash]),
			))
	)
		return sql`0=1`;
	const root = origin.className === "AgentTediDO";
	const scope = root
		? origin.objectId === p.input.freshRootId &&
			origin.generation === p.input.executionGeneration
		: origin.objectId !== p.input.freshRootId &&
			p.input.leafScopes.some(
				(s) =>
					s.className === origin.className &&
					s.generations.includes(origin.generation),
			);
	const local =
		scope &&
		origin.rootObjectId === p.input.freshRootId &&
		origin.rootObjectName === p.input.freshRootName &&
		origin.rootGeneration === p.input.executionGeneration &&
		origin.settlementMode === p.input.funding.settlementMode;
	return sql`${local ? 1 : 0}=1 AND ${finiteLedgerConsistencyFence(db, p.organizationId, p.tediId)} AND ${custodyFence(p.organizationId, p.tediId, p.input.freshRootName)} AND ${finiteExposureFence(db, p)} AND ${finiteFundingFence(db, p, true)}
 AND ${memberFence(p.organizationId, p.recordedBy, p.recordedUserId)} AND EXISTS (SELECT 1 FROM billing_historical_decisions a WHERE ${finiteEventRowFence(db, p, "a")})
 AND NOT EXISTS (SELECT 1 FROM billing_historical_decisions r WHERE r.organization_id=${p.organizationId} AND r.tedi_id=${p.tediId} AND r.kind='revocation' AND r.decision_id=${p.id})
 AND NOT EXISTS (SELECT 1 FROM billing_historical_decisions a WHERE a.organization_id=${p.organizationId} AND a.tedi_id=${p.tediId} AND a.kind='decision' AND a.revision>${p.revision} AND ${jget(db, sql`a.payload`, ["authority"])}='finite_execution_permit' AND ${jget(db, sql`a.payload`, ["input", "freshRootName"])}=${p.input.freshRootName})
 AND ${instant(db, origin.sendBefore)}>${nowInstant(db)} AND ${instant(db, origin.sendBefore)}<=${instant(db, p.input.expiresAt)}
 AND ${instant(db, origin.sendBefore)}<=${nowPlusSeconds(db, p.input.maxSendDurationSeconds)}`;
}

export async function getFiniteExecutionAuthorization(
	db: DbQueryClient,
	org: string,
	tediId: string,
	id: string,
) {
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const [row] = await db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.id, id),
				eq(decisions.organizationId, org),
				eq(decisions.tediId, tediId),
				eq(decisions.kind, "decision"),
			),
		)
		.limit(1);
	const parsed = FiniteExecutionAuthorizationSchema.safeParse(row?.payload);
	if (
		!parsed.success ||
		parsed.data.requestHash !==
			(await historicalRequestHash([
				parsed.data.organizationId,
				parsed.data.recordedBy,
				parsed.data.recordedUserId,
				parsed.data.input,
			]))
	)
		return null;
	const [verified] = await db
		.select()
		.from(decisions)
		.where(finiteEventRowFence(db, parsed.data))
		.limit(1);
	return verified ?? null;
}

/** Sticky selection follows canonical NAME; physical identity is asserted or retained, never SQL-derived. */
function nativeExecutionRequiresFinitePermitSql(
	origin: import("@tedix/api-contract/schemas/provider-execution-origin").ProviderExecutionOrigin,
	verifiedCurrentRoot = false,
	db?: object,
) {
	const store = db ?? {};
	const org = origin.root.owner.orgId,
		tedi = origin.root.owner.tediId,
		name = origin.root.objectName;
	const permitKind = postgres(store)
		? sql`((d.payload #>> '{authority}')='finite_execution_permit' OR (d.payload #>> '{input,kind}') IN ('authorize_fresh_execution','revoke_fresh_execution'))
 AND ((d.payload #>> '{input,freshRootName}')=${name} OR (d.payload #>> '{freshRootName}')=${name})`
		: sql`CASE WHEN json_valid(d.payload)=1 THEN
 (json_extract(d.payload,'$.authority')='finite_execution_permit' OR json_extract(d.payload,'$.input.kind') IN ('authorize_fresh_execution','revoke_fresh_execution'))
 AND (json_extract(d.payload,'$.input.freshRootName')=${name} OR json_extract(d.payload,'$.freshRootName')=${name}) ELSE 0 END`;
	const exposureCheck = postgres(store)
		? sql`(e.payload #>> '{className}')='AgentTediDO' AND CASE WHEN jsonb_typeof(e.payload #> '{targetPath}')='array' THEN jsonb_array_length(e.payload #> '{targetPath}') END=0`
		: sql`CASE WHEN json_valid(e.payload)=1 THEN json_extract(e.payload,'$.className')='AgentTediDO' AND json_array_length(e.payload,'$.targetPath')=0 ELSE 1 END`;
	return sql`(${origin.root.generation > 0 || origin.selected.generation > 0 ? 1 : 0}=1
 OR EXISTS (SELECT 1 FROM billing_historical_decisions d WHERE d.organization_id=${org} AND d.tedi_id=${tedi}
 AND ${permitKind})
 OR (${verifiedCurrentRoot ? 1 : 0}=0 AND EXISTS (SELECT 1 FROM billing_historical_exposures e WHERE e.organization_id=${org} AND e.tedi_id=${tedi}
 AND ${exposureCheck})))`;
}
/** SQL-time enforcement only; the assertion's genuine local capture is a separate caller obligation. */
export async function nativeExecutionEligibilityPredicate(
	db: DbQueryClient,
	origin: import("@tedix/api-contract/schemas/provider-execution-origin").ProviderExecutionOrigin,
	authorization: FiniteExecutionAuthorization | null,
	window: { authorizedAt: string; sendBefore: string; settlementMode: string },
) {
	const { ProviderExecutionOriginSchema } =
		await import("@tedix/api-contract/schemas/provider-execution-origin");
	origin = ProviderExecutionOriginSchema.parse(origin);
	const org = origin.root.owner.orgId,
		tedi = origin.root.owner.tediId;
	const canonical = custodyFence(org, tedi, origin.root.objectName);
	const integrity = sql`${finiteLedgerConsistencyFence(db, org, tedi)} AND NOT EXISTS (
 SELECT 1 FROM billing_historical_exposures e WHERE CASE WHEN ${jvalid(db, sql`e.payload`)} THEN
 ${jget(db, sql`e.payload`, ["organizationId"])}=${org} AND ${jget(db, sql`e.payload`, ["tediId"])}=${tedi}
 AND (${isDifferent(db, sql`e.organization_id`, sql`${org}`)} OR ${isDifferent(db, sql`e.tedi_id`, sql`${tedi}`)}) ELSE ${never(db)} END)`;
	// Verify original input digests and freeze every scalar/payload before allowing a root exemption.
	const rows = await listHistoricalExposures(db, org, tedi);
	const verified: HistoricalExposure[] = [];
	for (const row of rows) {
		const parsed = HistoricalExposureSchema.safeParse(row.payload);
		if (
			!parsed.success ||
			parsed.data.organizationId !== org ||
			parsed.data.tediId !== tedi
		)
			return sql`0=1`;
		const e = parsed.data;
		const originalInput = HistoricalExposureInputSchema.parse({
			tediId: tedi,
			operationId: row.operationId,
			rootObjectId: e.rootObjectId,
			objectId: e.objectId,
			targetPath: e.targetPath,
			expectedGeneration: e.generation,
			snapshotId: e.snapshotId,
			sourceHash: e.sourceHash,
		});
		if (
			e.requestHash !==
			(await historicalRequestHash([
				org,
				e.observedBy,
				e.observedUserId,
				originalInput,
			]))
		)
			return sql`0=1`;
		verified.push(e);
	}
	const exposures = finiteExposureFence(db, {
		organizationId: org,
		tediId: tedi,
		exposures: verified,
		exposureOperations: rows.map((r) => ({
			id: r.id,
			operationId: r.operationId,
		})),
	});
	const currentRoot = verified.some(
		(e) =>
			e.className === "AgentTediDO" &&
			e.targetPath.length === 0 &&
			e.rootObjectName === origin.root.objectName &&
			e.rootObjectId === origin.root.owner.objectId,
	);
	if (!authorization)
		return sql`${origin.kind === "unselected_native" ? 1 : 0}=1 AND ${canonical} AND ${integrity} AND ${exposures}
 AND NOT ${nativeExecutionRequiresFinitePermitSql(origin, currentRoot, db)} AND ${instant(db, window.sendBefore)}>${nowInstant(db)}`;
	authorization = FiniteExecutionAuthorizationSchema.parse(authorization);
	const duration =
		Date.parse(window.sendBefore) - Date.parse(window.authorizedAt);
	const valid =
		origin.kind === "accepted_native" &&
		authorization.organizationId === org &&
		authorization.tediId === tedi &&
		Number.isFinite(duration) &&
		duration > 0 &&
		duration <= authorization.input.maxSendDurationSeconds * 1000 &&
		Date.parse(window.sendBefore) <=
			Date.parse(authorization.input.expiresAt) &&
		Date.parse(window.sendBefore) <=
			Date.parse(authorization.input.funding.periodEnd);
	const finite = await finiteExecutionEligibilityPredicate(db, authorization, {
		rootObjectId: origin.root.owner.objectId,
		rootObjectName: origin.root.objectName,
		rootGeneration: origin.root.generation,
		objectId: origin.selected.owner.objectId,
		className: origin.selected.className,
		generation: origin.selected.generation,
		settlementMode: window.settlementMode,
		sendBefore: window.sendBefore,
	});
	return sql`${valid ? 1 : 0}=1 AND ${canonical} AND ${integrity} AND ${exposures} AND ${finite}`;
}
