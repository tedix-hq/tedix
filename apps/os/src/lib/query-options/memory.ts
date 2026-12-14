import type * as z from "zod";
import type { LearningSubjectKind } from "@tedix/api-contract/schemas/learning-feedback";
import type { MemoryEntityTypeSchema } from "@tedix/api-contract/contracts/memory-entities";
import { osQuery } from "@/lib/os-query-options";

export const MEMORY_ENTITY_PAGE_SIZE = 25;

export type MemoryEntityFilters = {
	entityType?: z.infer<typeof MemoryEntityTypeSchema>;
	status?: "active" | "merged" | "deprecated";
};

/** Governed memory entities, in stable id order, one cursor page at a time. */
export const memoryEntityListQueryOptions = (filters: MemoryEntityFilters) =>
	osQuery.memoryEntities.listEntities.infiniteOptions({
		input: (cursor: string | undefined) => ({
			limit: MEMORY_ENTITY_PAGE_SIZE,
			...filters,
			...(cursor ? { cursor } : {}),
		}),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});

/** `memoryGraph.health` declares no `.input()`. */
export const memoryHealthQueryOptions = () =>
	osQuery.memoryGraph.health.queryOptions({});

/** Bounded, capped findings over facts/edges; declares no `.input()`. */
export const memoryHealthFindingsQueryOptions = () =>
	osQuery.memoryGraph.healthFindings.queryOptions({});

export const knowledgeListQueryOptions = (limit: number) =>
	osQuery.knowledge.list.queryOptions({ input: { limit } });

export const tediKnowledgeMapQueryOptions = (
	tediId: string,
	depth: number,
	maxNodes: number,
) =>
	osQuery.memoryGraph.graph.visualization.queryOptions({
		input: { view: "knowledge_map", tediId, depth, maxNodes },
	});

/** A tedi's core memory sections and the names of its notes. */
export const tediCoreMemoryQueryOptions = (tediId: string) =>
	osQuery.tediMemory.readCore.queryOptions({ input: { tediId } });

/** Earlier core memory versions, newest first. Needs Update tedis. */
export const tediCoreMemoryVersionsQueryOptions = (
	tediId: string,
	limit: number,
) =>
	osQuery.tediMemory.listCoreVersions.queryOptions({
		input: { tediId, limit },
	});

/** Review receipts of core memory versions, newest first. Needs Update tedis. */
export const tediCoreMemoryRevisionsQueryOptions = (tediId: string) =>
	osQuery.tediMemory.listRevisions.queryOptions({ input: { tediId } });

export const tediMemoryNoteQueryOptions = (tediId: string, name: string) =>
	osQuery.tediMemory.readNote.queryOptions({ input: { tediId, name } });

export const tediMemoryNoteRevisionsQueryOptions = (
	tediId: string,
	name: string,
) => osQuery.tediMemory.listRevisions.queryOptions({ input: { tediId, name } });

/** Revision receipts of an organization fact, newest first. Other facts are NOT_FOUND. */
export const memoryFactRevisionsQueryOptions = (factId: string) =>
	osQuery.memoryGraph.listRevisions.queryOptions({ input: { factId } });

export const tediExpertiseQueryOptions = (tediId: string) =>
	osQuery.memoryGraph.expertise.queryOptions({ input: { tediId } });

export const latestGrowthSnapshotQueryOptions = (tediId: string) =>
	osQuery.growthSnapshots.latest.queryOptions({ input: { tediId } });

/** Recurring negative interactions with one tedi, grouped by issue. */
export const recurringLearningIssuesQueryOptions = (tediId: string) =>
	osQuery.learningFeedback.analyzeRecurringIssues.queryOptions({
		input: { tediId },
	});

/** Improvement proposals made from one tedi's recurring issues. */
export const learningImprovementsQueryOptions = (tediId: string) =>
	osQuery.learningFeedback.listImprovements.queryOptions({
		input: { tediId },
	});

/** Baseline and follow-up recurrence rates for one proposed change. */
export const learningFeedbackSummaryQueryOptions = (input: {
	subjectKind: LearningSubjectKind;
	subjectId: string;
	issueKey: string;
}) => osQuery.learningFeedback.getSummary.queryOptions({ input });
