import * as z from "zod";
import {
	WorkItemAggregateDispositionSchema,
	WorkItemExecutorTypeSchema,
	WorkItemRelationTypeSchema,
} from "./work-item-record";
import {
	JsonRecordSchema,
	WorkItemDispositionSchema,
} from "@tedix/api-contract/schemas/work-item-fields";

export const WorkItemRelationSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	fromWorkItemId: z.uuid(),
	toWorkItemId: z.uuid(),
	relationType: WorkItemRelationTypeSchema,
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
});
export type WorkItemRelation = z.infer<typeof WorkItemRelationSchema>;

// =============================================================================
// Work Item subtree + rollup outputs
// =============================================================================

export const WorkItemSubtreeNodeSchema = z.object({
	id: z.string(),
	title: z.string(),
	disposition: WorkItemDispositionSchema,
	parentWorkItemId: z.string().nullable(),
	depth: z.number(),
});
export type WorkItemSubtreeNode = z.infer<typeof WorkItemSubtreeNodeSchema>;

export const WorkItemSubtreeSchema = z.object({
	root: WorkItemSubtreeNodeSchema,
	nodes: z.array(WorkItemSubtreeNodeSchema),
	edges: z.array(z.object({ parentId: z.string(), childId: z.string() })),
	truncated: z.boolean(),
});
export type WorkItemSubtreeOutput = z.infer<typeof WorkItemSubtreeSchema>;

export const WorkItemRollupTotalsSchema = z.object({
	total: z.number(),
	byDisposition: z.record(z.string(), z.number()),
	byWorkKind: z.record(z.string(), z.number()),
	percentDone: z.number(),
	aggregateDisposition: WorkItemAggregateDispositionSchema,
	distinctExecutors: z.array(
		z.object({ type: WorkItemExecutorTypeSchema, id: z.string() }),
	),
});

export const WorkItemRollupSchema = WorkItemRollupTotalsSchema.extend({
	rootId: z.string(),
	truncated: z.boolean(),
});
export type WorkItemRollupOutput = z.infer<typeof WorkItemRollupSchema>;

// =============================================================================
// Relations edges — the dependency-graph read (node-edge DAG lens).
// =============================================================================

export const WorkItemRelationEdgeSchema = z.object({
	id: z.string(),
	fromWorkItemId: z.string(),
	toWorkItemId: z.string(),
	relationType: WorkItemRelationTypeSchema,
	createdAt: z.string(),
});
export type WorkItemRelationEdge = z.infer<typeof WorkItemRelationEdgeSchema>;

export const ListWorkItemRelationsInputSchema = z.strictObject({
	projectId: z.uuid().optional(),
	workItemId: z.uuid().optional(),
	limit: z.number().int().min(1).max(5000).optional(),
	offset: z.number().int().min(0).optional(),
});
export type ListWorkItemRelationsInput = z.infer<
	typeof ListWorkItemRelationsInputSchema
>;

export const ListWorkItemRelationsResultSchema = z.object({
	relations: z.array(WorkItemRelationEdgeSchema),
	truncated: z.boolean(),
});
