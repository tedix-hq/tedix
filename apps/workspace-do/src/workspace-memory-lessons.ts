import type { MemoryPolicy } from "@tedix/api-contract/schemas/memory-policy";
import type {
	MemoryProvenance,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import type { WorkspaceScope } from "./env";
import {
	curatedMemoryKey,
	curatedValue,
	lessonSignature,
	type parseLesson,
	splitLesson,
	wordingOverlap,
} from "./workspace-memory-policy";

export type Lesson = NonNullable<ReturnType<typeof parseLesson>>;

/** Word overlap at which `similar_wording` treats two lessons as one. */
const SIMILAR_WORDING = 0.8;

function valueLesson(revision: MemoryRevision) {
	const value = revision.value;
	if (
		value &&
		typeof value === "object" &&
		"lesson" in value &&
		typeof value.lesson === "string"
	)
		return value.lesson;
	return typeof value === "string" ? value : "";
}

export function hasDuplicateLesson(
	revisions: readonly MemoryRevision[],
	key: string,
	candidate: Lesson,
	dedupStrategy: MemoryPolicy["dedupStrategy"],
) {
	const signature = lessonSignature(candidate.lesson);
	return revisions.some((prior) => {
		const text = valueLesson(prior);
		const split = splitLesson(text);
		if (split && curatedMemoryKey(split.topic) === key) return true;
		if (dedupStrategy === "topic") return false;
		const lesson = split?.lesson ?? text;
		return (
			lessonSignature(lesson) === signature ||
			(dedupStrategy === "similar_wording" &&
				wordingOverlap(lesson, candidate.lesson) >= SIMILAR_WORDING)
		);
	});
}

export function provenance(
	scope: WorkspaceScope,
	actorId: string,
	turnId: string,
	run: boolean,
): MemoryProvenance {
	return {
		actor: {
			id: actorId,
			kind: run ? "agent" : "user",
			organizationId: scope.organizationId,
		},
		source: {
			surface: run ? "workspace_run_report" : "workspace_memory_chat",
			traceId: turnId,
		},
	};
}

export function formatLessonRevision(revision: MemoryRevision) {
	const item = curatedValue(revision);
	return `- ${item.topic} — ${item.lesson ?? "Retired"}. ${item.reason} Source ${item.sourceId}. Revision ${revision.revisionId}. ${revision.writtenAt} by ${revision.provenance.actor.id}.`;
}
