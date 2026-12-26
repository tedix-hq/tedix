import * as z from "zod";
import { JsonRecordSchema } from "@tedix/api-contract/schemas/work-item-fields";

export const WorkAttemptStatusSchema = z.enum([
	"queued",
	"running",
	"paused",
	"waiting",
	"retrying",
	"failed",
	"expired",
	"finished",
	"cancelled",
]);

export const WorkAttemptOutcomeSchema = z.enum([
	"waiting_on_user",
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"cancelled",
	"expired",
]);

export const WorkAttemptCompletionSchema = z.strictObject({
	expectedWorkItemVersion: z.number().int().positive(),
});

const CommitShaSchema = z.string().regex(/^[a-f0-9]{40}$/);

/**
 * What the runner did with the commits of a tedi it publishes for: kept them
 * for a review by another agent, or pushed them to main without one.
 */
export const TediCommitSchema = z.discriminatedUnion("state", [
	z.strictObject({
		state: z.literal("needs_review"),
		commitSha: CommitShaSchema,
		/** The Git ref in the runner's repository that keeps the commit. */
		ref: z.string().min(1).max(300),
		/** The computer whose repository has it. */
		machine: z.string().trim().min(1).max(200),
		reason: z.string().trim().min(1).max(2000),
		/** Checks that already passed on it in the sandbox. */
		checks: z.array(z.string().max(300)).max(50),
	}),
	z.strictObject({
		state: z.literal("published"),
		commits: z.array(CommitShaSchema).min(1).max(50),
	}),
]);
export type TediCommit = z.infer<typeof TediCommitSchema>;

const ArtifactsRepositoryNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9._-]+$/);

/** Opt-in repository isolation requested when an Attempt starts. */
export const WorkAttemptRepositoryRequestSchema = z.discriminatedUnion("mode", [
	z
		.object({
			mode: z.literal("create"),
		})
		.strict(),
	z
		.object({
			mode: z.literal("fork"),
			sourceRepositoryName: ArtifactsRepositoryNameSchema,
			sourceRef: z.string().trim().min(1).max(300).default("HEAD"),
			expectedBaseRevision: z
				.string()
				.regex(/^[a-f0-9]{40}$/)
				.optional()
				.describe(
					"Optional exact source commit fence; a changed source ref fails closed.",
				),
		})
		.strict(),
]);
export type WorkAttemptRepositoryRequest = z.infer<
	typeof WorkAttemptRepositoryRequestSchema
>;

/** Secret-free Artifacts provenance persisted on an Attempt and returned by start. */
export const WorkAttemptRepositorySchema = z
	.object({
		version: z.literal(1),
		provider: z.literal("cloudflare_artifacts"),
		status: z.enum(["ready", "unavailable"]),
		mode: z.enum(["create", "fork"]),
		repositoryName: ArtifactsRepositoryNameSchema,
		repositoryId: z.string().trim().min(1).max(300).nullable(),
		remote: z.url().nullable(),
		defaultBranch: z.string().trim().min(1).max(300).nullable(),
		sourceRepositoryName: ArtifactsRepositoryNameSchema.nullable(),
		sourceRef: z.string().trim().min(1).max(300).nullable(),
		baseRevision: z
			.string()
			.regex(/^[a-f0-9]{40}$/)
			.nullable(),
		workItemId: z.uuid(),
		workItemVersion: z.number().int().positive(),
		admissionSpecRevision: z.string().trim().min(1).max(200),
		admissionId: z.uuid(),
		attemptId: z.uuid(),
		observedAt: z.iso.datetime(),
		reason: z.string().trim().min(1).max(2_000).nullable(),
	})
	.strict();
export type WorkAttemptRepository = z.infer<typeof WorkAttemptRepositorySchema>;

const GitRevisionSchema = z.string().regex(/^[a-f0-9]{40}$/);

const RepositoryReviewPathSchema = z
	.string()
	.max(2_000)
	.refine(
		(path) =>
			!path.startsWith("/") &&
			!path.includes("\\") &&
			!/[\u0000-\u001f]/.test(path) &&
			path.split("/").length <= 32 &&
			(path === "" ||
				path
					.split("/")
					.every((part) => part !== "" && part !== "." && part !== "..")),
		"Use a repository-relative path without traversal",
	);

export const WorkRepositoryReviewInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		expectedHeadRevision: GitRevisionSchema,
		operation: z.enum(["tree", "history", "compare"]),
		path: RepositoryReviewPathSchema.default(""),
		offset: z.number().int().min(0).max(10_000).default(0),
	})
	.strict();

