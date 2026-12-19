import type { LessonTriggers } from "@tedix/api-contract/schemas/agent-session-lessons";
import { and, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import type { ApprovedAgentLessonRow } from "./agent-lesson-statements";

/** Preserve peer edits and tenant ownership when replacing trigger metadata. */
export async function setAgentLessonTriggers(
	db: DbQueryClient,
	tenantScope: TenantScope,
	row: ApprovedAgentLessonRow,
	triggers: LessonTriggers,
): Promise<boolean> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const feed = row.metadata?.learningFeed;
	const learningFeed =
		feed && typeof feed === "object" && !Array.isArray(feed) ? feed : {};
	const changed = await db
		.update(memoryFacts)
		.set({
			metadata: {
				...row.metadata,
				learningFeed: { ...learningFeed, triggers },
			},
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(memoryFacts.id, row.id),
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.content, row.content),
				sql`coalesce(${memoryFacts.metadata}, 'null') = ${jsonParameter(db, row.metadata)}`,
				eq(memoryFacts.status, "active"),
				eq(memoryFacts.reviewStatus, "confirmed"),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
			),
		)
		.returning({ id: memoryFacts.id });
	return changed.length === 1;
}
