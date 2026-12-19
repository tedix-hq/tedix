/**
 * Body Certification Manifest Schemas
 *
 * A runtime body declares this manifest; certification asserts the
 * load-bearing gates (session.*, events.*, isolation.*,
 * lifecycle.runtimeStateLossTolerant) are proven before a body may be promoted
 * to `certified` / production routing.
 */

import * as z from "zod";
import { TelemetryBillingTypeSchema } from "./cost-provenance";
import {
	BodyCertificationStatusSchema,
	EmbodimentClassSchema,
} from "./embodiment";

/** MUST be tedix-ledger to certify. */
export const SessionCanonicalStoreSchema = z.enum([
	"tedix-ledger",
	"body-local",
]);
export type SessionCanonicalStore = z.infer<typeof SessionCanonicalStoreSchema>;

export const SessionCompactionSchema = z.enum([
	"tedix-repo",
	"sdk-overlay",
	"none",
]);
export type SessionCompaction = z.infer<typeof SessionCompactionSchema>;

export const ApprovalsModelSchema = z.enum(["first-class", "none"]);
export type ApprovalsModel = z.infer<typeof ApprovalsModelSchema>;

export const ApprovalsTimeoutBehaviorSchema = z.enum(["deny", "allow", "n/a"]);
export type ApprovalsTimeoutBehavior = z.infer<
	typeof ApprovalsTimeoutBehaviorSchema
>;

export const CertificationProofKindSchema = z.enum([
	"source",
	"test",
	"smoke",
	"eval_run",
	"trace_bundle",
	"mcp_validation",
	"deployment",
]);
export type CertificationProofKind = z.infer<
	typeof CertificationProofKindSchema
>;

export const CertificationProofStatusSchema = z.enum([
	"passed",
	"failed",
	"blocked",
	"unknown",
]);
export type CertificationProofStatus = z.infer<
	typeof CertificationProofStatusSchema
>;

/** Session harness (load-bearing). */
export const BodySessionSchema = z.object({
	/** builds prompt context via TediSessionHarness.buildContext */
	harnessRead: z.boolean(),
	/** appends turns via TediSessionHarness.appendTurn */
	harnessWrite: z.boolean(),
	canonicalStore: SessionCanonicalStoreSchema,
	/** reconstructs prompt context from D1 after cold start / body swap */
	cacheLossRecovery: z.boolean(),
	compaction: SessionCompactionSchema,
});
export type BodySession = z.infer<typeof BodySessionSchema>;

/**
 * Voice surface (structured; advisory — NOT a load-bearing cert gate).
 * The realtime layer is a front-end that consults the canonical tedi loop;
 * durable transcript/recap writes route through the session harness/ledger,
 * not the voice body's ephemeral store. See docs/engineering/cognition/runtime.md.
 */
export const BodyVoiceSchema = z.object({
	/** async voice-note STT folded into a normal chat turn */
	messages: z.boolean(),
	/** in-browser live call: "full" certified, "experimental" shipping, or false */
	browserCall: z.union([z.enum(["full", "experimental"]), z.literal(false)]),
	/** Twilio/PSTN telephony */
	telephony: z.boolean(),
});
export type BodyVoice = z.infer<typeof BodyVoiceSchema>;

/** Capabilities (declared; gate: PRIMITIVE-COVERAGE capability manifest). */
export const BodyCapabilitiesSchema = z.object({
	mcpClient: z.boolean(),
	mcpServer: z.boolean(),
	shell: z.boolean(),
	filesystem: z.boolean(),
	browser: z.boolean(),
	voice: BodyVoiceSchema,
	channels: z.array(z.string()),
	approvals: z.boolean(),
	stopCancel: z.boolean(),
	schedules: z.boolean(),
	durableWork: z.boolean(),
	subagents: z.boolean(),
});
export type BodyCapabilities = z.infer<typeof BodyCapabilitiesSchema>;

/** Cognitive-runtime event coverage (the canonical ledger). */
export const BodyEventsSchema = z.object({
	messages: z.boolean(),
	runs: z.boolean(),
	tools: z.boolean(),
	approvals: z.boolean(),
	artifacts: z.boolean(),
	contextInjection: z.boolean(),
	compaction: z.boolean(),
	/** completed / error / aborted */
	terminalStates: z.boolean(),
});
export type BodyEvents = z.infer<typeof BodyEventsSchema>;

