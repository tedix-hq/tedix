/**
 * Tedi configuration: tool and self-improvement policy, budgets, quiet hours,
 * channels and repository settings.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	BrowserHostnamePolicySchema,
	BrowserSessionPolicySchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import { TediWebSearchPolicySchema } from "./web-search";

export const AiGatewayModelTierSchema = z.enum([
	"economy",
	"balanced",
	"frontier",
]);
export type AiGatewayModelTier = z.infer<typeof AiGatewayModelTierSchema>;

export const AiGatewayAdmissionPolicySchema = z.object({
	allowedModelTiers: z.array(AiGatewayModelTierSchema).min(1).max(3).optional(),
});
export type AiGatewayAdmissionPolicy = z.infer<
	typeof AiGatewayAdmissionPolicySchema
>;

export const ToolPolicySchema = z.object({
	/** Optional exact ceilings. Empty arrays disable that surface. */
	runtimeTools: z.array(z.string().min(1).max(100)).max(100).optional(),
	mcpScopes: z.array(z.string().min(1).max(100)).max(100).optional(),
	mcpEndpoints: z
		.array(z.string().regex(/^[A-Za-z][A-Za-z0-9/]*$/))
		.max(100)
		.optional(),
	bash: z
		.enum(["always-allow", "approve-first-then-allow", "always-approve"])
		.default("approve-first-then-allow"),
	browser: z.enum(["always-allow", "always-approve"]).default("always-allow"),
	browserEgress: BrowserHostnamePolicySchema.optional(),
	browserSession: BrowserSessionPolicySchema.optional(),
	/** `off` hides web search for this tedi when its organization enabled it. */
	webSearch: TediWebSearchPolicySchema.optional(),
	github: z.enum(["always-allow", "always-approve"]).default("always-allow"),
	deploy: z.enum(["always-allow", "always-approve"]).default("always-approve"),
	/**
	 * `write` lets this tedi's delegated runs use Work tools with the Work
	 * scopes of its capability profile, for a tedi that supervises Work. Unset
	 * keeps delegated runs to Work reads.
	 */
	delegatedWork: z.enum(["read", "write"]).optional(),
	/**
	 * `low-medium-coding` lets this tedi grant one more run on a held coding
	 * Work Item of low or medium risk in a project it leads or stewards, with a
	 * reason. Unset keeps it off. Only a person can set it.
	 */
	workAttemptGrant: z.enum(["low-medium-coding"]).optional(),
});
export type ToolPolicy = z.infer<typeof ToolPolicySchema>;

export const SelfImprovementPolicySchema = z.object({
	memoryAppend: z.enum(["auto", "approval-required"]).default("auto"),
	skillRefUpdate: z
		.enum(["auto", "pr-required", "pr-and-approval"])
		.default("pr-required"),
	newSkill: z
		.enum(["pr-required", "pr-and-approval"])
		.default("pr-and-approval"),
	cronJob: z.enum(["auto", "approval-required"]).default("approval-required"),
	configChange: z
		.enum(["auto", "approval-required"])
		.default("approval-required"),
});
export type SelfImprovementPolicy = z.infer<typeof SelfImprovementPolicySchema>;

// Per-tedi runtime ceilings. Usage limits are monthly Tedix credits from the
// organization pool; an admin-set monthly credit cap for one tedi lives in
// billing, not here.
export const TediBudgetsSchema = z.object({
	maxCronJobs: z.number().default(20),
	maxIterationsPerTask: z.number().default(-1),
	browserBudgetDaily: z.number().default(50),
	aiGatewayPolicy: AiGatewayAdmissionPolicySchema.optional(),
});
export type TediBudgets = z.infer<typeof TediBudgetsSchema>;

export const QuietHoursSchema = z.object({
	start: z.string().default("22:00"),
	end: z.string().default("07:00"),
	timezone: z.string().default("Europe/Berlin"),
	emergencyOverride: z.boolean().default(true),
});
export type QuietHours = z.infer<typeof QuietHoursSchema>;

export const ChannelConfigSchema = z.record(z.string(), JsonValueSchema);

export const ChannelsConfigSchema = z.strictObject({
	telegram: ChannelConfigSchema.optional().describe(
		"Absent until an operator configures Telegram for this tedi.",
	),
	signal: ChannelConfigSchema.optional().describe(
		"Absent until an operator configures Signal for this tedi.",
	),
	voice: ChannelConfigSchema.optional().describe(
		"Absent until an operator configures Voice for this tedi.",
	),
});
export type ChannelsConfig = z.infer<typeof ChannelsConfigSchema>;

export const RepoConfigSchema = z.object({
	repoUrl: z
		.string()
		.url()
		.startsWith("https://", "Repository URL must use HTTPS"),
	branch: z.string().min(1).max(100).optional(),
	worktreePath: z.string().min(1).max(512).optional(),
	githubRepositoryId: z
		.number()
		.int()
		.positive()
		.safe()
		.optional()
		.describe(
			"Immutable GitHub repository id; absent until workstation GitHub App authority is explicitly configured.",
		),
	githubInstallationId: z
		.number()
		.int()
		.positive()
		.safe()
		.optional()
		.describe(
			"GitHub App installation id; absent until repository-scoped workstation authority is provisioned.",
		),
	githubAppEnabled: z
		.boolean()
		.optional()
		.describe(
			"Explicit per-tedi GitHub App authority switch; absence remains fail-closed for existing repo configurations.",
		),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;
