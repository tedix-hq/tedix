import * as z from "zod";
import { MemberIdParamSchema } from "./common";
import { MemberRoleSchema } from "./organization";

const count = z.number().int().nonnegative();

export const MemberRemovalCountsSchema = z.object({
	openTasks: count,
	privateWorkspaces: count,
	privateFiles: count,
	tedis: count,
	connections: count,
	shareLinks: count,
	repeatingTasks: count,
});

export const MemberRemovalChoiceSchema = z.object({
	newOwnerMemberId: MemberIdParamSchema.shape.memberId.optional(),
	reviewedInventory: z.string().max(128).optional(),
	acceptUncheckedScheduleHosts: z.boolean().optional(),
});

const UncheckedScheduleHostSchema = z.object({
	slug: z.string(),
	reason: z.string(),
});

export const RemovalScheduleRefSchema = z.strictObject({
	kind: z.enum(["tedi", "chat", "skill", "work"]),
	id: z.string().min(1).max(512),
	host: z.string().min(1).max(512).optional(),
});

export const RemovalScheduleChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("pause"),
		schedule: RemovalScheduleRefSchema,
	}),
	z.strictObject({
		action: z.literal("authorize"),
		schedule: RemovalScheduleRefSchema,
		instructions: z.string().trim().min(1).max(16_000).optional(),
	}),
]);

export const RemovalScheduleSchema = z.object({
	schedule: RemovalScheduleRefSchema,
	title: z.string(),
	source: z.string(),
	status: z.enum(["needs_authorization", "paused", "authorized"]),
	nextRunAt: z.string().nullable(),
	canAuthorize: z.boolean(),
});

const HandoverItemSchema = z.object({
	id: z.string(),
	kind: z.enum([
		"task",
		"taskStewardship",
		"workspace",
		"file",
		"tedi",
		"connection",
		"shareLink",
		"workspaceLink",
		"repeatingTask",
	]),
	title: z.string(),
	newOwner: z.string().nullable(),
});

const MemberRemovalPreviewItemSchema = z.union([
	HandoverItemSchema.pick({ id: true, kind: true, title: true }),
	z.object({ kind: HandoverItemSchema.shape.kind, hiddenCount: count }),
]);

export const MemberRemovalPreviewSchema = z.object({
	counts: MemberRemovalCountsSchema,
	items: z.object({
		transfers: z.array(MemberRemovalPreviewItemSchema),
		needsAccount: z.array(MemberRemovalPreviewItemSchema),
	}),
	reviewedInventory: z.string(),
	recipients: z.array(
		z.object({ memberId: z.string(), name: z.string(), email: z.string() }),
	),
	blockedByRepeatingTasks: z.boolean(),
	repeatingTaskDetails: z.array(RemovalScheduleSchema).optional(),
	uncheckedScheduleHosts: z.array(UncheckedScheduleHostSchema).optional(),
});

export const MemberRemovalSummarySchema = z.object({
	id: z.string(),
	memberId: z.string(),
	name: z.string().nullable(),
	email: z.string(),
	role: MemberRoleSchema.nullable(),
	removedAt: z.string(),
	removedBy: z.string(),
});

export const REMOVAL_CHECKS_ENTRY = "tedix:app/removal-checks";

export const RemovalCheckKindSchema = z.enum([
	"files",
	"schedule",
	"links",
	"connection",
	"departedAccess",
]);

export const RemovalCheckStatusSchema = z.enum([
	"passed",
	"failed",
	"intentionallyStopped",
	"replacementNeeded",
	"unchecked",
]);

export const RemovalCheckInputSchema = z
	.strictObject({
		check: RemovalCheckKindSchema,
		status: RemovalCheckStatusSchema,
		source: z.string().trim().min(1).max(1500),
	})
	.refine(
		({ check, status }) =>
			status === "intentionallyStopped"
				? check === "schedule" || check === "links" || check === "connection"
				: status !== "replacementNeeded" || check === "connection",
		{ path: ["status"], message: "This result does not apply to this check." },
	);

export const RemovalCheckSchema = RemovalCheckInputSchema.safeExtend({
	recordedAt: z.string(),
	recordedBy: z.string(),
});

export type RemovalCheckInput = z.infer<typeof RemovalCheckInputSchema>;
export type RemovalCheck = z.infer<typeof RemovalCheckSchema>;

export const MemberRemovalRecordSchema = MemberRemovalSummarySchema.extend({
	// Older removals can have an audit entry without a recorded handover.
	items: z.array(HandoverItemSchema).nullable(),
	scheduleChanges: z.array(RemovalScheduleSchema).optional(),
	checks: z.array(RemovalCheckSchema).optional(),
});

export type MemberRemovalSummary = z.infer<typeof MemberRemovalSummarySchema>;
export type HandoverItem = z.infer<typeof HandoverItemSchema>;
export type MemberRemovalPreviewItem = z.infer<
	typeof MemberRemovalPreviewItemSchema
>;
export type UncheckedScheduleHost = z.infer<typeof UncheckedScheduleHostSchema>;

export type RemovalSchedule = z.infer<typeof RemovalScheduleSchema>;
export type RemovalScheduleChange = z.infer<typeof RemovalScheduleChangeSchema>;
