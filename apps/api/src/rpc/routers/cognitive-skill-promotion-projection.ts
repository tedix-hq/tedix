import type { SkillEntry } from "@tedix/db/schema/cognitive";

export function compactPromotionCandidate(entry: SkillEntry) {
	return {
		id: entry.id,
		title: entry.title,
		slug: entry.slug,
		summary: entry.summary,
		description: entry.description,
		tags: entry.tags,
		toolIds: entry.toolIds,
		successCount: entry.successCount,
		revision: entry.revision,
		audience: entry.audience,
		appId: entry.appId,
		r2Path: entry.r2Path,
		lifecycleState: entry.lifecycleState,
		paceLayer: entry.paceLayer,
		tediId: entry.tediId,
		domainId: entry.domainId,
		failureCount: entry.failureCount,
		lastUsedAt: entry.lastUsedAt,
		avgDurationMs: entry.avgDurationMs,
		visibility: entry.visibility,
		preconditions: entry.preconditions,
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
	};
}
