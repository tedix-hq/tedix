import {
	LessonEvidenceSchema,
	type AgentLessonEntry,
	type AgentSessionLesson,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import type { ApprovedAgentLessonRow } from "@tedix/db/queries/memory-graph/agent-lesson-statements";

type LessonMetadata = ApprovedAgentLessonRow["metadata"];

/** The learning feed's slug for "no specific value": matches any session. */
export const ANY_LESSON_SCOPE = "general";

/** `git@github.com:a/b.git`, `https://github.com/a/b` → `github.com/a/b`. */
export function normalizeRepo(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/^[a-z+]+:\/\//, "")
		.replace(/^[^@/]+@([^:/]+):/, "$1/")
		.replace(/^[^@/]+@/, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
}

export function normalizeHarness(value: string): string {
	const harness = value.trim().toLowerCase();
	return harness === "claude" || harness === "claude_code"
		? "claude-code"
		: harness;
}

function slug(value: unknown): string {
	return typeof value === "string" && value.trim()
		? value.trim().toLowerCase()
		: ANY_LESSON_SCOPE;
}

export function lessonFeed(metadata: LessonMetadata) {
	const feed = metadata?.learningFeed;
	return feed && typeof feed === "object" && !Array.isArray(feed) ? feed : null;
}

/** `metadata.learningFeed.scope`; a missing value is `general`. */
export function lessonScope(
	metadata: LessonMetadata,
): AgentSessionLesson["scope"] {
	const scope = lessonFeed(metadata)?.scope;
	const record =
		scope && typeof scope === "object" && !Array.isArray(scope) ? scope : {};
	return {
		repo: slug(record.repo),
		harness: slug(record.harness),
		topic: slug(record.topic),
	};
}

export function evidenceOfLesson(metadata: LessonMetadata) {
	const result = LessonEvidenceSchema.safeParse(lessonFeed(metadata)?.evidence);
	return result.success ? result.data : null;
}

/** A lesson's cited decisions (`learningFeed.evidenceEventIds`), or null. */
export function lessonLearnedFrom(
	metadata: LessonMetadata,
	viewerUserId: string | null,
): AgentLessonEntry["learnedFrom"] {
	const feed = lessonFeed(metadata);
	if (!feed) return null;
	const ids = Array.isArray(feed.evidenceEventIds) ? feed.evidenceEventIds : [];
	if (ids.length === 0) return null;
	const users = Array.isArray(feed.learnedFromUserIds)
		? feed.learnedFromUserIds
		: [];
	return {
		replies: ids.length,
		lastReplyAt: typeof feed.lastEventAt === "string" ? feed.lastEventAt : null,
		fromCaller:
			viewerUserId !== null &&
			(feed.ownerUserId === viewerUserId || users.includes(viewerUserId)),
	};
}
