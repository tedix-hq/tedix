import * as z from "zod";
import { type JsonValue, JsonValueSchema } from "./common";

export const ToolInvocationStatusSchema = z.object({
	invoking: z.string().max(64).optional(),
	invoked: z.string().max(64).optional(),
});
export type ToolInvocationStatus = z.infer<typeof ToolInvocationStatusSchema>;

export const ToolAnnotationsSchema = z.object({
	title: z.string().optional(),
	readOnlyHint: z.boolean().optional(),
	destructiveHint: z.boolean().optional(),
	idempotentHint: z.boolean().optional(),
	openWorldHint: z.boolean().optional(),
	untrustedContentHint: z.boolean().optional(),
});
export type ToolAnnotations = z.infer<typeof ToolAnnotationsSchema>;

/**
 * DECLARED write capability of a tool — the classification that decides whether
 * a call must be gated behind approval.
 *
 * Persisted on `app_tools.write_capability`, where the column is deliberately
 * NULLABLE and the three states are:
 *
 *   "read"        — DECLARED read-only. Safe to leave ungated.
 *   "write"       — DECLARED mutating, non-destructive.
 *   "destructive" — DECLARED mutating and irreversible.
 *   NULL          — UNDECLARED. NOT the same as "read": nobody has stated what
 *                   this tool does, so it must be treated as write-capable
 *                   (gated) and listed in the unclassified report.
 *
 * Conflating UNDECLARED with "read" is the exact defect this vocabulary exists
 * to prevent — never write a `?? "read"` or `?? false` against these values.
 */
export const TOOL_WRITE_CAPABILITY_VALUES = [
	"read",
	"write",
	"destructive",
] as const;
export type ToolWriteCapability = (typeof TOOL_WRITE_CAPABILITY_VALUES)[number];
export const ToolWriteCapabilitySchema = z.enum(TOOL_WRITE_CAPABILITY_VALUES);

/**
 * DECLARED action type on `app_tools.action_type`: what one call of the tool
 * does, in the words an admin opts into, e.g. `comment_on_issue`. Data, not a
 * fixed vocabulary — each organization's tool rows declare their own.
 *
 * NULL is UNDECLARED and the call keeps its normal approval. An organization
 * admin may let one declared type run without asking; a platform-critical
 * type (`isPlatformCriticalActionType`) can never be opted in.
 */
export const ToolActionTypeSchema = z
	.string()
	.regex(
		/^[a-z][a-z0-9_]{1,62}$/,
		"Use lowercase snake_case, for example comment_on_issue",
	);
export type ToolActionType = z.infer<typeof ToolActionTypeSchema>;

/**
 * Operator-intent kind for first-party platform tools. Mirrors the in-memory
 * `kind` field on `PLATFORM_OPERATOR_TOOL_DEFINITIONS` and is the canonical
 * source for derived MCP `annotations` on those rows.
 *
 * Same vocabulary as {@link ToolWriteCapability} by construction — the operator
 * `kind` IS a declaration of write capability, so the persisted column and the
 * in-memory kind must never drift into two parallel spellings.
 */
export type OperatorToolKind = ToolWriteCapability;

/**
 * Derive the declared write capability from MCP annotations, preserving the
 * absent/false distinction.
 *
 * Returns `null` when the annotations do not state the answer — an annotation
 * object carrying only `idempotentHint`/`openWorldHint` classifies NOTHING and
 * must stay UNDECLARED rather than defaulting to read.
 *
 * `destructiveHint` wins over a contradictory `readOnlyHint:true` (fail closed).
 * Per the MCP spec `destructiveHint` is only meaningful when the tool is not
 * read-only, so an explicit `destructiveHint:false` on its own still declares a
 * write.
 */
export function deriveToolWriteCapability(
	annotations: ToolAnnotations | null | undefined,
): ToolWriteCapability | null {
	if (!annotations) return null;
	if (annotations.destructiveHint === true) return "destructive";
	if (annotations.readOnlyHint === true) return "read";
	if (
		annotations.readOnlyHint === false ||
		annotations.destructiveHint === false
	)
		return "write";
	return null;
}

/** The MCP hints a declared capability implies. Inverse of {@link deriveToolWriteCapability}. */
export function writeCapabilityToAnnotations(
	capability: ToolWriteCapability,
): Required<Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint">> {
	return {
		readOnlyHint: capability === "read",
		destructiveHint: capability === "destructive",
	};
}

