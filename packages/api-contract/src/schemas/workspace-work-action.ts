import { z } from "zod";
import {
	CalendarAccountSelectionSchema,
	CalendarConfigRevisionSchema,
	ConfigureCalendarsInputSchema,
} from "./calendar-coordinator";
import { CreateFactoryInputSchema } from "./factories";
import { GoalMetricChangeSchema } from "./goal-metric";
import { WorkItemRelationTypeSchema } from "./work-item-record";
import { ImportTasksInputSchema, TASK_IMPORT_BATCH } from "./work-item-import";
import { WorkFactoryProjectionCursorSchema } from "./work-factory-projections";
import {
	WorkInteractionRequestSchema,
	WorkQuestionGroupInputSchema,
} from "./work-interactions";
import { WORK_INTERACTION_PROMPT_MAX } from "../utils/work-interaction-text";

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
		type: z.literal("taskImport.groups"),
		projectId: id,
		cursor: WorkFactoryProjectionCursorSchema.optional(),
	}),
	z.strictObject({
		type: z.literal("taskImport.save"),
		projectId: id,
		importId: ImportTasksInputSchema.shape.importId,
		name: ImportTasksInputSchema.shape.name,
		tasks: ImportTasksInputSchema.shape.tasks.max(TASK_IMPORT_BATCH),
	}),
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
		type: z.literal("item.handIn"),
		workItemId: id,
		expectedVersion: z.number().int().positive(),
		note: z.string().trim().max(4000).optional(),
	}),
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
		type: z.literal("item.cancel"),
		workItemId: id,
		reason: z.string().trim().min(1).max(2_000),
	}),
	z.strictObject({
		type: z.literal("request.snooze"),
		requestId: id,
		expectedVersion: z.number().int().positive(),
		until: time,
	}),
	z.strictObject({
		type: z.literal("question.askTeammates"),
		workItemId: id,
		questionGroup: WorkQuestionGroupInputSchema,
		firstUserId: z.string().trim().min(1).max(300),
		subject: WorkInteractionRequestSchema.shape.subject,
		prompt: WorkInteractionRequestSchema.shape.prompt.max(
			WORK_INTERACTION_PROMPT_MAX,
		),
		reason: z.string().trim().min(1).max(300),
	}),
	z.strictObject({
		type: z.literal("question.replies"),
		workItemId: id,
		requestId: id,
	}),
	z.strictObject({
		type: z.literal("question.recordChoice"),
		workItemId: id,
		questionGroupId: id,
		choice: z.string().trim().min(1).max(300),
		reason: z.string().trim().min(1).max(3000),
	}),
	z.strictObject({
		type: z.literal("project.create"),
		key: z
			.string()
			.max(40)
			.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
		name: z.string().trim().min(1).max(200),
		description: z.string().max(5_000).optional(),
	}),
	z.strictObject({
		type: z.literal("project.listGoals"),
		offset: z.number().int().nonnegative().optional(),
	}),
	z.strictObject({
		type: z.literal("project.update"),
		projectId: id,
		name: z.string().trim().min(1).max(200).optional(),
		description: z.string().max(5_000).nullable().optional(),
		targetDate: z.string().max(100).nullable().optional(),
		objectiveId: id.nullable().optional(),
	}),
	z.strictObject({
		type: z.literal("project.archive"),
		projectId: id,
	}),
	z.strictObject({ type: z.literal("project.restore"), projectId: id }),
	z.strictObject({ type: z.literal("goal.measurement.read"), projectId: id }),
	z.strictObject({
		type: z.literal("goal.measurement.update"),
		projectId: id,
		goalId: id,
		metricChange: GoalMetricChangeSchema,
	}),
	z.strictObject({
		type: z.literal("factory.pause"),
		factory: z.string().min(1).max(200),
	}),
	z.strictObject({
		type: z.literal("factory.resume"),
		factory: z.string().min(1).max(200),
	}),
	z.strictObject({
		type: z.literal("factory.create"),
		input: CreateFactoryInputSchema,
	}),
	z.strictObject({
		type: z.literal("factory.archive"),
		factory: z.string().min(1).max(200),
	}),
	z.strictObject({
		type: z.enum(["skill.run", "skill.link", "skill.unlink"]),
		skillId: z.string().min(1).max(200),
	}),
	z.strictObject({ type: z.literal("calendar.list") }),
	z.strictObject({
		type: z.literal("calendar.calendars"),
		account: CalendarAccountSelectionSchema,
	}),
	z.strictObject({
		type: z.literal("calendar.configure"),
		input: ConfigureCalendarsInputSchema,
	}),
	z.strictObject({
		type: z.literal("calendar.preview"),
		...CalendarConfigRevisionSchema.shape,
	}),
	z.strictObject({
		type: z.literal("calendar.previewCompensation"),
		...CalendarConfigRevisionSchema.shape,
		planId: id,
		actionIds: z.array(z.string()).min(1).max(20),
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