/** Telemetry / result envelope (modeled on a comparable AdapterExecutionResult pattern). */
export const BodyTelemetrySchema = z.object({
	model: z.boolean(),
	provider: z.boolean(),
	tokens: z.boolean(),
	cacheUsage: z.boolean(),
	toolCost: z.boolean(),
	latency: z.boolean(),
	costUsd: z.boolean(),
	billingType: TelemetryBillingTypeSchema,
	failures: z.boolean(),
	artifacts: z.boolean(),
});
export type BodyTelemetry = z.infer<typeof BodyTelemetrySchema>;

/** Lifecycle / operability. */
export const BodyLifecycleSchema = z.object({
	wake: z.boolean(),
	stop: z.boolean(),
	reconnect: z.boolean(),
	replay: z.boolean(),
	diagnose: z.boolean(),
	repair: z.boolean(),
	/** can lose runtime-local state without losing cognitive state */
	runtimeStateLossTolerant: z.boolean(),
});
export type BodyLifecycle = z.infer<typeof BodyLifecycleSchema>;

/** Policy / isolation. */
export const BodyIsolationSchema = z.object({
	tenantIdentity: z.boolean(),
	authScopes: z.boolean(),
	secretBoundary: z.boolean(),
	traceSafety: z.boolean(),
});
export type BodyIsolation = z.infer<typeof BodyIsolationSchema>;

/** Approval semantics. */
export const BodyApprovalsSchema = z.object({
	model: ApprovalsModelSchema,
	/** certified bodies that support approvals MUST default-deny */
	timeoutBehavior: ApprovalsTimeoutBehaviorSchema,
});
export type BodyApprovals = z.infer<typeof BodyApprovalsSchema>;

/** Cost envelope. */
export const BodyCostEnvelopeSchema = z.object({
	perTurnUsdCeiling: z.number().nullable(),
	biller: z.string().nullable(),
});
export type BodyCostEnvelope = z.infer<typeof BodyCostEnvelopeSchema>;

/** Concrete evidence reference used to prove manifest claims. */
export const CertificationProofReferenceSchema = z.object({
	kind: CertificationProofKindSchema,
	id: z.string(),
	description: z.string(),
	status: CertificationProofStatusSchema,
	/** Command, file path, trace id, MCP surface, deploy run, or source pointer. */
	surface: z.string(),
	observedAt: z.string().nullable(),
});
export type CertificationProofReference = z.infer<
	typeof CertificationProofReferenceSchema
>;

/**
 * Certification evidence index. Candidate bodies may carry partial/unknown refs;
 * certified bodies must carry recent proof for the load-bearing gates.
 */
export const BodyCertificationEvidenceSchema = z.object({
	lastCertifiedAt: z.string().nullable(),
	lastLiveMcpValidationAt: z.string().nullable(),
	lastLiveMcpValidationSurface: z.string().nullable(),
	smokeName: z.string().nullable(),
	evalRunId: z.string().nullable(),
	traceBundleId: z.string().nullable(),
	proofRefs: z.array(CertificationProofReferenceSchema),
});
export type BodyCertificationEvidence = z.infer<
	typeof BodyCertificationEvidenceSchema
>;

export const BodyCertificationManifestSchema = z.object({
	// ── Identity ──────────────────────────────────────────────────────────────
	/** Adapter id — runtime metadata, NOT a canonical product id. */
	bodyKind: z.string(),
	embodimentClass: EmbodimentClassSchema,
	status: BodyCertificationStatusSchema,

	// ── Sections ────────────────────────────────────────────────────────────
	session: BodySessionSchema,
	capabilities: BodyCapabilitiesSchema,
	events: BodyEventsSchema,
	telemetry: BodyTelemetrySchema,
	lifecycle: BodyLifecycleSchema,
	isolation: BodyIsolationSchema,
	approvals: BodyApprovalsSchema,
	costEnvelope: BodyCostEnvelopeSchema,
	evidence: BodyCertificationEvidenceSchema,
});
export type BodyCertificationManifest = z.infer<
	typeof BodyCertificationManifestSchema
