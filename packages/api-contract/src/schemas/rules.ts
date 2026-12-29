import * as z from "zod";
import { LessonTriggersSchema } from "./agent-session-lessons";

export const RuleScopeSchema = z.enum(["organization", "personal"]);
export const RuleStateSchema = z.enum([
	"pending",
	"active",
	"retired",
	"rejected",
]);
export const RuleSchema = z.object({
	id: z.string(),
	text: z.string(),
	scope: RuleScopeSchema,
	ownerUserId: z.string().nullable(),
	origin: z.enum(["mined", "written"]),
	/** The original human author, when recorded. Resolve through the member directory. */
	authorUserId: z.string().nullable().optional(),
	state: RuleStateSchema,
	reviewStatus: z.string().nullable(),
	revision: z.number().int().positive(),
	reason: z.string().nullable(),
	source: z.string().nullable(),
	/** The files, commands and words that bring this rule up. */
	triggers: LessonTriggersSchema.nullable().default(null),
	/**
	 * A change to a team rule in use, waiting for an owner or admin. `text`
	 * repeats the current text when only the triggers would change.
	 */
	proposal: z
		.object({
			text: z.string(),
			triggers: LessonTriggersSchema.nullable().default(null),
			reason: z.string().nullable(),
			source: z.string().nullable(),
		})
		.nullable()
		.default(null),
	/** Proposals that were overwritten or withdrawn before anyone approved them. */
	replacedProposals: z
		.array(
			z.object({
				text: z.string().nullable(),
				triggers: LessonTriggersSchema.nullable(),
				reason: z.string().nullable(),
				source: z.string().nullable(),
				replacedAt: z.string(),
			}),
		)
		.default([]),
	/** Its evidence no longer stands, so agents do not get it until it is approved again. */
	held: z.boolean().default(false),
	/**
	 * Who last approved a team rule. Null while it waits, for personal rules,
	 * and for older rules that kept no record of it.
	 */
	approval: z
		.object({
			actorId: z.string(),
			at: z.string(),
			/** "tedix_os": a person approved it there. Null: not recorded. */
			surface: z.enum(["tedix_os"]).nullable(),
		})
		.nullable()
		.default(null),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	history: z.array(
		z.object({
			revision: z.number().int(),
			text: z.string(),
			writtenAt: z.string().nullable(),
		}),
	),
});
export type Rule = z.infer<typeof RuleSchema>;
export const CreateRuleInputSchema = z.strictObject({
	text: z.string().trim().min(1).max(8000),
	scope: RuleScopeSchema,
	reason: z.string().trim().min(1).max(2000).optional(),
	source: z.string().trim().min(1).max(2000).optional(),
});
export const GetRuleInputSchema = z.strictObject({ ruleId: z.string().uuid() });
export const ChangeRuleInputSchema = GetRuleInputSchema.extend({
	expectedRevision: z.number().int().positive(),
	reason: z.string().trim().min(1).max(2000).optional(),
});
export const UpdateRuleInputSchema = ChangeRuleInputSchema.extend({
	text: z.string().trim().min(1).max(8000),
	source: z.string().trim().min(1).max(2000).optional(),
});
export const ListRulesInputSchema = z.strictObject({
	scope: RuleScopeSchema.optional(),
	state: RuleStateSchema.optional(),
	limit: z.number().int().min(1).max(100).default(50),
	offset: z.number().int().min(0).default(0),
});
export const ListRulesResultSchema = z.object({
	rules: z.array(RuleSchema),
	nextOffset: z.number().int().nullable(),
});

export const ListPendingRuleApprovalsInputSchema = ListRulesInputSchema.pick({
	limit: true,
	offset: true,
});
export const ListPendingRuleApprovalsResultSchema = z.object({
	rules: z.array(
		RuleSchema.pick({ id: true, text: true, revision: true }).extend({
			authorName: z.string().nullable(),
		}),
	),
	nextOffset: z.number().int().nullable(),
});