/**
 * Effective wire annotations for a stored tool row.
 *
 * `app_tools.write_capability` is a D1 column; every consumer that classifies a
 * tool (the Kernel write planner, the apps/mcp destructive gate, Code Mode)
 * reads MCP `annotations` off the wire instead. This projects the declaration
 * onto that wire shape so a manually declared tool — the ~52 third-party rows
 * whose upstream server simply never sends annotations — reaches those gates.
 *
 * Stored hints win where present (they are the provider's own statement); the
 * declared column only FILLS IN hints that are absent. A row with neither stays
 * `undefined`, which is what keeps UNDECLARED distinguishable downstream.
 */
export function resolveToolAnnotations(tool: {
	annotations?: ToolAnnotations | null;
	writeCapability?: ToolWriteCapability | null;
	meta?: Record<string, unknown> | null;
}): ToolAnnotations | undefined {
	const stored = tool.annotations ?? undefined;
	const policy = parseToolPolicyMetadata(tool.meta);
	if (policy?.riskTier) {
		return {
			...stored,
			readOnlyHint: policy.riskTier === "read",
			destructiveHint:
				stored?.destructiveHint === true ||
				policy.riskTier === "high_impact_write" ||
				policy.riskTier === "external_side_effect",
			...(policy.riskTier === "external_side_effect"
				? { openWorldHint: true }
				: {}),
		};
	}
	if (!tool.writeCapability) return stored;
	const declared = writeCapabilityToAnnotations(tool.writeCapability);
	return {
		...stored,
		...(stored?.readOnlyHint === undefined
			? { readOnlyHint: declared.readOnlyHint }
			: {}),
		...(stored?.destructiveHint === undefined
			? { destructiveHint: declared.destructiveHint }
			: {}),
	};
}

/**
 * Derive MCP tool annotations from a platform-operator `kind`.
 *
 * The destructive gate in `apps/mcp/src/mcp/destructive-approval.ts` keys off
 * `annotations.destructiveHint`. Without this mapping, the `kind` field on
 * `PLATFORM_OPERATOR_TOOL_DEFINITIONS` is in-memory only and the gate never
 * fires for first-party operator tools (e.g. `delete_app`, `delete_tedi`).
 *
 * Mapping:
 *   read        → { readOnlyHint: true,  destructiveHint: false, idempotentHint: true,  openWorldHint: false }
 *   write       → { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
 *   destructive → { readOnlyHint: false, destructiveHint: true,  idempotentHint: false, openWorldHint: false }
 */
export function operatorKindToAnnotations(
	kind: OperatorToolKind,
): Required<
	Pick<
		ToolAnnotations,
		"readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint"
	>
> {
	return {
		readOnlyHint: kind === "read",
		destructiveHint: kind === "destructive",
		idempotentHint: kind === "read",
		openWorldHint: false,
	};
}

export const TOOL_POLICY_RISK_VALUES = [
	"low",
	"medium",
	"high",
	"critical",
] as const;
export type ToolPolicyRisk = (typeof TOOL_POLICY_RISK_VALUES)[number];

export const TOOL_OPERATIONAL_RISK_TIER_VALUES = [
	"read",
	"bounded_write",
	"high_impact_write",
	"external_side_effect",
] as const;
export type ToolOperationalRiskTier =
	(typeof TOOL_OPERATIONAL_RISK_TIER_VALUES)[number];

export const TOOL_BLAST_RADIUS_VALUES = [
	"none",
	"single_resource",
	"tenant",
	"multi_tenant",
	"external_system",
] as const;
export type ToolBlastRadius = (typeof TOOL_BLAST_RADIUS_VALUES)[number];

export const TOOL_POLICY_SENSITIVITY_VALUES = [
	"public",
	"internal",
	"confidential",
	"restricted",
] as const;
export type ToolPolicySensitivity =
	(typeof TOOL_POLICY_SENSITIVITY_VALUES)[number];

const Sha256DigestSchema = z
	.string()
	.regex(/^sha256:[a-f0-9]{64}$/, "Expected sha256:<64 lowercase hex chars>");

/**
 * Tedix governance metadata carried in app_tools.meta["com.tedix/policy"].
 * This intentionally lives inside existing MCP _meta storage so generated tools
 * can become policy-checkable without a D1 migration.
 */
