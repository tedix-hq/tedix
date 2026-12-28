import * as z from "zod";
import { WorkItemRelationTypeSchema } from "./work-item-record";
import { JsonRecordSchema } from "@tedix/api-contract/schemas/work-item-fields";

export const WorkItemRelationSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	fromWorkItemId: z.uuid(),
	toWorkItemId: z.uuid(),
	relationType: WorkItemRelationTypeSchema,
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
});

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

export const ListWorkItemRelationsResultSchema = z.object({
	relations: z.array(WorkItemRelationEdgeSchema),
	truncated: z.boolean(),
});
