import * as z from "zod";
import { OwnedChannelAuthorizationReceiptSchema } from "./mcp-governance";

/**
 * Owner/admin user steering input for a bounded CMO-owned blog campaign. The server adds
 * every invariant field in the strict receipt; callers only choose the
 * campaign, exact draft ids, and expiry.
 */
export const AuthorizeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		contentIds: OwnedChannelAuthorizationReceiptSchema.shape.contentIds,
		validUntil: OwnedChannelAuthorizationReceiptSchema.shape.validUntil,
	})
	.strict();

export const RevokeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		reason: z.string().trim().min(1).max(2_000),
	})
	.strict();