const RepositoryReviewFileSchema = z.object({
	status: z.enum(["text", "binary", "too_large", "missing"]),
	text: z.string().max(262_144).nullable(),
	bytes: z.number().int().nonnegative().nullable(),
});

/** Settlement-time claims that carry an Artifacts result into canonical review. */
export const WorkAttemptRepositoryLifecycleSchema = z
	.object({
		version: z.literal(1),
		headRevision: GitRevisionSchema,
		review: z
			.object({
				status: z.enum(["not_reviewed", "approved", "changes_requested"]),
				evidenceRef: z.string().trim().min(1).max(2_000).nullable(),
				reviewedAt: z.iso.datetime().nullable(),
			})
			.strict(),
		merge: z
			.object({
				status: z.enum(["not_merged", "merged"]),
				canonicalLedger: z.literal("github_main").nullable(),
				repository: z.string().trim().min(1).max(300).nullable(),
				commitSha: GitRevisionSchema.nullable(),
				mergedAt: z.iso.datetime().nullable(),
			})
			.strict(),
		deployment: z
			.object({
				status: z.enum(["not_deployed", "deployed", "failed"]),
				surface: z.string().trim().min(1).max(200).nullable(),
				revision: z.string().trim().min(1).max(300).nullable(),
				evidenceRef: z.string().trim().min(1).max(2_000).nullable(),
				observedAt: z.iso.datetime().nullable(),
			})
			.strict(),
	})
	.strict()
	.superRefine((value, context) => {
		if (
			value.review.status !== "not_reviewed" &&
			(!value.review.evidenceRef || !value.review.reviewedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["review"],
				message: "A completed review requires evidenceRef and reviewedAt",
			});
		}
		if (
			value.review.status === "not_reviewed" &&
			(value.review.evidenceRef || value.review.reviewedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["review"],
				message: "An unreviewed result cannot carry a review receipt",
			});
		}
		if (
			value.merge.status === "merged" &&
			(!value.merge.canonicalLedger ||
				!value.merge.repository ||
				!value.merge.commitSha ||
				!value.merge.mergedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["merge"],
				message: "A merge requires the canonical GitHub main receipt",
			});
		}
		if (
			value.merge.status === "not_merged" &&
			(value.merge.canonicalLedger ||
				value.merge.repository ||
				value.merge.commitSha ||
				value.merge.mergedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["merge"],
				message: "An unmerged result cannot carry a merge receipt",
			});
		}
		if (
			value.deployment.status !== "not_deployed" &&
			(!value.deployment.surface ||
				!value.deployment.revision ||
				!value.deployment.evidenceRef ||
				!value.deployment.observedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["deployment"],
				message: "A deployment result requires a live receipt",
			});
		}
		if (
			value.deployment.status === "not_deployed" &&
			(value.deployment.surface ||
				value.deployment.revision ||
				value.deployment.evidenceRef ||
				value.deployment.observedAt)
		) {
			context.addIssue({
				code: "custom",
				path: ["deployment"],
				message: "An undeployed result cannot carry a deployment receipt",
			});
		}
	});
export type WorkAttemptRepositoryLifecycle = z.infer<
	typeof WorkAttemptRepositoryLifecycleSchema
>;

export const WorkRepositoryReviewResultSchema = z.object({
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	baseRevision: GitRevisionSchema.nullable(),
	headRevision: GitRevisionSchema,
	repository: z
		.object({
			name: ArtifactsRepositoryNameSchema,
			mode: z.enum(["create", "fork"]),
			defaultBranch: z.string().trim().min(1).max(300).nullable(),
			sourceRepositoryName: ArtifactsRepositoryNameSchema.nullable(),
			sourceRef: z.string().trim().min(1).max(300).nullable(),
		})
		.strict(),
	lifecycle: WorkAttemptRepositoryLifecycleSchema,
	currentHeadRevision: GitRevisionSchema.nullable(),
	path: RepositoryReviewPathSchema,
	operation: z.enum(["tree", "history", "compare"]),
	entries: z
		.array(
			z.object({
				name: z.string(),
				type: z.enum(["tree", "blob", "symlink", "gitlink", "exec"]),
				hash: GitRevisionSchema,
				change: z.enum(["unchanged", "added", "removed", "modified"]),
			}),
		)
		.max(500),
	commits: z
		.array(
			z.object({
				hash: GitRevisionSchema,
				message: z.string().max(4_000),
				authoredAt: z.number(),
			}),
		)
		.max(50),
	nextOffset: z.number().int().nonnegative().nullable(),
	truncated: z.boolean(),
	base: RepositoryReviewFileSchema.nullable(),
	head: RepositoryReviewFileSchema.nullable(),
});
export type WorkRepositoryReviewInput = z.infer<
	typeof WorkRepositoryReviewInputSchema
