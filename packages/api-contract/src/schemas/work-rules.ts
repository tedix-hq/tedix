/**
 * Organization rules learned from past incidents.
 *
 * A rule says when it applies (plain words plus a matcher on what the Work
 * touched), what to check, and the incidents or Work behind it. Rules are
 * organization data: each area keeps its own list in its project metadata
 * under `workRules`, and every rule applies to any Work in the organization
 * whose change matches. The maker applies matching rules while verifying its
 * own result; a check applies them only when one is pulled in. Matching lives
 * in `@tedix/context-core/work-rules`.
 */
import * as z from "zod";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";

const Needle = z.string().trim().min(1).max(200);
const PathGlob = z.string().trim().min(1).max(300);

export const WorkRuleMatcherSchema = z
	.strictObject({
		paths: z
			.array(PathGlob)
			.max(20)
			.optional()
			.describe("Files or documents the Work changed, as globs"),
		added: z
			.strictObject({
				contains: z.array(Needle).min(1).max(20),
				in: z.array(PathGlob).max(20).optional(),
			})
			.optional()
			.describe(
				"Text the Work added (case-insensitive), optionally only in changes whose path matches `in`",
			),
		text: z
			.array(Needle)
			.max(20)
			.optional()
			.describe(
				"Words in the Work's title, description or accepted outcome (case-insensitive)",
			),
		tools: z
			.array(Needle)
			.max(20)
			.optional()
			.describe("Tools or commands the Work used (case-insensitive)"),
		kinds: z
			.array(WorkItemKindSchema)
			.max(20)
			.optional()
			.describe("Only Work of these kinds; any kind when omitted"),
	})
	.refine(
		(match) =>
			Boolean(
				match.paths?.length ||
				match.added ||
				match.text?.length ||
				match.tools?.length,
			),
		"A rule needs at least one of paths, added, text or tools",
	);
export type WorkRuleMatcher = z.infer<typeof WorkRuleMatcherSchema>;

export const WorkRuleSourceSchema = z.strictObject({
	label: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.describe("What happened, e.g. `30 Nov outages`"),
	ref: z
		.string()
		.trim()
		.min(1)
		.max(300)
		.optional()
		.describe("Work Item id, incident link or commit behind it"),
	date: z.iso.date().optional(),
});

export const WorkRuleStateSchema = z.enum(["proposed", "active", "retired"]);

export const WorkRuleSchema = z.strictObject({
	id: z
		.string()
		.trim()
		.regex(/^[a-z0-9][a-z0-9-]{0,79}$/)
		.describe("Short stable name, unique within the area"),
	appliesWhen: z
		.string()
		.trim()
		.min(1)
		.max(500)
		.describe("When the rule applies, in plain words"),
	match: WorkRuleMatcherSchema,
	check: z.string().trim().min(1).max(2000).describe("What to check"),
	sources: z
		.array(WorkRuleSourceSchema)
		.min(1)
		.max(20)
		.describe("The incidents or Work behind the rule"),
	state: WorkRuleStateSchema.default("active").describe(
		"Only active rules are applied; proposed rules wait to be adopted and retired ones stay for history",
	),
	addedAt: z.iso.date().optional(),
});
export type WorkRule = z.infer<typeof WorkRuleSchema>;

export const WorkRulesSchema = z
	.array(WorkRuleSchema)
	.max(50)
	.refine(
		(rules) => new Set(rules.map((rule) => rule.id)).size === rules.length,
		"Rule ids must be unique within an area",
	);

export const MatchWorkRulesInputSchema = z.strictObject({
	id: z.uuid(),
	changes: z
		.array(
			z.strictObject({
				path: z.string().trim().min(1).max(500),
				added: z.string().max(4000).optional(),
			}),
		)
		.max(500)
		.default([])
		.describe(
			"What the Work changed: one entry per file or document, with the text it added when known",
		),
	tools: z
		.array(z.string().trim().min(1).max(200))
		.max(50)
		.default([])
		.describe("Tools or commands the Work used"),
});
export type MatchWorkRulesInput = z.input<typeof MatchWorkRulesInputSchema>;

export const MatchedWorkRuleSchema = z.object({
	id: z.string(),
	area: z.object({ id: z.string(), name: z.string() }),
	appliesWhen: z.string(),
	check: z.string(),
	sources: z.array(WorkRuleSourceSchema),
	reasons: z.array(z.string()).describe("Why this rule applies to this Work"),
});
export type MatchedWorkRule = z.infer<typeof MatchedWorkRuleSchema>;

export const MatchWorkRulesResultSchema = z.object({
	workItemId: z.string(),
	checked: z
		.number()
		.int()
		.nonnegative()
		.describe("Active rules in the organization that were checked"),
	rules: z.array(MatchedWorkRuleSchema),
});
export type MatchWorkRulesResult = z.infer<typeof MatchWorkRulesResultSchema>;