export const ToolPolicyMetadataSchema = z
	.object({
		owner: z.string().min(1).max(160).optional(),
		argumentPolicy: z.string().min(1).max(160).optional(),
		requiredRole: z.enum(["owner", "admin_or_owner"]).optional(),
		risk: z.enum(TOOL_POLICY_RISK_VALUES).optional(),
		riskTier: z
			.enum(TOOL_OPERATIONAL_RISK_TIER_VALUES)
			.optional()
			.describe(
				"Operational enforcement tier. Optional only for pre-rollout or genuinely unclassified rows; absence is reported as unclassified and never treated as read.",
			),
		blastRadius: z
			.enum(TOOL_BLAST_RADIUS_VALUES)
			.optional()
			.describe(
				"Maximum side-effect boundary. Optional only while riskTier is also absent; a declared tier requires a compatible blast radius.",
			),
		declared: z
			.literal(true)
			.optional()
			.describe(
				"Set only when an owner or reviewed code stated this tool's write class and risk tier. A value derived from an HTTP method, upstream hints or the tool name never sets it. Approval eligibility trusts a declared class over the tool name.",
			),
		writeCapability: z
			.enum(TOOL_WRITE_CAPABILITY_VALUES)
			.optional()
			.describe(
				"Wire-only copy of app_tools.write_capability, sent with `declared`. Stored rows use the column; this key is removed from stored and upstream metadata.",
			),
		skipAppliedChangeRecord: z
			.literal(true)
			.optional()
			.describe(
				"Liveness or status report: an allowed call that applied needs no gateway change record. Honoured only for bounded_write; refused and failed calls are always recorded.",
			),
		sensitivity: z.enum(TOOL_POLICY_SENSITIVITY_VALUES).optional(),
		evidenceHash: Sha256DigestSchema.optional(),
		attestationHash: Sha256DigestSchema.optional(),
		policyChecks: z.array(z.string().min(1).max(160)).max(100).optional(),
		approvalEditableFields: z
			.array(z.string().min(1).max(100))
			.max(8)
			.optional()
			.describe(
				"Top-level inputs an approver may change before approving. Absent: unpinned scalar content inputs, excluding destinations and identifiers; empty: none. Destination inputs require an explicit list.",
			),
	})
	.superRefine((policy, ctx) => {
		if (policy.declared && policy.riskTier === undefined)
			ctx.addIssue({
				code: "custom",
				path: ["riskTier"],
				message: "riskTier is required when the class is declared",
			});
		if (policy.riskTier === undefined && policy.blastRadius === undefined)
			return;
		if (policy.riskTier === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["riskTier"],
				message: "riskTier is required when blastRadius is declared",
			});
			return;
		}
		if (policy.blastRadius === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["blastRadius"],
				message: "blastRadius is required when riskTier is declared",
			});
			return;
		}
		const allowed: Record<ToolOperationalRiskTier, ToolBlastRadius[]> = {
			read: ["none"],
			bounded_write: ["single_resource", "tenant"],
			high_impact_write: ["tenant", "multi_tenant"],
			external_side_effect: ["external_system"],
		};
		if (!allowed[policy.riskTier].includes(policy.blastRadius)) {
			ctx.addIssue({
				code: "custom",
				path: ["blastRadius"],
				message: `${policy.blastRadius} is not valid for ${policy.riskTier}`,
			});
		}
	})
	.catchall(JsonValueSchema);
export type ToolPolicyMetadata = z.infer<typeof ToolPolicyMetadataSchema>;

export const TEDIX_TOOL_POLICY_META_KEY = "com.tedix/policy";

