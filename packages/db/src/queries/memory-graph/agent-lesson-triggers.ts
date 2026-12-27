import type { MemoryProvenance } from "@tedix/agent-governance/types";
import type { LessonTriggers } from "@tedix/api-contract/schemas/agent-session-lessons";

import type { DbClient } from "../../client";

import type { TenantScope } from "../../tenant-scope";
import type { ApprovedAgentLessonRow } from "./agent-lesson-statements";
import {
	factReviewState,
	OrganizationMemoryRevisionError,
} from "./fact-review";
import { getFactById } from "./facts";
import { OrganizationMemoryAdapter } from "./memory-adapter";

/**
 * Replace a lesson's triggers as a new revision, so a decision based on the
 * earlier one is refused. False when the lesson changed since `row` was read.
 */
export async function setAgentLessonTriggers(
	db: DbClient,
	tenantScope: TenantScope,
	row: ApprovedAgentLessonRow,
	triggers: LessonTriggers,
	provenance: MemoryProvenance,
): Promise<boolean> {
	const fact = await getFactById(db, tenantScope, row.id);
	if (
		!fact ||
		fact.content !== row.content ||
		JSON.stringify(fact.metadata) !== JSON.stringify(row.metadata) ||
		fact.status !== "active" ||
		fact.reviewStatus !== "confirmed" ||
		fact.archivedAt ||
		fact.validTo
	)
		return false;
	const feed = fact.metadata?.learningFeed;
	const learningFeed =
		feed && typeof feed === "object" && !Array.isArray(feed) ? feed : {};
	try {
		await new OrganizationMemoryAdapter(db, tenantScope).write(
			{
				key: fact.id,
				value: fact.content,
				provenance,
				review: factReviewState(fact.reviewStatus),
			},
			{
				fact,
				updates: {
					metadata: {
						...fact.metadata,
						learningFeed: { ...learningFeed, triggers },
					},
				},
			},
		);
	} catch (error) {
		if (
			error instanceof OrganizationMemoryRevisionError &&
			error.code === "CONFLICT"
		)
			return false;
		throw error;
	}
	return true;
}
