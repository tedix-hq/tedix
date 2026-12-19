import * as z from "zod";
import { JsonValueSchema } from "./common";
import { HarnessPromotionStatusSchema } from "./harness-promotion";
import { HarnessSubjectKindSchema } from "./harness-subject";

/**
 * A versioned snapshot of a tedi's active harness config.
 *
 * `components` is a content-hash / version map (component-name → hash|version)
 * so the snapshot stays flexible and small — it points at component source
 * (Artifacts commit, policy-pack id, directive-set hash) rather than copying
 * config bodies into the ledger (the manifest references source commits and component hashes; it never
 * copies large source files into D1). Keys SHOULD be drawn from `HarnessComponentSchema`
 * but the record is intentionally open.
 */
export const HarnessVersionSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	/** Org scope — trace/version rows are tenant-isolated. */
	orgId: z.string(),
	/**
	 * Monotonic int (`"7"`) or semver (`"1.4.0"`) — kept as a string so callers
	 * may choose either scheme without a schema change. Ordering within a tedi
	 * is by `createdAt` + `parentVersionId` lineage, not by parsing this field.
	 */
	version: z.string(),
	/** Runtime body class this version targets, if pinned (agent/container). */
	runtimeKind: z.string().optional(),
	/**
	 * component-name → content-hash | version string. Flexible by design; well
	 * known keys are in `HarnessComponentSchema`.
	 */
	components: z.record(z.string(), z.string()),
	/** Previous version this was forked/bumped from — lineage for diff + rollback. */
	parentVersionId: z.string().nullable().optional(),
	/** Why the version was bumped: "directive promoted", "model swap", etc. */
	reason: z.string().nullable().optional(),
	/** Artifacts commit SHA for the replayable source tree. */
	artifactCommitSha: z.string().nullable().optional(),
	/** Trace-safety policy in force for trace writers under this version. */
	traceSafetyPolicyId: z.string().nullable().optional(),
	promotionStatus: HarnessPromotionStatusSchema.default("proposed"),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessVersion = z.infer<typeof HarnessVersionSchema>;

/**
 * Subject-keyed harness version for non-tedi actors such as the Home Kernel.
 * This is the forward schema for harness subjects that cannot, and must not,
 * fake a tedi identity. Existing tedi body rows continue to use
 * `HarnessVersion`; kernel rows use `subjectKind="kernel"` and an org-scoped
 * `subjectId` such as `kernel:{orgId}`.
 */
export const HarnessSubjectVersionSchema = z.object({
	id: z.string(),
	subjectKind: HarnessSubjectKindSchema,
	subjectId: z.string(),
	tediId: z.string().nullable().optional(),
	orgId: z.string().optional(),
	version: z.string(),
	runtimeKind: z.string().optional(),
	components: z.record(z.string(), z.string()),
	parentVersionId: z.string().nullable().optional(),
	reason: z.string().nullable().optional(),
	artifactCommitSha: z.string().nullable().optional(),
	traceSafetyPolicyId: z.string().nullable().optional(),
	promotionStatus: HarnessPromotionStatusSchema.default("proposed"),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessSubjectVersion = z.infer<typeof HarnessSubjectVersionSchema>;

/**
 * Representative objects that MUST parse — these double as documentation of the
 * minimal shape an emitter writes and as a module-load assertion (parse throws
 * on drift). Mirrors the `*.parse(...)` declared-manifest pattern in
 * `./body-certification.ts`.
 */
export const EXAMPLE_HARNESS_VERSION: HarnessVersion =
	HarnessVersionSchema.parse({
		id: "hv_01",
		tediId: "tedi_cto",
		orgId: "org_example",
		version: "1",
		runtimeKind: "agent",
		components: {
			model: "tedi-system1-v1",
			context_policy: "sha256:ctx-abc",
			retrieval_policy: "sha256:ret-def",
			skill_policy: "sha256:skl-ghi",
			mcp_routing: "sha256:mcp-jkl",
			directive_set: "sha256:dir-mno",
		},
		parentVersionId: null,
		reason: "initial baseline harness",
		promotionStatus: "active",
		createdAt: "2026-05-31T00:00:00.000Z",
	});
