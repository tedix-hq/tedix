import * as z from "zod";
import { JsonValueSchema } from "./common";
import { MemoryPolicySchema } from "./memory-policy";

export const AREA_BRIEF_KEY = "area.brief";
export const AREA_LESSON_PREFIX = "area.lesson.";

/** An outcome emitted by the workspace memory operation, never by reply prose. */
export type WorkspaceChatMemoryReceipt =
	| { status: "saved" | "retired"; revisionId: string; sourceId: string }
	| { status: "pending" | "no_change" };

export const MemoryRevisionIdSchema = z.string().min(1).max(512);

export const MemoryRevisionReceiptSchema = z.object({
	revisionId: MemoryRevisionIdSchema,
	revision: z.number().int().positive(),
	hash: z.string(),
	writtenAt: z.string(),
	review: z.enum(["pending", "approved", "rejected"]),
	reviewedBy: z.string().optional(),
	reviewedAt: z.string().optional(),
	reviewNote: z.string().optional(),
	reviewChangeRecordId: z.string().optional(),
	rolledBackFrom: z.string().optional(),
	provenance: z.object({ changeRecordId: z.string().optional() }),
});

export const MemoryRevisionHistorySchema = z.object({
	revisions: z.array(MemoryRevisionReceiptSchema),
});

export const OrganizationFactRevisionHistorySchema = z.object({
	revisions: z.array(
		MemoryRevisionReceiptSchema.extend({ content: z.string().optional() }),
	),
});

/** A portable memory bundle: one JSON revision per line, history oldest first. */
export const MemoryExportBundleSchema = z.object({
	bundle: z.string(),
	keys: z.number().int().nonnegative(),
	revisions: z.number().int().nonnegative(),
});

const WorkspaceBriefRevisionSchema = z.object({
	key: z.string(),
	revisionId: MemoryRevisionIdSchema,
	revision: z.number().int().positive(),
	value: JsonValueSchema,
	writtenAt: z.string(),
	reviewedAt: z.string().optional(),
	source: z.string(),
});

export const WorkspaceMemoryModeSchema = z.enum(["manual", "automatic", "off"]);
export type WorkspaceMemoryMode = z.infer<typeof WorkspaceMemoryModeSchema>;

export const WorkspaceMemoryChangeSchema = z.object({
	topic: z.string(),
	lesson: z.string().nullable(),
	sourceId: z.string(),
	reason: z.string(),
	author: z.string(),
	revisionId: z.uuid(),
	writtenAt: z.string(),
	expiresAt: z.string(),
	head: z.boolean(),
	/** In recall now. */
	active: z.boolean(),
	/** Saved and unexpired, but kept out of recall by a policy exclusion. */
	heldBack: z.boolean().default(false),
});
export type WorkspaceMemoryChange = z.infer<typeof WorkspaceMemoryChangeSchema>;

export const WorkspaceBriefSchema = z.object({
	memoryMode: WorkspaceMemoryModeSchema.default("manual"),
	canManageMemory: z.boolean().default(false),
	memoryDigest: z.array(WorkspaceMemoryChangeSchema).default([]),
	memoryLessons: z.array(WorkspaceMemoryChangeSchema).default([]),
	/** The policy in force for the owner's automatic memory; null for others. */
	memoryPolicy: MemoryPolicySchema.nullable().default(null),
	activeLessonCount: z.number().int().nonnegative().default(0),
	approvedBrief: WorkspaceBriefRevisionSchema.nullable(),
	approvedKeys: z.number().int().nonnegative(),
	pendingCount: z.number().int().nonnegative(),
	pending: z.array(WorkspaceBriefRevisionSchema),
});

export type WorkspaceBrief = z.infer<typeof WorkspaceBriefSchema>;

export const WorkspaceMemoryDecisionSchema = z.strictObject({
	workspaceId: z.uuid(),
	revisionId: MemoryRevisionIdSchema,
	decision: z.enum(["approve", "reject"]),
});
