import * as z from "zod";
import { JsonValueSchema } from "./common";

export const AREA_BRIEF_KEY = "area.brief";
export const AREA_LESSON_PREFIX = "area.lesson.";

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

export const WorkspaceBriefSchema = z.object({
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