>;
export type WorkRepositoryReviewResult = z.infer<
	typeof WorkRepositoryReviewResultSchema
>;

const SettlementCommitSchema = z.string().regex(/^[a-f0-9]{40}$/i);
const SettlementCommitsSchema = z.array(SettlementCommitSchema).min(1).max(100);
const SettlementEvidence = {
	evidenceId: z.uuid(),
	evidenceUri: z.string().min(1).max(2000),
};
export const RuntimeAppProofTargetSchema = z.strictObject({
	workspaceId: z.uuid(),
	gadgetId: z.uuid(),
	revision: z.number().int().positive(),
	revisionId: z.uuid(),
});
export type RuntimeAppProofTarget = z.infer<typeof RuntimeAppProofTargetSchema>;

export const WorkAttemptSettlementSchema = z.discriminatedUnion("mode", [
	z.strictObject({
		mode: z.literal("commit"),
		commitShas: SettlementCommitsSchema,
	}),
	z.strictObject({
		mode: z.literal("existing_commits"),
		commitShas: SettlementCommitsSchema,
		repository: z.string().min(1).max(300).optional(),
	}),
	z.strictObject({
		mode: z.literal("verified_existing"),
		commitSha: SettlementCommitSchema,
		runId: z.number().int().positive(),
		runAttempt: z.number().int().positive(),
		runCommitSha: SettlementCommitSchema,
		evidenceUri: z.string().min(1).max(2000),
		rootCause: z.string().min(1).max(2000),
		ciApprovalId: z.uuid(),
	}),
	z.strictObject({
		mode: z.literal("repository_commit"),
		repository: z.string().min(1).max(300),
		commitSha: SettlementCommitSchema,
		runId: z.number().int().positive(),
		runAttempt: z.number().int().positive(),
		runCommitSha: SettlementCommitSchema,
		evidenceUri: z.string().min(1).max(2000),
	}),
	z.strictObject({
		mode: z.literal("native_sheet_revision"),
		...SettlementEvidence,
		workspaceId: z.uuid(),
		outputId: z.uuid(),
		revision: z.number().int().positive(),
		revisionId: z.uuid(),
	}),
	z.strictObject({
		mode: z.literal("runtime_app_revision"),
		...SettlementEvidence,
		...RuntimeAppProofTargetSchema.shape,
	}),
	z.strictObject({
		mode: z.literal("skill_revision"),
		...SettlementEvidence,
		skillId: z.string().min(1),
		skillRevision: z.number().int().positive(),
		skillRunId: z.string().min(1),
	}),
	z.strictObject({
		mode: z.literal("cms_theme_commit"),
		...SettlementEvidence,
	}),
	z.strictObject({
		mode: z.literal("local_branch"),
		...SettlementEvidence,
		branch: z.string().min(1).max(200),
		baseCommit: SettlementCommitSchema,
		commitSha: SettlementCommitSchema,
		commitShas: SettlementCommitsSchema,
	}),
]);

export type WorkAttemptSettlement = z.infer<typeof WorkAttemptSettlementSchema>;

type SkillRevisionTarget = Pick<
	Extract<WorkAttemptSettlement, { mode: "skill_revision" }>,
	"skillId" | "skillRevision" | "skillRunId"
>;
/**
 * Work evidence naming a live skill revision and a completed run on it. The
 * skill may belong to another organization, so the server reads both.
 */
export function skillRevisionEvidenceUri(target: {
	skillId: string;
	skillRevision: number | string;
	skillRunId: string;
}): string {
	return `tedix://skills/${target.skillId}/revisions/${target.skillRevision}/runs/${target.skillRunId}`;
}
export function parseSkillRevisionEvidenceUri(
	uri: string,
): SkillRevisionTarget | undefined {
	const match =
		/^tedix:\/\/skills\/([a-f0-9-]{36})\/revisions\/([1-9]\d{0,8})\/runs\/([a-f0-9-]{36})$/.exec(
			uri,
		);
	return match
		? {
				skillId: match[1]!,
				skillRevision: Number(match[2]),
				skillRunId: match[3]!,
			}
		: undefined;
}

