import * as z from "zod";

export const WORKSTATION_PROFILE_ID_VALUES = ["general"] as const;
export const WorkstationProfileIdSchema = z.enum(WORKSTATION_PROFILE_ID_VALUES);
export type WorkstationProfileId = z.infer<typeof WorkstationProfileIdSchema>;

export const WORKSTATION_ADAPTER_VALUES = [
	"think-isolate",
	"codemode-runtime",
	"sandbox-workstation",
	"workflow",
	"browser-connector",
	"mcp-connector",
	"artifacts",
	"artifact-fs",
] as const;
export const WorkstationAdapterSchema = z.enum(WORKSTATION_ADAPTER_VALUES);
export type WorkstationAdapter = z.infer<typeof WorkstationAdapterSchema>;

export const WORKSTATION_REPO_STRATEGY_VALUES = [
	"clone",
	"artifact-fs",
	"git-api-workspace",
] as const;
export const WorkstationRepoStrategySchema = z.enum(
	WORKSTATION_REPO_STRATEGY_VALUES,
);
export type WorkstationRepoStrategy = z.infer<
	typeof WorkstationRepoStrategySchema
>;

export const WORKSTATION_CAPABILITY_VALUES = [
	"artifacts",
	"approvals",
	"browser",
	"campaign-assets",
	"citations",
	"cms",
	"chat",
	"crm",
	"customer-transcript",
	"deploy",
	"email",
	"git",
	"github-cli",
	"logs",
	"memory",
	"mcp",
	"native-deps",
	"processes",
	"provider-api",
	"repo",
	"rationale",
	"sandbox-proof",
	"schedule",
	"search",
	"shell",
	"skills",
	"subagents",
	"tests",
	"workflow",
] as const;
export const WorkstationCapabilitySchema = z.enum(
	WORKSTATION_CAPABILITY_VALUES,
);
export type WorkstationCapability = z.infer<typeof WorkstationCapabilitySchema>;

export const WorkstationProfileSchema = z.object({
	id: WorkstationProfileIdSchema,
	title: z.string(),
	summary: z.string(),
	defaultEnvironment: z.string(),
	capabilities: z.array(WorkstationCapabilitySchema).min(1),
	defaultAdapters: z.array(WorkstationAdapterSchema).min(1),
	repoStrategy: WorkstationRepoStrategySchema.default("clone"),
	approvalTriggers: z.array(z.string()).default([]),
	collaboration: z.object({
		/**
		 * Exclusive is the safe default: one task episode owns the mutable
		 * workspace. Collaborative leases admit named tedis deliberately, while
		 * pool reuse only reuses capacity after the previous episode releases it.
		 */
		mode: z.enum(["exclusive", "collaborative"]),
		sharedWorkspace: z.boolean(),
		multipleTediSeats: z.boolean(),
	}),
});
export type WorkstationProfile = z.infer<typeof WorkstationProfileSchema>;

export const WORKSTATION_PROFILES: Record<
	WorkstationProfileId,
	WorkstationProfile
> = {
	general: WorkstationProfileSchema.parse({
		id: "general",
		title: "General workstation",
		summary:
			"Task-scoped OS, shell, process, repository, browser-preview, and artifact capabilities for work that cannot run in the Agent runtime.",
		defaultEnvironment: "Agent runtime with on-demand Sandbox escalation",
		capabilities: [
			"repo",
			"shell",
			"git",
			"github-cli",
			"tests",
			"processes",
			"browser",
			"mcp",
			"artifacts",
			"approvals",
		],
		defaultAdapters: [
			"think-isolate",
			"codemode-runtime",
			"sandbox-workstation",
			"browser-connector",
			"artifacts",
		],
		repoStrategy: "clone",
		approvalTriggers: ["push", "deploy", "write-secret", "delete-data"],
		collaboration: {
			mode: "exclusive",
			sharedWorkspace: false,
			multipleTediSeats: false,
		},
	}),
};

export function getWorkstationProfile(
	id: WorkstationProfileId,
): WorkstationProfile {
	return WORKSTATION_PROFILES[id];
}

export function recommendWorkstationProfileId(input: {
	objective?: string;
	requiredCapabilities?: WorkstationCapability[];
}): WorkstationProfileId {
	void input;
	return "general";
}
