import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { BuildStartFirstAttemptParams } from "./attempts";
import { submissionNow } from "./clock";
import {
	runtimeSubmissionAttempts,
	runtimeSubmissions,
} from "../../schema-pg/tables/tedis";

/**
 * Prepare statements for a freshly admitted submission (`attemptCount` 0)
 * so the caller can start its first attempt in a `db.batch()` without a read.
 * The update moves the submission to `running` only while it is still
 * unattempted and this batch's attempt row exists, so a concurrent first
 * start that won attempt 1 leaves both statements inert.
 */
export function buildFirstAttemptStatements(
	db: DbClient,
	params: BuildStartFirstAttemptParams,
) {
	return [
		db
			.insert(runtimeSubmissionAttempts)
			.values({
				id: params.attemptId,
				submissionId: params.submissionId,
				organizationId: params.organizationId,
				attemptNo: 1,
				status: "started",
			})
			.onConflictDoNothing(),
		db
			.update(runtimeSubmissions)
			.set({
				status: "running",
				currentAttemptId: params.attemptId,
				attemptCount: 1,
				updatedAt: submissionNow(),
			})
			.where(
				and(
					eq(runtimeSubmissions.id, params.submissionId),
					eq(runtimeSubmissions.organizationId, params.organizationId),
					eq(runtimeSubmissions.status, "admitted"),
					eq(runtimeSubmissions.attemptCount, 0),
					sql`exists (select 1 from runtime_submission_attempts as opened where opened.id = ${params.attemptId})`,
				),
			),
	] as const;
}
