import * as z from "zod";
import { MemberIdParamSchema } from "./common";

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
});

export const MemberRemovalPreviewSchema = z.object({
	counts: MemberRemovalCountsSchema,
	reviewedInventory: z.string(),
	recipients: z.array(
		z.object({ memberId: z.string(), name: z.string(), email: z.string() }),
	),
	blockedByRepeatingTasks: z.boolean(),
});