export function workSettlementCommits(
	settlement: WorkAttemptSettlement | undefined,
): string[] {
	if (!settlement) return [];
	switch (settlement.mode) {
		case "commit":
		case "existing_commits":
		case "local_branch":
			return settlement.commitShas;
		case "verified_existing":
		case "repository_commit":
			return [settlement.commitSha];
		default:
			return [];
	}
}

/**
 * A Git ref a reviewer may pin: an exact commit hash or a branch/tag/HEAD
 * name. Range (`..`) and reflog (`@{`) syntax is rejected because the
 * Artifacts binding resolves a single branch, tag, or commit.
 */
export const WorkAttemptRepositoryRefSchema = z
	.string()
	.trim()
	.min(1)
	.max(300)
	.regex(
		/^(?![-.])(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/-]+$/,
		"Not a resolvable Git ref",
	);

/** A clean repository-relative path; absolute, empty and `..` segments fail. */
export const WorkAttemptRepositoryPathSchema = z
	.string()
	.trim()
	.min(1)
	.max(4_096)
	.refine(
		(path) =>
			!path.startsWith("/") &&
			!path.includes("\0") &&
			!path.split("/").some((segment) => segment === "" || segment === ".."),
		{ message: "Path must be a clean repository-relative path" },
	);

/**
 * One immutable read against an Attempt's Artifacts repository. `ref` defaults
 * to the repository's default branch; pinned reviews pass an exact commit.
 */
export const WorkAttemptRepositoryReadRequestSchema = z.discriminatedUnion(
	"operation",
	[
		z
			.object({
				operation: z.literal("log"),
				ref: WorkAttemptRepositoryRefSchema.optional(),
				limit: z.number().int().min(1).max(100).default(20),
				offset: z.number().int().min(0).max(10_000).default(0),
			})
			.strict(),
		z
			.object({
				operation: z.literal("tree"),
				ref: WorkAttemptRepositoryRefSchema.optional(),
				path: WorkAttemptRepositoryPathSchema.optional().describe(
					"Directory path within the ref; omitted reads the root tree.",
				),
			})
			.strict(),
		z
			.object({
				operation: z.literal("file"),
				ref: WorkAttemptRepositoryRefSchema.optional(),
				path: WorkAttemptRepositoryPathSchema,
			})
			.strict(),
	],
);
export type WorkAttemptRepositoryReadRequest = z.infer<
	typeof WorkAttemptRepositoryReadRequestSchema
>;

export const WorkAttemptRepositoryCommitSchema = z
	.object({
		hash: GitRevisionSchema,
		treeHash: GitRevisionSchema,
		message: z.string().max(16_384),
		author: z
			.object({
				name: z.string().max(500),
				email: z.string().max(500),
			})
			.strict(),
		parents: z.array(GitRevisionSchema).max(64),
		committedAt: z.iso.datetime(),
	})
	.strict();

export const WorkAttemptRepositoryTreeEntrySchema = z
	.object({
		name: z.string().min(1).max(4_096),
		path: z.string().min(1).max(4_096),
		mode: z.string().min(1).max(16),
		hash: GitRevisionSchema,
		type: z.enum(["tree", "blob", "symlink", "gitlink", "exec"]),
	})
	.strict();

const repositoryReadBase = {
	repository: WorkAttemptRepositorySchema.describe(
		"The persisted secret-free provenance this read resolved against.",
	),
	resolvedRevision: GitRevisionSchema.nullable().describe(
		"The exact commit the request's ref resolved to; null when it did not resolve.",
	),
};

/** Typed immutable repository read result, matched on `operation`. */
export const WorkAttemptRepositoryReadResultSchema = z.discriminatedUnion(
	"operation",
	[
		z
			.object({
				...repositoryReadBase,
				operation: z.literal("log"),
				commits: z
					.array(WorkAttemptRepositoryCommitSchema)
					.max(100)
					.describe("First-parent history, newest first."),
			})
			.strict(),
		z
			.object({
				...repositoryReadBase,
				operation: z.literal("tree"),
				path: z
					.string()
					.max(4_096)
					.describe("Normalized directory path; empty at the root."),
				exists: z
					.boolean()
					.describe(
						"False when the ref or directory path did not resolve to a tree.",
					),
				entries: z.array(WorkAttemptRepositoryTreeEntrySchema).max(500),
				truncated: z.boolean(),
			})
			.strict(),
		z
			.object({
				...repositoryReadBase,
				operation: z.literal("file"),
				path: z.string().min(1).max(4_096),
				exists: z
					.boolean()
					.describe("False when the ref or file path did not resolve."),
				size: z
					.number()
					.int()
					.nonnegative()
					.nullable()
					.describe("Full blob size in bytes; null when absent."),
				mediaType: z.string().max(300).nullable(),
				binary: z.boolean(),
				dataBase64: z
					.string()
					.max(750_000)
					.nullable()
					.describe("Leading bytes of the blob; null when absent."),
				truncated: z
					.boolean()
					.describe("True when the blob exceeds the returned byte cap."),
			})
			.strict(),
	],
);
export type WorkAttemptRepositoryReadResult = z.infer<
	typeof WorkAttemptRepositoryReadResultSchema
