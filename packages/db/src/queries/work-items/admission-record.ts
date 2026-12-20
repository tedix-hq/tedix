import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	workAdmissions as d1WorkAdmissions,
	type WorkAdmission,
} from "../../schema/work-factory";
import {
	WorkAdmissionError,
	type Eligibility,
	type EvaluateWorkAdmissionParams,
	type PreviewWorkAdmissionParams,
	type WorkAdmissionRejectionCode,
} from "./admissions";
import { evaluateAdmissionEligibility } from "./admission-evaluate";
import {
	buildWorkAdmissionStatements,
	rethrowWorkAdmissionWriteError as rethrowAdmissionWriteError,
	type PreparedWorkAdmission as AdmissionWriteBatch,
} from "./admission-write-statements";

export type PreparedWorkAdmission = AdmissionWriteBatch;

export function rethrowWorkAdmissionWriteError(error: unknown): never {
	return rethrowAdmissionWriteError(error);
}

/** Read current executor eligibility without creating admission or reservation records. */
export async function previewWorkAdmission(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
	return evaluateAdmissionEligibility(db, p);
}

function rejectionKey(
	p: EvaluateWorkAdmissionParams,
	code: WorkAdmissionRejectionCode,
) {
	const window = Math.floor(Date.parse(p.now) / 60_000);
	return `${p.orgId}:${p.workItemId}:${p.expectedAdmissionSpecRevision}:${p.executorType}:${p.executorId}:${code}:${window}`;
}
export async function evaluateAndRecordWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
): Promise<WorkAdmission> {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection) {
		const key = rejectionKey(p, eligibility.rejection.code);
		const rejectionExpiresAt = new Date(
			(Math.floor(Date.parse(p.now) / 60_000) + 1) * 60_000,
		).toISOString();
		try {
			return (
				await db
					.insert(workAdmissions)
					.values({
						id: p.id,
						orgId: p.orgId,
						workItemId: p.workItemId,
						workItemVersion: eligibility.item.version,
						admissionSpecRevision: eligibility.item.admissionSpecRevision,
						executorType: p.executorType,
						executorId: p.executorId,
						executorSessionId: p.executorSessionId,
						externalSessionKey: p.externalSessionKey,
						decision: "rejected",
						rejectionCode: eligibility.rejection.code,
						rejectionReason: eligibility.rejection.reason,
						rejectionKey: key,
						maxCostMicros: p.maxCostMicros,
						decidedAt: p.now,
						expiresAt: rejectionExpiresAt,
						createdAt: p.now,
					})
					.returning()
			)[0]!;
		} catch {
			const existing = (
				await db
					.select()
					.from(workAdmissions)
					.where(
						and(
							eq(workAdmissions.orgId, p.orgId),
							eq(workAdmissions.rejectionKey, key),
							eq(workAdmissions.decision, "rejected"),
							sql`${workAdmissions.expiresAt}>${p.now}`,
						),
					)
					.limit(1)
			)[0];
			if (existing) return existing;
			throw new WorkAdmissionError(
				eligibility.rejection.code,
				eligibility.rejection.reason,
			);
		}
	}
	const { statements, admissionResultIndex } = buildWorkAdmissionStatements(
		db,
		p,
		eligibility,
	);
	try {
		const results = await db.batch(statements);
		const admission = (results[admissionResultIndex] as WorkAdmission[])[0];
		if (!admission)
			throw new WorkAdmissionError(
				"stale_specification",
				"Work or executor eligibility changed before admission",
			);
		return admission;
	} catch (error) {
		rethrowWorkAdmissionWriteError(error);
	}
}
/** Prepare the admission and reservations for the Attempt's atomic start batch. */
export async function prepareWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
) {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection)
		throw new WorkAdmissionError(
			eligibility.rejection.code,
			eligibility.rejection.reason,
		);
	return buildWorkAdmissionStatements(db, p, eligibility);
}
