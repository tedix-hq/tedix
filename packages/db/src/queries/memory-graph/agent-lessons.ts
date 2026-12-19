import type { DbQueryClient } from "../../query-client";
import type { TenantScope } from "../../tenant-scope";
import { filterEvidenceBackedLessons } from "./agent-lesson-evidence";
import {
	type ApprovedAgentLessonRow,
	type ApprovedLessonOptions,
	buildApprovedAgentLessonsStatement,
} from "./agent-lesson-statements";

export async function filterApprovedAgentLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	rows: ApprovedAgentLessonRow[],
): Promise<ApprovedAgentLessonRow[]> {
	return filterEvidenceBackedLessons(db, tenantScope, rows);
}

export async function listApprovedAgentLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	options: ApprovedLessonOptions = {},
): Promise<ApprovedAgentLessonRow[]> {
	const rows = await buildApprovedAgentLessonsStatement(
		db,
		tenantScope,
		topicPrefix,
		options,
	);
	return filterApprovedAgentLessons(db, tenantScope, rows);
}
