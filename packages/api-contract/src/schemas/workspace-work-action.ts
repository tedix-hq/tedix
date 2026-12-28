import { z } from "zod";
import { WorkItemRelationTypeSchema } from "./work-item-record";

const id = z.uuid();
const commentId = z.string().min(1).max(200);
const body = z.string().trim().min(1).max(10_000);
const time = z.iso.datetime({ offset: true });

/**
 * The Work, project and schedule changes a workspace chat can make for the
 * person who sent the turn. A closed list: each one calls its own API
 * procedure, which applies the same access and approval rules as the screen.
 */
export const WorkspaceWorkActionSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("comment.edit"),
		workItemId: id,
		commentId,
		body,
	}),
	z.strictObject({
		type: z.literal("comment.delete"),
		workItemId: id,
		commentId,
	}),
	z.strictObject({ type: z.literal("relations.list"), workItemId: id }),
	z.strictObject({
		type: z.literal("relation.add"),
		workItemId: id,
		toWorkItemId: id,
		kind: WorkItemRelationTypeSchema,
	}),
	z.strictObject({
		type: z.literal("relation.remove"),
		workItemId: id,
		relatedWorkItemId: id,
		kind: WorkItemRelationTypeSchema,
	}),
	z.strictObject({
		type: z.literal("parent.set"),
		workItemId: id,
		parentWorkItemId: id.nullable(),
	}),
	z.strictObject({
		type: z.literal("item.snooze"),
		workItemId: id,
		until: time.nullable(),
	}),
	z.strictObject({
		type: z.literal("project.update"),
		projectId: id,
		name: z.string().trim().min(1).max(200).optional(),
		description: z.string().max(5_000).nullable().optional(),
		targetDate: z.string().max(100).nullable().optional(),
	}),
	z.strictObject({
		type: z.literal("project.archive"),
		projectId: id,
	}),
	z.strictObject({ type: z.literal("project.restore"), projectId: id }),
	z.strictObject({
		type: z.literal("factory.pause"),
		factory: z.string().min(1).max(200),
	}),
	z.strictObject({
		type: z.literal("factory.resume"),
		factory: z.string().min(1).max(200),
	}),
	z.strictObject({
		type: z.literal("skill.run"),
		skillId: z.string().min(1).max(200),
	}),
]);

export type WorkspaceWorkAction = z.infer<typeof WorkspaceWorkActionSchema>;

export const WorkspaceWorkActionRequestSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: id,
	userId: z.string().min(1),
	turnId: z.string().min(1),
	action: WorkspaceWorkActionSchema,
});

export type WorkspaceWorkActionRequest = z.infer<
	typeof WorkspaceWorkActionRequestSchema
>;
