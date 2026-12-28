import * as z from "zod";
import { AuditSearchFiltersSchema } from "./audit";
import { ListRulesInputSchema } from "./rules";

const page = z.number().int().min(1).max(25).default(10);
const memorySource = z.enum(["facts", "entities", "knowledge"]);
export const OrganizationReadSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("searchMemory"),
		source: memorySource,
		query: z.string().trim().min(1).max(500),
		limit: page,
	}),
	z.strictObject({
		action: z.literal("openMemory"),
		source: memorySource,
		id: z.string().trim().min(1).max(128),
	}),
	z.strictObject({ action: z.literal("getPurpose") }),
	z.strictObject({ action: z.literal("listPurposeRevisions"), limit: page }),
	z.strictObject({ action: z.literal("getGovernance") }),
	z.strictObject({ action: z.literal("listApprovalRules") }),
	z.strictObject({
		action: z.literal("listRules"),
		filters: ListRulesInputSchema.extend({
			limit: ListRulesInputSchema.shape.limit
				.default(10)
				.transform((limit) => Math.min(limit, 25)),
		}),
	}),
	z.strictObject({
		action: z.literal("searchAudit"),
		filters: AuditSearchFiltersSchema.extend({
			limit: page,
			cursor: z.string().max(2048).optional(),
		}).strict(),
	}),
]);
export const OrganizationRequestSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	senderSubject: z.string().min(1),
	conversationId: z.string().min(1).optional(),
	read: OrganizationReadSchema,
});
export type OrganizationRequest = z.output<typeof OrganizationRequestSchema>;