>;

// =============================================================================
// CERTIFICATION GATE
// =============================================================================

function hasPassedProofRef(
	evidence: BodyCertificationEvidence,
	kind: CertificationProofKind,
	id?: string | null,
): boolean {
	return evidence.proofRefs.some(
		(proof) =>
			proof.kind === kind &&
			proof.status === "passed" &&
			(typeof id !== "string" || proof.id === id),
	);
}

/**
 * Load-bearing gates a body MUST prove before it may be promoted to
 * `certified`. `candidate` / `experimental` bodies are
 * exempt — declaration without proof is `candidate`, never `certified`.
 *
 * Intended to be invoked by CI/smoke: iterate declared manifests and call
 * `assertCertifiable(manifest)` so a body tagged `certified` without the gates
 * fails the build.
 */
export function assertCertifiable(manifest: BodyCertificationManifest): void {
	if (manifest.status !== "certified") return;

	const gates: Array<[string, boolean]> = [
		["session.harnessRead", manifest.session.harnessRead],
		["session.harnessWrite", manifest.session.harnessWrite],
		[
			'session.canonicalStore === "tedix-ledger"',
			manifest.session.canonicalStore === "tedix-ledger",
		],
		["session.cacheLossRecovery", manifest.session.cacheLossRecovery],
		[
			"lifecycle.runtimeStateLossTolerant",
			manifest.lifecycle.runtimeStateLossTolerant,
		],
		["isolation.tenantIdentity", manifest.isolation.tenantIdentity],
		["isolation.authScopes", manifest.isolation.authScopes],
		["isolation.secretBoundary", manifest.isolation.secretBoundary],
		["isolation.traceSafety", manifest.isolation.traceSafety],
		["events.messages", manifest.events.messages],
		["events.runs", manifest.events.runs],
		["events.tools", manifest.events.tools],
		["events.approvals", manifest.events.approvals],
		["events.artifacts", manifest.events.artifacts],
		["events.contextInjection", manifest.events.contextInjection],
		["events.terminalStates", manifest.events.terminalStates],
		[
			'approvals.timeoutBehavior === "deny"',
			manifest.approvals.model === "none" ||
				manifest.approvals.timeoutBehavior === "deny",
		],
		[
			"evidence.lastCertifiedAt",
			typeof manifest.evidence.lastCertifiedAt === "string" &&
				manifest.evidence.lastCertifiedAt.length > 0,
		],
		[
			"evidence.lastLiveMcpValidationAt",
			typeof manifest.evidence.lastLiveMcpValidationAt === "string" &&
				manifest.evidence.lastLiveMcpValidationAt.length > 0,
		],
		[
			"evidence.evalRunId",
			typeof manifest.evidence.evalRunId === "string" &&
				manifest.evidence.evalRunId.length > 0,
		],
		[
			"evidence.traceBundleId",
			typeof manifest.evidence.traceBundleId === "string" &&
				manifest.evidence.traceBundleId.length > 0,
		],
		[
			"evidence.smokeName",
			typeof manifest.evidence.smokeName === "string" &&
				manifest.evidence.smokeName.length > 0,
		],
		[
			"evidence.proofRefs.smoke.passed",
			hasPassedProofRef(
				manifest.evidence,
				"smoke",
				manifest.evidence.smokeName,
			),
		],
		[
			"evidence.proofRefs.mcp_validation.passed",
			hasPassedProofRef(manifest.evidence, "mcp_validation"),
		],
		[
			"evidence.proofRefs.eval_run.passed",
			hasPassedProofRef(
				manifest.evidence,
				"eval_run",
				manifest.evidence.evalRunId,
			),
		],
		[
			"evidence.proofRefs.trace_bundle.passed",
			hasPassedProofRef(
				manifest.evidence,
				"trace_bundle",
				manifest.evidence.traceBundleId,
			),
		],
	];

	const unmet = gates.filter(([, ok]) => !ok).map(([name]) => name);
	if (unmet.length > 0) {
		throw new Error(
			`Body "${manifest.bodyKind}" declares status "certified" but fails load-bearing gates: ${unmet.join(", ")}`,
		);
	}
}
