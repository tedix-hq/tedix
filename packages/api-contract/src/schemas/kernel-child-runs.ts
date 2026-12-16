import * as z from "zod";
import {
	TediArtifactSchema,
	TediRuntimeEventSchema,
} from "./cognitive-runtime";
import { TediRuntimeEventKindSchema } from "./cognitive-runtime-enums";

const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

export const HomeChildRunStatusSchema = z.enum([
	"queued",
	"running",
	"streaming",
	"requires_approval",
	"partial",
	"completed",
	"failed",
	"canceled",
]);
export type HomeChildRunStatus = z.infer<typeof HomeChildRunStatusSchema>;

export const ReadHomeChildRunEvidenceInputSchema = z.object({
	organizationId: z.string().optional(),
	delegatedTediId: z.string(),
	childRunId: z.string(),
	limit: z.number().int().positive().max(500).optional(),
	artifactLimit: z.number().int().positive().max(100).optional(),
});
export type ReadHomeChildRunEvidenceInput = z.infer<
	typeof ReadHomeChildRunEvidenceInputSchema
>;

export const HomeChildRunEvidenceSchema = z.object({
	organizationId: z.string(),
	delegatedTediId: z.string(),
	childRunId: z.string(),
	workItemId: z.string().nullable().optional(),
	observedRunIds: z.array(z.string()).optional(),
	status: HomeChildRunStatusSchema,
	latestEventAt: z.string().nullable().optional(),
	latestEventKind: TediRuntimeEventKindSchema.nullable().optional(),
	terminalAt: z.string().nullable().optional(),
	terminalEventKind: TediRuntimeEventKindSchema.nullable().optional(),
	stopReason: z.string().nullable(),
	preview: z.string().nullable().optional(),
	events: z.array(TediRuntimeEventSchema),
	artifacts: z.array(TediArtifactSchema),
	control: z.object({
		canStop: z.boolean(),
		reason: z.string(),
		state: z.enum(["stoppable", "terminal", "unknown"]),
	}),
	populated: z.boolean().optional(),
	storeHealthy: z.boolean().optional(),
});
export type HomeChildRunEvidence = z.infer<typeof HomeChildRunEvidenceSchema>;

export const ReadHomeChildRunTreeInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string(),
	limit: z.number().int().positive().max(100).optional(),
});
export type ReadHomeChildRunTreeInput = z.infer<
	typeof ReadHomeChildRunTreeInputSchema
>;

/**
 * Whether a failed delegation can be started again, read from the Work Item's
 * attempt history. `canRetry` is false for people without edit access and at
 * the retry ceiling; `blockedReason` then says why in plain words.
 */
export const HomeChildRunRecoverySchema = z.object({
	workItemId: z.string(),
	retryCount: z.number().int().nonnegative(),
	retryCeiling: z.number().int().positive(),
	canRetry: z.boolean(),
	blockedReason: z.string().nullable(),
	failureReason: z.string().nullable(),
});
export type HomeChildRunRecovery = z.infer<typeof HomeChildRunRecoverySchema>;

export type HomeChildRunTreeNode = {
	id: string;
	homeRunId: string;
	conversationId: string;
	delegatedTediId: string | null;
	childRunId: string | null;
	parentRunId: string | null;
	label: string;
	status: HomeChildRunStatus;
	active: boolean;
	depth: number;
	updatedAt: string | null;
	children: HomeChildRunTreeNode[];
	metadata?: Record<string, unknown>;
	recovery?: HomeChildRunRecovery;
};

export const HomeChildRunTreeNodeSchema: z.ZodType<HomeChildRunTreeNode> =
	z.lazy(() =>
		z.object({
			id: z.string(),
			homeRunId: z.string(),
			conversationId: z.string(),
			delegatedTediId: z.string().nullable(),
			childRunId: z.string().nullable(),
			parentRunId: z.string().nullable(),
			label: z.string(),
			status: HomeChildRunStatusSchema,
			active: z.boolean(),
			depth: z.number().int().nonnegative(),
			updatedAt: z.string().nullable(),
			children: z.array(HomeChildRunTreeNodeSchema),
			metadata: RuntimeMetadataSchema.optional(),
			recovery: HomeChildRunRecoverySchema.optional(),
		}),
	);

export const HomeChildRunTreeSchema = z.object({
	organizationId: z.string(),
	conversationId: z.string(),
	nodes: z.array(HomeChildRunTreeNodeSchema),
	activeNodeId: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type HomeChildRunTree = z.infer<typeof HomeChildRunTreeSchema>;