>;

export const WorkExecutorReferenceSchema = z
	.object({
		type: z.enum(["human", "tedi", "external_agent", "team", "organization"]),
		id: z.string().trim().min(1).max(300),
	})
	.strict();
export type WorkExecutorReference = z.infer<typeof WorkExecutorReferenceSchema>;

export const WorkAttemptSchema = z.object({
	id: z.uuid(),
	orgId: z.uuid(),
	workItemId: z.uuid(),
	executorType: WorkExecutorReferenceSchema.shape.type,
	executorId: z.string().min(1).max(300),
	executorSessionId: z.string().max(300).nullable(),
	externalSessionKey: z
		.string()
		.max(300)
		.nullable()
		.describe(
			"Server-stamped harness session key; tedi attempts do not have one.",
		),
	runtimeState: WorkAttemptStatusSchema,
	outcome: WorkAttemptOutcomeSchema.nullable(),
	runId: z.string().max(2_000).nullable(),
	admissionId: z
		.uuid()
		.nullable()
		.describe(
			"Nullable only for historical attempts created before admission receipts were mandatory.",
		),
	attemptNumber: z.number().int().positive(),
	startedAt: z.iso.datetime(),
	heartbeatAt: z.iso.datetime(),
	expiresAt: z.iso.datetime().nullable(),
	finishedAt: z.iso.datetime().nullable(),
	summary: z.string().max(10_000).nullable(),
	metadata: JsonRecordSchema,
});

export const WorkAttemptSummarySchema = z.object({
	attemptId: z.uuid(),
	runtimeState: WorkAttemptStatusSchema,
	outcome: WorkAttemptOutcomeSchema.nullable(),
	finishedAt: z.iso.datetime().nullable(),
	workItemVersion: z.number().int().nullable(),
	commitProof: z
		.object({
			shas: SettlementCommitsSchema,
			repository: z
				.string()
				.regex(/^[\w.-]+\/[\w.-]+$/)
				.nullable(),
		})
		.optional(),
	delivery: z
		.object({
			landedAt: z.iso.datetime().nullable(),
			verifiedAt: z.iso.datetime().nullable(),
			remaining: z.string().nullable(),
		})
		.optional(),
});

/** Why and when an Attempt was paused, and the Work version it may resume on. */
export const WorkAttemptPauseSchema = z.object({
	pausedAt: z.iso.datetime(),
	reason: z.string().max(2_000),
	workItemVersion: z.number().int().positive(),
	pausedBy: z.object({
		type: z.string().max(40),
		id: z.string().max(300),
		sessionId: z.string().max(300).nullable(),
	}),
	resumedAt: z.iso.datetime().optional(),
});

export const PauseWorkAttemptInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z
		.uuid()
		.optional()
		.describe("The running Attempt to pause; omitted pauses the current one."),
	reason: z.string().trim().min(1).max(2_000),
	expectedWorkItemVersion: z
		.number()
		.int()
		.positive()
		.optional()
		.describe("Refuse the pause unless the Work is at this version."),
	holdMinutes: z
		.number()
		.int()
		.min(1)
		.max(10_080)
		.optional()
		.describe(
			"How long the Attempt may stay paused before its lease expires; default 1440 (one day).",
		),
});

export const ResumeWorkAttemptInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z
		.uuid()
		.optional()
		.describe("The paused Attempt to resume; omitted resumes the current one."),
});

export const WorkAttemptPauseResultSchema = z.object({
	attempt: WorkAttemptSchema,
	pause: WorkAttemptPauseSchema,
});
export type WorkAttemptPauseResult = z.infer<
	typeof WorkAttemptPauseResultSchema
>;

export const ReadAttemptRepositoryInputSchema =
	WorkAttemptRepositoryReadRequestSchema.and(
		z.object({ id: z.uuid(), attemptId: z.uuid() }),
	);
