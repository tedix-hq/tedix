import * as z from "zod";
import { REVIEW_FINDING_LIMIT } from "@tedix/api-contract/utils/review-finding";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { WorkRunBlockSchema } from "@tedix/api-contract/schemas/work-run-block";
import { WorkEvidenceUriSchema } from "@tedix/api-contract/schemas/work-evidence";
import { THEME_COMMIT_EVIDENCE_KIND } from "@tedix/api-contract/schemas/site-versions";

const contractVersionSchema = z.number().int().positive();
export const evidenceRefsSchema = z
	.array(z.string().trim().min(1).max(2000))
	.max(30);
const resultProse = z.string().trim().max(1800).optional();
export const commonFields = {
	workItemId: z.uuid(),
	workVersion: z.number().int().positive(),
	contractVersion: contractVersionSchema.optional(),
	outcomeText: z.string().min(1).max(2000),
	evidenceRefs: evidenceRefsSchema.optional(),
	note: resultProse,
	summary: resultProse,
};
// Declarations are retained in laneResult metadata; landed commits are verified separately.
const proof = {
	commitSha: z
		.string()
		.regex(/^[a-f0-9]{40}$/)
		.optional(),
};
const repositoryProof = {
	repositoryProof: z
		.strictObject({
			repository: z
				.string()
				.regex(/^[\w.-]+\/[\w.-]+$/)
				.max(300),
			commitSha: z.string().regex(/^[a-f0-9]{40}$/),
			runId: z.number().int().positive().optional(),
			workflowName: z.string().min(1).max(300).optional(),
		})
		.optional(),
};
const existingCommits = {
	// The run changed nothing: these earlier commits on main already meet
	// the outcome. The runner checks each one before it counts.
	existingCommits: z
		.array(z.string().regex(/^[a-f0-9]{40}$/))
		.min(1)
		.max(10)
		.optional(),
};
const taskOutput = {
	// The output a Work's task contract asks for. The runner sends it with the
	// usage it measured; the agent never reports its own usage.
	taskOutput: z.record(z.string(), JsonValueSchema).optional(),
};
const checkEvidenceText = z.string().trim().min(1).max(1800);
const checkEvidence = z.union([
	checkEvidenceText,
	z
		.array(checkEvidenceText)
		.min(1)
		.transform((entries) => entries.join("\n"))
		.pipe(checkEvidenceText),
]);
const checkFindingSuffix = `… (cut at ${REVIEW_FINDING_LIMIT} characters)`;
const checkFinding = z
	.string()
	.trim()
	.overwrite((finding) => {
		if (finding.length <= REVIEW_FINDING_LIMIT) return finding;
		const prefix = finding
			.slice(0, REVIEW_FINDING_LIMIT - checkFindingSuffix.length)
			.replace(/[\uD800-\uDBFF]$/u, "")
			.trimEnd();
		return prefix + checkFindingSuffix;
	})
	.min(1)
	.max(REVIEW_FINDING_LIMIT);
export const laneResultDeclarationSchema = z.discriminatedUnion("outcome", [
	z.strictObject({
		...commonFields,
		...proof,
		...repositoryProof,
		...existingCommits,
		...taskOutput,
		attemptEvidence: z
			.discriminatedUnion("claimKey", [
				z.strictObject({
					claimKey: z.literal("delivery"),
					kind: z.enum([
						THEME_COMMIT_EVIDENCE_KIND,
						"skill_revision",
						"runtime_app_revision",
						"test_report",
					]),
					uri: WorkEvidenceUriSchema,
				}),
				z.strictObject({
					claimKey: z.literal("verification"),
					kind: z.literal("test_report"),
					uri: WorkEvidenceUriSchema,
				}),
			])
			.optional(),
		outcome: z.literal("completed"),
	}),
	z.strictObject({
		...commonFields,
		...proof,
		outcome: z.literal("incomplete"),
		remaining: z.string().min(1).max(1800),
	}),
	// The change is on main, but its result could not be confirmed.
	z.strictObject({
		...commonFields,
		...proof,
		...repositoryProof,
		...existingCommits,
		outcome: z.literal("landed_unverified"),
		unverified: z.string().min(1).max(1800),
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("waiting_on_user"),
		interactionId: z.uuid(),
		requestVersion: z.number().int().positive(),
		orgId: z.uuid(),
		userId: z.string().min(1).max(300),
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("blocked"),
		blocked: WorkRunBlockSchema,
	}),
	z.strictObject({
		...commonFields,
		outcome: z.literal("deferred"),
		reason: z.string().min(1).max(1800),
		until: z.iso.datetime().optional(),
		// A wait only a date can end; the runner records it as the Work's start date.
		notBefore: z.iso.datetime().optional(),
	}),
	// A review step's result is a verdict on the original Work, not a run outcome.
	z
		.strictObject({
			...commonFields,
			outcome: z.literal("review_verdict"),
			verdict: z.enum(["pass", "fail", "cannot_judge"]),
			// pass: what was checked. fail: the unmet parts of the contract.
			// cannot_judge: what evidence or access is missing.
			evidence: checkEvidence.optional(),
			findings: z.array(checkFinding).max(20).optional(),
			missing: z.string().trim().min(1).max(1800).optional(),
			missingCapability: z.string().trim().min(1).max(200).optional(),
			// Set when time alone is missing: Tedix runs the check again then.
			recheckAt: z.iso.datetime().optional(),
			// Who can supply anything else that is missing. "person" only when no
			// agent may do it, because it asks the Work's owner.
			suppliedBy: z
				.strictObject({
					kind: z.enum(["person", "agent", "runner"]),
					name: z
						.string()
						.trim()
						.min(1)
						.overwrite((name) => name.slice(0, 200)),
				})
				.optional(),
			// cannot_judge when the result is landed but not live: the check waits,
			// without runs, for a Ship deploy containing this commit.
			blocked: WorkRunBlockSchema.optional(),
			// fail: people are affected by the fault now, so its Fix comes first.
			urgent: z.boolean().optional(),
			// The result version the brief names; a verdict on another version is none.
			coversVersion: z.string().trim().min(1).max(1000).optional(),
		})
		.refine(
			(result) => result.verdict === "pass" || result.findings?.length !== 0,
			{
				path: ["findings"],
				message:
					"Omit findings or provide at least one finding for this verdict",
			},
		)
		.refine(
			(result) =>
				(result.findings?.reduce(
					(length, finding) => length + finding.length,
					0,
				) ?? 0) <= 16_000,
			{
				path: ["findings"],
				message: "Review findings must total at most 16000 characters",
			},
		),
	z.strictObject({
		...commonFields,
		...taskOutput,
		outcome: z.literal("already_satisfied"),
		// Retain older receipts so one missing approval cannot stop the whole dispatcher.
		ciApprovalId: z.uuid().optional(),
		commitSha: z.string().regex(/^[a-f0-9]{40}$/),
		runId: z.number().int().positive(),
		workflowName: z.string().min(1).max(300),
		minimumCommit: z.string().regex(/^[a-f0-9]{7,40}$/),
		rootCause: z.string().min(10).max(1000),
	}),
]);
export type LaneResultDeclaration = z.infer<typeof laneResultDeclarationSchema>;
export const LaneResultSchema = laneResultDeclarationSchema.and(
	z.object({ contractVersion: contractVersionSchema }),
);
export type LaneResult = z.infer<typeof LaneResultSchema>;
