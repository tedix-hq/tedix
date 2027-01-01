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

export const MemberRemovalRecordSchema = MemberRemovalSummarySchema.extend({
	// Older removals can have an audit entry without a recorded handover.
	items: z.array(HandoverItemSchema).nullable(),
});

export type MemberRemovalSummary = z.infer<typeof MemberRemovalSummarySchema>;
export type HandoverItem = z.infer<typeof HandoverItemSchema>;
export type MemberRemovalPreviewItem = z.infer<
	typeof MemberRemovalPreviewItemSchema
>;
export type UncheckedScheduleHost = z.infer<typeof UncheckedScheduleHostSchema>;
