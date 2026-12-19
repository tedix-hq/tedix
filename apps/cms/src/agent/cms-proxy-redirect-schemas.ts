import {
	notFoundListResponseSchema,
	notFoundSummaryResponseSchema,
	redirectListResponseSchema,
	redirectSchema,
} from "emdash/api/schemas";
import * as z from "zod";

// Emdash redirect rules: 3xx statuses need a destination; 410 and 451 are terminal.
const REDIRECT_STATUSES = [301, 302, 307, 308] as const;

const RedirectRuleType = z
	.union([...REDIRECT_STATUSES, 410, 451].map((code) => z.literal(code)))
	.describe(
		"HTTP status: 301/308 permanent, 302/307 temporary, 410 gone or 451 unavailable (410 and 451 take no destination). New rules default to 301",
	);

const RedirectPath = z
	.string()
	.min(1)
	.describe(
		"Site path starting with /. Patterns use [param] and [...rest] segments, for example /blog/[slug]",
	);

const RedirectDestination = z
	.string()
	.describe(
		"Site path starting with / for 3xx rules; omit or use an empty string for 410 and 451",
	);

const redirectOutput = z.object({
	success: z.literal(true),
	data: z.fromJSONSchema(redirectSchema.toJSONSchema()),
});

export const CMS_PROXY_REDIRECT_SCHEMAS = {
	list_redirects: {
		input: z.object({
			search: z
				.string()
				.optional()
				.describe("Match text in the source or destination path"),
			group: z.string().optional().describe("Only rules in this group"),
			enabled: z.boolean().optional(),
			auto: z
				.boolean()
				.optional()
				.describe("true lists rules Emdash created when a slug changed"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().max(2048).optional(),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(redirectListResponseSchema.toJSONSchema()),
		}),
	},
	get_redirect: {
		input: z.object({ id: z.string().min(1) }),
		output: redirectOutput,
	},
	create_redirect: {
		input: z
			.object({
				source: RedirectPath,
				destination: RedirectDestination.optional(),
				type: RedirectRuleType.optional(),
				enabled: z.boolean().optional().describe("Defaults to true"),
				groupName: z.string().nullable().optional(),
			})
			.refine(
				(rule) =>
					!REDIRECT_STATUSES.includes(
						(rule.type ?? 301) as (typeof REDIRECT_STATUSES)[number],
					) || !!rule.destination,
				{
					message: "destination is required for 301, 302, 307 and 308",
					path: ["destination"],
				},
			),
		output: redirectOutput,
	},
	update_redirect: {
		input: z.object({
			id: z.string().min(1),
			source: RedirectPath.optional(),
			destination: RedirectDestination.optional(),
			type: RedirectRuleType.optional(),
			enabled: z.boolean().optional(),
			groupName: z.string().nullable().optional(),
		}),
		output: redirectOutput,
	},
	delete_redirect: {
		input: z.object({ id: z.string().min(1) }),
	},
	list_404_log: {
		input: z.object({
			search: z.string().optional().describe("Match text in the missed path"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().max(2048).optional(),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(notFoundListResponseSchema.toJSONSchema()),
		}),
	},
	get_404_summary: {
		input: z.object({
			limit: z
				.number()
				.int()
				.min(1)
				.max(100)
				.optional()
				.describe("Number of paths to return, most frequent first"),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(notFoundSummaryResponseSchema.toJSONSchema()),
		}),
	},
} as const;
