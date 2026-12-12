import * as z from "zod";
import {
	WorkAgentSessionEffectiveStateSchema,
	WorkAgentSessionHarnessSchema,
} from "./work-agent-sessions";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";

export const OFFICE_ENTRY = "tedix:app/office";
export const AGENTS_ENTRY = "tedix:app/agents";
export const AGENT_SCORECARD_ENTRY = "tedix:app/agent-scorecard";
export const WORK_DISPATCH_ENTRY = "tedix:app/work";
export const WorkDispatchConfigSchema = z.strictObject({
	version: z.literal(1),
	projectId: z.uuid(),
	/**
	 * The people and agents this workspace's tasks can run with, in order. The
	 * first is preselected. Omitted, the app offers every built-in choice.
	 */
	choices: z
		.array(
			z.strictObject({
				executor: WorkExecutorSchema,
				label: z.string().trim().min(1).max(120),
			}),
		)
		.min(1)
		.max(12)
		.optional(),
});
export type WorkDispatchConfig = z.infer<typeof WorkDispatchConfigSchema>;

export const OfficeConfigSchema = z.strictObject({ version: z.literal(1) });
export const AgentsConfigSchema = z.strictObject({
	version: z.literal(1),
	projectId: z.uuid().optional(),
	states: z
		.array(WorkAgentSessionEffectiveStateSchema)
		.min(1)
		.max(6)
		.optional(),
	harnesses: z.array(WorkAgentSessionHarnessSchema).min(1).max(4).optional(),
});
export type AgentsConfig = z.infer<typeof AgentsConfigSchema>;
export const AgentScorecardConfigSchema = z.strictObject({
	version: z.literal(1),
	projectId: z.uuid().optional(),
});
export type AgentScorecardConfig = z.infer<typeof AgentScorecardConfigSchema>;

/** The computers agents run on, and the shared limits they wait for. */
export const COMPUTERS_ENTRY = "tedix:app/computers";
export const ComputersSectionSchema = z.enum(["computers", "limits"]);
export type ComputersSection = z.infer<typeof ComputersSectionSchema>;
export const ComputersConfigSchema = z.strictObject({
	version: z.literal(1),
	sections: z
		.array(ComputersSectionSchema)
		.min(1)
		.max(2)
		.refine((sections) => new Set(sections).size === sections.length, {
			message: "List each section once",
		})
		.optional()
		.describe("Sections to show, in order. Defaults to computers, limits."),
});
export type ComputersConfig = z.infer<typeof ComputersConfigSchema>;
