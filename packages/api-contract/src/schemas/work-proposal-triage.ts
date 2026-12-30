import * as z from "zod";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";

export const WorkProposalTriageSettingsSchema = z.strictObject({
	enabled: z.boolean(),
	confidence: z.number().min(0.5).max(1),
	autoStartRisks: z.array(z.enum(["low", "medium"])).max(2),
	workKinds: z.array(WorkItemKindSchema).max(WorkItemKindSchema.options.length),
	duplicateSimilarity: z.number().min(0.8).max(1),
	recentlyLandedDays: z.number().int().min(1).max(90),
	digestMinutes: z.number().int().min(2).max(1440),
	maxCostUsd: z.number().min(0).max(100_000).nullable(),
	maxTokens: z.number().int().min(0).max(100_000_000).nullable(),
});
export const WorkProposalTriageOverrideSchema =
	WorkProposalTriageSettingsSchema.partial();
export type WorkProposalTriageSettings = z.infer<
	typeof WorkProposalTriageSettingsSchema
>;

export const DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS: WorkProposalTriageSettings =
	{
		enabled: true,
		confidence: 0.9,
		autoStartRisks: ["low", "medium"],
		workKinds: WorkItemKindSchema.options,
		duplicateSimilarity: 0.95,
		recentlyLandedDays: 30,
		digestMinutes: 10,
		maxCostUsd: null,
		maxTokens: null,
	};

export const WorkProposalVerdictSchema = z.strictObject({
	id: z.uuid(),
	decision: z.enum(["accept", "decline", "duplicate", "hold"]),
	checks: z.array(z.string()),
	score: z.number().min(0).max(1).nullable(),
	reason: z.string(),
	recommendation: z.string(),
	decider: z.enum(["checks", "Clef", "Jev"]),
	duplicateOfWorkItemId: z.string().optional(),
	digestAfter: z.string().optional(),
});
export type WorkProposalVerdict = z.infer<typeof WorkProposalVerdictSchema>;

/**
 * The proposal decision to show for Work, derived on the server from every
 * proposal decision and the Work's Attempts. `reversible` is the same rule
 * the reversal API enforces, so a page never offers a reversal it refuses.
 */
export const WorkProposalVerdictStateSchema = z.object({
	/** current: Tedix's newest decision still stands; superseded: a person decided after it; reversed: the owner corrected it. */
	status: z.enum(["current", "superseded", "reversed"]),
	verdict: WorkProposalVerdictSchema,
	/** The owner's reason, when the verdict was reversed. */
	ownerReason: z.string().nullable(),
	reversible: z.boolean(),
	/** The Work version a reversal must name. */
	workItemVersion: z.number().int().positive(),
});
export type WorkProposalVerdictState = z.infer<
	typeof WorkProposalVerdictStateSchema
>;

/** The proposal author's explicit acceptance criterion. */
export function proposalDoneWhen(
	description: string | null,
): string | undefined {
	const done =
		/^#{2,6} Done when[^\S\n]*\r?\n([\s\S]*?)(?=\r?\n#{1,6} |(?![\s\S]))/im
			.exec(description ?? "")?.[1]
			?.trim();
	return done && done.length <= 2000 ? done : undefined;
}

/** The tedis a person may give a task to. */
export const TaskTedisSchema = z.object({
	defaultTediId: z
		.uuid()
		.nullable()
		.describe(
			"The tedi that does a task assigned to plain 'tedi' when you accept it; null when the organization has none you may use.",
		),
	data: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
export type TaskTedis = z.infer<typeof TaskTedisSchema>;
