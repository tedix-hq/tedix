import type { MemoryProvenance } from "@tedix/agent-governance/types";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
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
	/**
	 * The owner or admin who chose them, so later mining keeps the lesson, and
	 * who approved its text: an older rule has only its last review to say so.
	 */
	review?: { actorId: string; approval: Record<string, JsonValue> | null },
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
	const lifecycle = fact.metadata?.memoryLifecycle;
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
						...(review === undefined
							? {}
							: {
									memoryLifecycle: {
										...(lifecycle &&
										typeof lifecycle === "object" &&
										!Array.isArray(lifecycle)
											? lifecycle
											: {}),
										...(review.approval ? { approval: review.approval } : {}),
										lastReview: {
											actorId: review.actorId,
											operation: "triggers",
											at: new Date().toISOString(),
											archived: false,
										},
									},
								}),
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