export function parseToolPolicyMetadata(
	meta: Record<string, unknown> | null | undefined,
): ToolPolicyMetadata | null {
	const raw = meta?.[TEDIX_TOOL_POLICY_META_KEY];
	if (raw === undefined) return null;
	const parsed = ToolPolicyMetadataSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

/** Persist the conservative operational baseline for a newly written D1 row. */
export function withDerivedToolOperationalRiskPolicy(input: {
	meta?: Record<string, JsonValue> | null;
	config?: Record<string, JsonValue> | null;
	writeCapability?: ToolWriteCapability | null;
}): Record<string, JsonValue> | null | undefined {
	if (!input.writeCapability) return input.meta;
	const existing = parseToolPolicyMetadata(input.meta);
	if (existing?.riskTier && existing.blastRadius) return input.meta;

	const transport = input.config?.transport;
	const external =
		input.writeCapability !== "read" &&
		(transport === "external" || transport === "mcp");
	const riskTier: ToolOperationalRiskTier = external
		? "external_side_effect"
		: input.writeCapability === "destructive"
			? "high_impact_write"
			: input.writeCapability === "write"
				? "bounded_write"
				: "read";
	const blastRadius: ToolBlastRadius = external
		? "external_system"
		: input.writeCapability === "destructive"
			? "tenant"
			: input.writeCapability === "write"
				? "single_resource"
				: "none";
	// A derived tier is never a declaration, whatever the incoming metadata says.
	const {
		declared: _declared,
		writeCapability: _wireCapability,
		...policy
	} = policyRecord(input.meta);
	return {
		...input.meta,
		[TEDIX_TOOL_POLICY_META_KEY]: {
			...policy,
			riskTier,
			blastRadius,
		},
	};
}

function policyRecord(
	meta: Record<string, JsonValue> | null | undefined,
): Record<string, JsonValue> {
	const raw = meta?.[TEDIX_TOOL_POLICY_META_KEY];
	return typeof raw === "object" && raw !== null && !Array.isArray(raw)
		? raw
		: {};
}

/**
 * Remove the class declaration from metadata Tedix did not write, such as an
 * upstream server's `_meta`. Only an owner or reviewed code may declare.
 */
export function withoutToolClassDeclaration<
	T extends Record<string, JsonValue> | null | undefined,
>(meta: T): T {
	const policy = policyRecord(meta);
	if (!("declared" in policy) && !("writeCapability" in policy)) return meta;
	const {
		declared: _declared,
		writeCapability: _wireCapability,
		...rest
	} = policy;
	return { ...meta, [TEDIX_TOOL_POLICY_META_KEY]: rest } as T;
}

export const TOOL_SKILL_COVERAGE_STATUS_VALUES = [
	"required",
	"excluded",
] as const;
export type ToolSkillCoverageStatus =
	(typeof TOOL_SKILL_COVERAGE_STATUS_VALUES)[number];

/**
 * Tedix skill coverage metadata carried in
 * app_tools.meta["com.tedix/skillCoverage"].
 *
 * `excluded` means the tool remains callable through MCP, but is not a direct
 * skill-coverage obligation because it is internal plumbing or an implementation
 * helper behind a broader operator workflow.
 */
export const ToolSkillCoverageMetadataSchema = z
	.object({
		status: z.enum(TOOL_SKILL_COVERAGE_STATUS_VALUES),
		reason: z.string().min(1).max(240).optional(),
		category: z.string().min(1).max(120).optional(),
		source: z.string().min(1).max(120).optional(),
		updatedAt: z.string().min(1).max(80).optional(),
	})
	.catchall(JsonValueSchema);
export type ToolSkillCoverageMetadata = z.infer<
	typeof ToolSkillCoverageMetadataSchema
>;

export const TEDIX_TOOL_SKILL_COVERAGE_META_KEY = "com.tedix/skillCoverage";

export function parseToolSkillCoverageMetadata(
	meta: Record<string, unknown> | null | undefined,
): ToolSkillCoverageMetadata | null {
	const raw = meta?.[TEDIX_TOOL_SKILL_COVERAGE_META_KEY];
	if (raw === undefined) return null;
	const parsed = ToolSkillCoverageMetadataSchema.safeParse(raw);
	return parsed.success ? parsed.data : null;
}

export function isToolExcludedFromSkillCoverage(
	meta: Record<string, unknown> | null | undefined,
): boolean {
	return parseToolSkillCoverageMetadata(meta)?.status === "excluded";
}

export const ToolMetaSchema = z
	.record(z.string(), JsonValueSchema)
	.superRefine((meta, ctx) => {
		const policyMeta = meta[TEDIX_TOOL_POLICY_META_KEY];
		if (policyMeta !== undefined) {
			const parsed = ToolPolicyMetadataSchema.safeParse(policyMeta);
			if (!parsed.success) {
				for (const issue of parsed.error.issues) {
					ctx.addIssue({
						...issue,
						path: [TEDIX_TOOL_POLICY_META_KEY, ...issue.path],
					});
				}
			}
		}

		const skillCoverageMeta = meta[TEDIX_TOOL_SKILL_COVERAGE_META_KEY];
		if (skillCoverageMeta !== undefined) {
			const skillCoverageParsed =
				ToolSkillCoverageMetadataSchema.safeParse(skillCoverageMeta);
			if (!skillCoverageParsed.success) {
				for (const issue of skillCoverageParsed.error.issues) {
					ctx.addIssue({
						...issue,
						path: [TEDIX_TOOL_SKILL_COVERAGE_META_KEY, ...issue.path],
					});
				}
			}
		}
	});
export type ToolMeta = z.infer<typeof ToolMetaSchema>;
