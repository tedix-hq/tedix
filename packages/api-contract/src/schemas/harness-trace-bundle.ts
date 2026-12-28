import * as z from "zod";
import { JsonValueSchema } from "./common";
import { HarnessSubjectKindSchema } from "./harness-subject";
import { WorkstationProfileIdSchema } from "./workstation-profile";

/**
 * Outcome label for a completed work episode (drives trace-bundle review +
 * eval feedback). Mirrors the rationale outcome vocabulary loosely but is
 * episode-scoped, not decision-scoped.
 */
export const TraceBundleOutcomeSchema = z.enum([
	"success",
	"partial",
	"failure",
	"escalated",
	"aborted",
	"unknown",
]);
export type TraceBundleOutcome = z.infer<typeof TraceBundleOutcomeSchema>;

export const TraceBundleWorkstationSchema = z.object({
	profileId: WorkstationProfileIdSchema,
	workstationId: z.string(),
	leaseId: z.string().nullable().default(null),
	sessionIds: z.array(z.string()).default([]),
	participantIds: z.array(z.string()).default([]),
});
export type TraceBundleWorkstation = z.infer<
	typeof TraceBundleWorkstationSchema
>;

/**
 * The evidence bundle for ONE work episode — a curated projection over the
 * runtime event ledger + rationale records + artifacts for a single run.
 *
 * References everything by id (no duplication): `eventIds` point into
 * `tedi_runtime_events` (`TediRuntimeEvent`), `rationaleRecordIds` into the
 * rationale journal (`RationaleRecord`), `artifactIds` into `tedi_artifacts`
 * (`TediArtifact`). `harnessVersionId` stamps which harness produced the
 * episode so before/after comparison and component attribution are possible.
 * Raw payloads (prompt, tool payloads) live in Artifacts/R2 under
 * `harness/runs/<runId>/...` and are pointed
 * at by `bundleUri`, never inlined here.
 */
export const TraceBundleSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	orgId: z.string(),
	conversationId: z.string().optional(),
	runId: z.string(),
	/** Which harness produced this episode — the join key for eval/attribution. */
	harnessVersionId: z.string(),
	createdAt: z.string(),
	/** Refs into tedi_runtime_events (curated, ordered subset for this episode). */
	eventIds: z.array(z.string()).default([]),
	/** Refs into the rationale journal (decisions made during this episode). */
	rationaleRecordIds: z.array(z.string()).default([]),
	/** Refs into tedi_artifacts (files/widgets created during this episode). */
	artifactIds: z.array(z.string()).default([]),
	/** Workstation that supplied shared CodeMode/sandbox/browser capability for this episode. */
	workstation: TraceBundleWorkstationSchema.nullable().default(null),
	/** Optional link to the eval result scored against this bundle. */
	evalResultId: z.string().nullable().optional(),
	/** Artifacts/R2 URI for the replayable raw evidence folder (redacted). */
	bundleUri: z.string().nullable().optional(),
	/** Human/navigation summary — NOT a replacement for raw trace retention. */
	summary: z.string().nullable().optional(),
	outcome: TraceBundleOutcomeSchema.optional(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type TraceBundle = z.infer<typeof TraceBundleSchema>;

/**
 * Subject-keyed trace bundle for non-tedi harness actors such as the Home
 * Kernel. This mirrors `TraceBundle` without forcing an identity-less actor to
 * fabricate a tedi id. Event ids may point at actor-specific ledgers such as
 * `kernel_runtime_events`.
 */
export const HarnessSubjectTraceBundleSchema = z.object({
	id: z.string(),
	subjectKind: HarnessSubjectKindSchema,
	subjectId: z.string(),
	tediId: z.string().nullable().optional(),
	orgId: z.string().optional(),
	conversationId: z.string().optional(),
	runId: z.string(),
	harnessVersionId: z.string(),
	createdAt: z.string(),
	eventIds: z.array(z.string()).default([]),
	rationaleRecordIds: z.array(z.string()).default([]),
	artifactIds: z.array(z.string()).default([]),
	workstation: TraceBundleWorkstationSchema.nullable().default(null),
	evalResultId: z.string().nullable().optional(),
	bundleUri: z.string().nullable().optional(),
	summary: z.string().nullable().optional(),
	outcome: TraceBundleOutcomeSchema.optional(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessSubjectTraceBundle = z.infer<
	typeof HarnessSubjectTraceBundleSchema
>;

const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * One page of an operator's staged move of one organization's large bodies in
 * one core table to R2. `archive` copies bodies to R2 (pilot organization
 * only); `parity` compares every core body with its R2 copy; `restore` drops
 * the R2 index so reads use the core columns again. Code blobs are
 * content-addressed and have no index: their reads leave R2 when the pilot
 * switch is removed. Pass the previous page's `nextAfterId` (a code blob's
 * sha256) and digests to continue.
 */
export const MoveTraceBundleBodiesInputSchema = z.object({
	organizationId: z.string().min(1),
	table: z
		.enum([
			"trace_bundles",
			"harness_subject_trace_bundles",
			"os_gadget_code_blobs",
		])
		.default("trace_bundles"),
	action: z.enum(["archive", "parity", "restore"]),
	afterId: z.string().min(1).optional(),
	limit: z.number().int().min(1).max(100).optional(),
	sharedDigest: Sha256HexSchema.optional(),
	r2Digest: Sha256HexSchema.optional(),
});
export type MoveTraceBundleBodiesInput = z.infer<
	typeof MoveTraceBundleBodiesInputSchema
>;

export const MoveTraceBundleBodiesOutputSchema = z.object({
	organizationId: z.string(),
	table: MoveTraceBundleBodiesInputSchema.shape.table.unwrap(),
	action: MoveTraceBundleBodiesInputSchema.shape.action,
	/** Where this organization's reads are served from now. */
	plane: z.enum(["shared", "r2"]),
	rows: z.number().int().nonnegative(),
	/** Bodies archived or indexes dropped by this page. */
	changed: z.number().int().nonnegative(),
	/** Parity: rows whose R2 copy matches the core body. */
	matched: z.number().int().nonnegative(),
	/** Parity: rows with no R2 index. */
	unindexed: z.number().int().nonnegative(),
	/** Row ids, at most one page each. */
	mismatched: z.array(z.string()),
	missing: z.array(z.string()),
	conflicts: z.array(z.string()),
	/** Parity: running digests over (id, body sha256) of core bodies and verified R2 copies. */
	sharedDigest: Sha256HexSchema.optional(),
	r2Digest: Sha256HexSchema.optional(),
	nextAfterId: z.string().nullable(),
});
export type MoveTraceBundleBodiesOutput = z.infer<
	typeof MoveTraceBundleBodiesOutputSchema
>;
