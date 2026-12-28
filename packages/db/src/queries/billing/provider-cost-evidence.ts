import { and, eq, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { pgTextArray } from "../../core-store/pg-sql";
import type { tediCallCosts as archivedCallCosts } from "../../schema/tedi-usage";
import { billingUsageQuarantines as partitionQuarantines } from "../../schema/billing-usage";
import type { billingProviderCostEvidenceVersions as evidenceType } from "../../schema/billing-provider-costs";
import {
	billingProviderCostEvidenceVersions as evidence,
	billingUsageQuarantines,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import { providerExecutionAttempts } from "../../schema-pg/tables/routing";
import { tediCallCosts } from "../../schema-pg/tables/tedis";
import {
	workAdmissions,
	workApprovalDecisions as decisions,
	workApprovalProposals as proposals,
	workAttempts as attemptsTable,
	workItems as items,
	workResourceRequirements as requirementsTable,
	workResourceReservations as reservationsTable,
} from "../../schema-pg/tables/work";
import { getLogStores } from "../../log-stores";
import { findLogArchiveRow } from "../../utils/log-archive";
import { LOG_ARCHIVE_PLATFORM_OWNER } from "../../utils/log-archive-catalog";
import { readLogStores, mergeLogStoreRows } from "../../utils/log-store";
import { getProviderExecutionsByIds } from "../provider-executions";
import {
	castTo,
	type CoreTable,
	pgCast,
	pgColumnType,
} from "./snapshot-json-sql";
import type { DbQueryClient } from "../../query-client";

export type NewProviderCostEvidenceRow = typeof evidenceType.$inferInsert;

export async function getProviderCostEvidenceSource(
	db: DbClient,
	organizationId: string,
	sourceCallId: string,
) {
	return (
		(
			await db
				.select()
				.from(tediCallCosts)
				.where(
					and(
						eq(tediCallCosts.orgId, organizationId),
						eq(tediCallCosts.id, sourceCallId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
/** Raw persisted canonical bytes are compared again by the INSERT, never reserialized. */
export async function getProviderCostEvidenceApproval(
	db: DbClient,
	organizationId: string,
	proposalId: string,
	decisionId: string,
) {
	const rows = await db
		.select({
			proposal: proposals,
			decision: decisions,
			rawProposal: sql<string>`CAST(${proposals.proposal} AS TEXT)`,
		})
		.from(proposals)
		.innerJoin(decisions, eq(decisions.proposalId, proposals.id))
		.where(
			and(
				eq(proposals.orgId, organizationId),
				eq(proposals.id, proposalId),
				eq(decisions.id, decisionId),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}
export async function getProviderCostEvidenceAuthorityBundle(
	db: DbClient,
	organizationId: string,
	workId: string,
	attemptId: string | null,
) {
	const [work, attempts, requirements] = await Promise.all([
		db
			.select({
				id: items.id,
				orgId: items.orgId,
				version: items.version,
				disposition: items.disposition,
				admissionSpecRevision: items.admissionSpecRevision,
				requiredAuthorities: items.requiredAuthorities,
			})
			.from(items)
			.where(and(eq(items.orgId, organizationId), eq(items.id, workId)))
			.limit(1),
		attemptId
			? db
					.select()
					.from(attemptsTable)
					.where(
						and(
							eq(attemptsTable.orgId, organizationId),
							eq(attemptsTable.workItemId, workId),
							eq(attemptsTable.id, attemptId),
						),
					)
					.limit(1)
			: [],
		db
			.select()
			.from(requirementsTable)
			.where(
				and(
					eq(requirementsTable.orgId, organizationId),
					eq(requirementsTable.workItemId, workId),
				),
			),
	]);
	const attempt = attempts[0] ?? null;
	const [admissions, resources] = attempt?.admissionId
		? await Promise.all([
				db
					.select()
					.from(workAdmissions)
					.where(
						and(
							eq(workAdmissions.orgId, organizationId),
							eq(workAdmissions.id, attempt.admissionId),
						),
					)
					.limit(1),
				db
					.select()
					.from(reservationsTable)
					.where(
						and(
							eq(reservationsTable.orgId, organizationId),
							eq(reservationsTable.admissionId, attempt.admissionId),
						),
					),
			])
		: [[], []];
	return {
		work: work[0] ?? null,
		attempt,
		admission: admissions[0] ?? null,
		requirements,
		resources,
	};
}
export async function getProviderCostEvidenceByIdempotency(
	db: DbClient,
	organizationId: string,
	idempotencyDigest: string,
) {
	return (
		(
			await db
				.select()
				.from(evidence)
				.where(
					and(
						eq(evidence.originalOrgId, organizationId),
						eq(evidence.idempotencyDigest, idempotencyDigest),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
export async function getProviderCostEvidenceCurrent(
	db: DbClient,
	organizationId: string,
	sourceCallId: string,
) {
	return (
		(
			await db
				.select()
				.from(evidence)
				.where(
					and(
						eq(evidence.originalOrgId, organizationId),
						eq(evidence.sourceCallId, sourceCallId),
						sql`NOT EXISTS (SELECT 1 FROM billing_provider_cost_evidence_versions child WHERE child.supersedes_evidence_version_id = ${evidence.id})`,
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
export async function getProviderCostEvidenceRelationships(
	db: DbClient,
	source: Pick<
		typeof archivedCallCosts.$inferSelect,
		"orgId" | "executionId" | "billingReservationId" | "gatewayLogId"
	>,
) {
	const [execution, reservation, quarantine] = await Promise.all([
		source.executionId
			? getProviderExecutionsByIds(db, [source.executionId])
			: [],
		(() => {
			if (!source.billingReservationId) return [];
			return db
				.select()
				.from(billingUsageReservations)
				.where(eq(billingUsageReservations.id, source.billingReservationId))
				.limit(1);
		})(),
		(async () => {
			const readCore = (store: DbQueryClient) =>
				store
					.select()
					.from(billingUsageQuarantines)
					.where(eq(billingUsageQuarantines.gatewayLogId, source.gatewayLogId))
					.limit(1);
			const main = getLogStores(db)?.main;
			const pages = await readLogStores(db, (store) =>
				store === main
					? readCore(store)
					: store
							.select()
							.from(partitionQuarantines)
							.where(eq(partitionQuarantines.gatewayLogId, source.gatewayLogId))
							.limit(1),
			);
			if (!pages) return readCore(db);
			const rows = mergeLogStoreRows(pages);
			if (rows.length) return rows;
			// Quarantined usage can predate its organization attribution.
			for (const ownerId of [source.orgId, LOG_ARCHIVE_PLATFORM_OWNER]) {
				if (!ownerId) continue;
				const row = await findLogArchiveRow<
					typeof billingUsageQuarantines.$inferSelect
				>(
					getLogStores(db)?.archives ?? [],
					{ table: "billing_usage_quarantines", ownerId },
					(row) => row.gatewayLogId === source.gatewayLogId,
					{ gateway_log_id: { in: [source.gatewayLogId] } },
				);
				if (row) return [row];
			}
			return [];
		})(),
	]);
	return {
		executionSnapshot: execution[0] ?? null,
		reservationSnapshot: reservation[0] ?? null,
		quarantineSnapshot: quarantine[0] ?? null,
	};
}
export async function providerCostEvidenceIdentityDigest(
	originalOrgId: string,
	sourceGatewayId: string,
	gatewayLogId: string,
	sourceCallId: string,
) {
	const values = [originalOrgId, sourceGatewayId, gatewayLogId, sourceCallId];
	if (values.some((v) => typeof v !== "string" || !v.length))
		throw new Error("Missing original identity");
	const bytes = new TextEncoder().encode(
		JSON.stringify([
			"tedix.billing.provider-cost-evidence.original-source.v1",
			...values,
		]),
	);
	return Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
		(v) => v.toString(16).padStart(2, "0"),
	).join("");
}
export interface AppendProviderCostEvidenceParams {
	row: NewProviderCostEvidenceRow;
	rawProposal: string;
	proposalVersion: number;
	authorityKey: string;
	designatedApproverType: "user" | "tedi";
	designatedApproverId: string;
	clientRecordId: string;
	externalSessionKey: string;
	requestDeadlineAt: string;
	/** Complete source and relationship rows read by this same database client. */
	source:
		| typeof archivedCallCosts.$inferSelect
		| typeof tediCallCosts.$inferSelect;
	executionSnapshot: Record<string, unknown> | null;
	reservationSnapshot: Record<string, unknown> | null;
	quarantineSnapshot: Record<string, unknown> | null;
}

/** One statement per record. Every fence is checked at INSERT time. */
export function buildAppendProviderCostEvidenceStatement(
	db: DbClient,
	p: AppendProviderCostEvidenceParams,
) {
	const columns = getColumns(evidence);
	// Retained source snapshots can predate the Postgres sequence.
	const { sequence: _sequence, ...sourceColumns } = getColumns(tediCallCosts);
	if (Object.keys(sourceColumns).some((key) => !Object.hasOwn(p.source, key)))
		throw new Error("Incomplete original source snapshot");
	const payload = {
		row: p.row,
		source: p.source,
		execution: p.executionSnapshot,
		reservation: p.reservationSnapshot,
		quarantine: p.quarantineSnapshot,
		rawProposal: p.rawProposal,
		proposalVersion: p.proposalVersion,
		authorityKey: p.authorityKey,
		approverType: p.designatedApproverType,
		approverId: p.designatedApproverId,
		clientRecordId: p.clientRecordId,
		externalSessionKey: p.externalSessionKey,
		requestDeadlineAt: p.requestDeadlineAt,
	};
	const document = sql`payload.value`;
	// Paths are generated solely from static schema property names.
	const j = (path: string) => {
		if (!/^\$\.[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/.test(path))
			throw new Error("Invalid internal snapshot path");
		return sql`(${document} #>> ${pgTextArray(path.slice(2).split("."))}::text[])`;
	};
	const jCast = (path: string, type: string) => castTo(j(path), type);
	const jColumn = (path: string, table: CoreTable, key: string) => {
		const type = pgCast(pgColumnType(table, key));
		return type ? castTo(j(path), type) : j(path);
	};
	const nullSafeEq = (
		left: ReturnType<typeof sql>,
		right: ReturnType<typeof sql>,
	) => sql`${left} IS NOT DISTINCT FROM ${right}`;
	const afterNow = (value: ReturnType<typeof sql>) =>
		sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN CASE WHEN ${value} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END END > now()`;
	const relationship = (
		table:
			| typeof providerExecutionAttempts
			| typeof billingUsageReservations
			| typeof billingUsageQuarantines,
		alias: string,
		snapshot: string,
		idColumn: string,
		sourceColumn: string,
	) => {
		const fence = sql.join(
			Object.entries(getColumns(table)).map(([key, column]) =>
				nullSafeEq(
					sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`,
					jColumn(`$.${snapshot}.${key}`, table, key),
				),
			),
			sql` AND `,
		);
		const absent =
			snapshot === "quarantine"
				? sql`NOT EXISTS (SELECT 1 FROM ${table} ${sql.identifier(alias)} WHERE ${sql.identifier(alias)}.${sql.identifier(idColumn)} = source.${sql.identifier(sourceColumn)})`
				: sql`source.${sql.identifier(sourceColumn)} IS NULL`;
		return sql`((${j(`$.${snapshot}`)} IS NULL AND ${absent}) OR EXISTS (SELECT 1 FROM ${table} ${sql.identifier(alias)} WHERE ${sql.identifier(alias)}.${sql.identifier(idColumn)} = source.${sql.identifier(sourceColumn)} AND ${fence}))`;
	};
	const sourceFence = sql.join(
		Object.entries(sourceColumns).map(([key, column]) =>
			nullSafeEq(
				sql`source.${sql.identifier(column.name)}`,
				jColumn(`$.source.${key}`, tediCallCosts, key),
			),
		),
		sql` AND `,
	);
	// Drizzle cannot build this conditional INSERT ... SELECT with the payload CTE.
	const names = sql.join(
		Object.values(columns).map((c) => sql.identifier(c.name)),
		sql`, `,
	);
	const values = sql.join(
		Object.keys(columns).map((key) => jColumn(`$.row.${key}`, evidence, key)),
		sql`, `,
	);
	const requiredAuthority = sql`jsonb_array_elements_text(work.required_authorities) AS required_authority(value)`;
	const proposalMatch = sql`proposal.proposal = ${jCast("$.rawProposal", "jsonb")}`;
	return db.run(sql`WITH payload(value) AS (SELECT ${sql.param(payload, evidence.originalSourceSnapshot)}::jsonb)
	INSERT INTO billing_provider_cost_evidence_versions (${names}) SELECT ${values} FROM payload
	WHERE ${j("$.row.createdByActorType")} = 'external_agent' AND ${afterNow(j("$.requestDeadlineAt"))} AND ${afterNow(j("$.row.financialManifestSnapshot.expiresAt"))} AND EXISTS (SELECT 1 FROM tedi_call_costs source WHERE ${sourceFence}
	AND source.org_id = ${j("$.row.originalOrgId")} AND source.id = ${j("$.row.sourceCallId")}
	AND source.gateway_id = ${j("$.row.sourceGatewayId")} AND source.gateway_log_id = ${j("$.row.gatewayLogId")}
	AND ${relationship(providerExecutionAttempts, "execution", "execution", "id", "provider_execution_id")}
	AND ${relationship(billingUsageReservations, "reservation", "reservation", "id", "billing_reservation_id")}
	AND ${relationship(billingUsageQuarantines, "quarantine", "quarantine", "gateway_log_id", "gateway_log_id")}
	AND (source.cost_basis = 'unknown' OR source.data_quality = 'quarantined_no_pricing')
	AND NOT EXISTS (SELECT 1 FROM billing_usage_charges charge WHERE charge.organization_id = source.org_id AND
	(charge.gateway_log_id = source.gateway_log_id OR charge.reservation_id = source.billing_reservation_id OR charge.provider_usage_id = source.id))
	AND NOT EXISTS (SELECT 1 FROM billing_provider_reconciliations reconciliation WHERE reconciliation.provider = source.provider
	AND reconciliation.provider_resource = coalesce(source.provider_resource, '') AND reconciliation.period_start <= source.snapshot_at
	AND reconciliation.period_end > source.snapshot_at AND reconciliation.status IN ('matched','approved')))
	AND EXISTS (SELECT 1 FROM work_items work
	JOIN work_approval_proposals proposal ON proposal.work_item_id = work.id AND proposal.org_id = work.org_id
	JOIN work_approval_decisions decision ON decision.proposal_id = proposal.id
	JOIN work_attempts attempt ON attempt.work_item_id = work.id AND attempt.org_id = work.org_id
	JOIN work_admissions admission ON admission.id = attempt.admission_id AND admission.work_item_id = work.id AND admission.org_id = work.org_id
	JOIN external_agent_principals principal ON principal.id = attempt.executor_id AND principal.organization_id = work.org_id
	JOIN external_agent_sessions session ON session.id = attempt.executor_session_id AND session.principal_id = principal.id AND session.organization_id = work.org_id
	JOIN external_agent_mcp_credentials credential ON credential.session_id = session.id AND credential.principal_id = principal.id AND credential.organization_id = work.org_id
	WHERE work.id = ${j("$.row.financialWorkId")} AND work.org_id = ${j("$.row.originalOrgId")} AND work.disposition = 'accepted'
	AND work.version = ${jColumn("$.row.financialWorkVersion", evidence, "financialWorkVersion")} AND work.admission_spec_revision = ${j("$.row.financialSpecRevision")}
	AND proposal.id = ${j("$.row.approvalProposalId")} AND proposal.work_item_version = work.version AND proposal.status = 'approved'
	AND proposal.version = ${jCast("$.proposalVersion", "bigint")} AND ${proposalMatch}
	AND proposal.action = 'billing.recordProviderCostEvidence' AND proposal.authority_key = ${j("$.authorityKey")}
	AND EXISTS (SELECT 1 FROM ${requiredAuthority} WHERE required_authority.value = proposal.authority_key)
	AND proposal.approver_type = ${j("$.approverType")} AND proposal.approver_id = ${j("$.approverId")}
	AND decision.id = ${j("$.row.approvalDecisionId")} AND decision.decision = 'approved'
	AND decision.resolved_proposal_version = proposal.version AND decision.decider_type = proposal.approver_type AND decision.decider_id = proposal.approver_id
	AND ${afterNow(sql`proposal.expires_at`)}
	AND attempt.id = ${j("$.row.attemptId")} AND attempt.admission_id = ${j("$.row.admissionId")}
	AND attempt.runtime_state = 'running' AND attempt.outcome IS NULL AND attempt.finished_at IS NULL AND ${afterNow(sql`attempt.expires_at`)}
	AND attempt.executor_type = 'external_agent' AND attempt.executor_id = ${j("$.row.createdByActorId")}
	AND attempt.executor_session_id = ${j("$.row.createdBySessionId")} AND attempt.external_session_key = ${j("$.externalSessionKey")}
	AND admission.decision = 'admitted' AND admission.work_item_version = work.version AND admission.admission_spec_revision = work.admission_spec_revision
	AND admission.executor_type = attempt.executor_type AND admission.executor_id = attempt.executor_id
	AND admission.executor_session_id = attempt.executor_session_id AND admission.external_session_key = attempt.external_session_key
	AND ${afterNow(sql`admission.expires_at`)} AND principal.status = 'active' AND session.status = 'active' AND session.ended_at IS NULL
	AND session.external_session_key = attempt.external_session_key AND credential.client_record_id = ${j("$.clientRecordId")}
	AND credential.status = 'active' AND credential.revoked_at IS NULL AND ${afterNow(sql`credential.expires_at`)}
	AND NOT EXISTS (SELECT 1 FROM work_resource_requirements required WHERE required.org_id = work.org_id AND required.work_item_id = work.id
	AND NOT EXISTS (SELECT 1 FROM work_resource_reservations reserved WHERE reserved.org_id = work.org_id AND reserved.work_item_id = work.id
	AND reserved.admission_id = admission.id AND reserved.resource_key = required.resource_key AND reserved.quantity = required.quantity
	AND reserved.state = 'active' AND ${afterNow(sql`reserved.expires_at`)})))
	AND NOT EXISTS (SELECT 1 FROM billing_provider_cost_evidence_versions old WHERE old.original_org_id = ${j("$.row.originalOrgId")}
	AND old.source_gateway_id = ${j("$.row.sourceGatewayId")} AND old.gateway_log_id = ${j("$.row.gatewayLogId")}
	AND old.source_call_id = ${j("$.row.sourceCallId")} AND old.supersedes_evidence_version_id IS NULL AND ${j("$.row.supersedesEvidenceVersionId")} IS NULL)
	AND (${j("$.row.supersedesEvidenceVersionId")} IS NULL OR EXISTS (SELECT 1 FROM billing_provider_cost_evidence_versions parent
	WHERE parent.id = ${j("$.row.supersedesEvidenceVersionId")} AND parent.original_org_id = ${j("$.row.originalOrgId")}
	AND parent.source_gateway_id = ${j("$.row.sourceGatewayId")} AND parent.gateway_log_id = ${j("$.row.gatewayLogId")}
	AND parent.source_call_id = ${j("$.row.sourceCallId")} AND parent.scope_digest = ${j("$.row.scopeDigest")}
	AND NOT EXISTS (SELECT 1 FROM billing_provider_cost_evidence_versions child WHERE child.supersedes_evidence_version_id = parent.id)))`);
}

/** Execute only preconstructed, fully validated records in one atomic batch. */
export function executeProviderCostEvidenceBatch(
	db: DbClient,
	statements: ReturnType<typeof buildAppendProviderCostEvidenceStatement>[],
) {
	if (statements.length < 1 || statements.length > 20)
		throw new Error("Evidence batch must contain 1..20 statements");
	const [first, ...rest] = statements;
	if (!first) throw new Error("Missing evidence statement");
	return db.batch([first, ...rest]);
}
