import * as z from "zod";
import {
	ExecutionCapabilitySchema,
	ExecutionRequirementSchema,
	ExecutionSurfaceSchema,
} from "./execution-requirement";
import {
	BuiltInLocalExecutorSchema,
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema,
} from "./local-executor";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";

export const WorkItemCapabilityToolRefSchema = z
	.object({
		appSlug: z.string().trim().min(1).max(160),
		toolId: z.string().trim().min(1).max(200),
	})
	.strict();

export const WorkItemCapabilityConnectionRefSchema = z
	.object({
		providerId: z.string().trim().min(1).max(160),
		tokenScope: z.enum(["tenant", "user", "either"]).default("either"),
		scopes: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
	})
	.strict();

/**
 * Versioned, config-driven execution request stored canonically at
 * `work_items.metadata.capabilityBundle`. It names requirements only; the
 * preflight resolver remains the authority for whether the selected tedi can
 * satisfy them under its current runtime, assignments, connections, and policy.
 */
export const WorkItemCapabilityBundleSchema = z
	.object({
		version: z.literal(1),
		targetTediId: z.uuid().optional(),
		requiredCapabilities: z
			.array(ExecutionCapabilitySchema)
			.max(ExecutionCapabilitySchema.options.length)
			.default([]),
		preferredSurface: ExecutionSurfaceSchema.optional(),
		prohibitedSurfaces: z.array(ExecutionSurfaceSchema).max(3).default([]),
		tools: z.array(WorkItemCapabilityToolRefSchema).max(50).default([]),
		connections: z
			.array(WorkItemCapabilityConnectionRefSchema)
			.max(25)
			.default([]),
	})
	.strict()
	.superRefine((value, ctx) => {
		const duplicate = (values: string[]) =>
			values.find((entry, index) => values.indexOf(entry) !== index);
		const duplicateCapability = duplicate(value.requiredCapabilities);
		if (duplicateCapability) {
			ctx.addIssue({
				code: "custom",
				path: ["requiredCapabilities"],
				message: `Duplicate capability: ${duplicateCapability}`,
			});
		}
		const duplicateSurface = duplicate(value.prohibitedSurfaces);
		if (duplicateSurface) {
			ctx.addIssue({
				code: "custom",
				path: ["prohibitedSurfaces"],
				message: `Duplicate prohibited surface: ${duplicateSurface}`,
			});
		}
		const duplicateTool = duplicate(
			value.tools.map((tool) => `${tool.appSlug}:${tool.toolId}`),
		);
		if (duplicateTool) {
			ctx.addIssue({
				code: "custom",
				path: ["tools"],
				message: `Duplicate tool requirement: ${duplicateTool}`,
			});
		}
		const duplicateConnection = duplicate(
			value.connections.map(
				(connection) =>
					`${connection.providerId}:${connection.tokenScope}:${connection.scopes.join(",")}`,
			),
		);
		if (duplicateConnection) {
			ctx.addIssue({
				code: "custom",
				path: ["connections"],
				message: `Duplicate connection requirement: ${duplicateConnection}`,
			});
		}
	});
export type WorkItemCapabilityBundle = z.infer<
	typeof WorkItemCapabilityBundleSchema
>;

/**
 * The exact version a dependency was pinned to, or the version that actually
 * resolved from a read. Every field is nullable because the pinning primitives
 * differ per kind: skills pin `id` + `revision` (+ an optional content
 * `digest`), policy packs and runtime profiles pin `id` + `version`, and
 * connection providers carry no version at all.
 *
 * A `resolvedPin` is only ever populated from a row that was actually read. It
 * is never inferred from the declaration: when nothing resolved it stays null.
 */
export const ExecutionPreflightPinSchema = z
	.object({
		id: z
			.string()
			.min(1)
			.max(200)
			.nullable()
			.describe(
				"Row identity of the pinned dependency; null for kinds addressed by slug+scope rather than id, and on a declared pin whose resolution found nothing",
			),
		revision: z
			.number()
			.int()
			.nonnegative()
			.nullable()
			.describe(
				"The pinned revision/version counter; null when the kind carries no version (connection providers) or the resolved row has none",
			),
		digest: z
			.string()
			.min(1)
			.max(200)
			.nullable()
			.describe("Content digest (lowercase sha-256 hex) when the kind has one"),
	})
	.strict();
export type ExecutionPreflightPin = z.infer<typeof ExecutionPreflightPinSchema>;

/**
 * One resolved dependency decision. This is the single preflight vocabulary in
 * the platform: Work Item dispatch preflight, governed gadget dispatch, and
 * Blueprint instantiation preflight all emit this exact shape.
 *
 * Verdict semantics:
 * - `allowed` — the requirement resolved (for a pinned kind: the EXACT pin
 *   resolved, id and revision both matching).
 * - `denied` — something resolved, but authority refuses it (inactive, archived,
 *   or the identifier is owned by a different row than the one pinned).
 * - `missing` — nothing resolved the requirement in this organization.
 * - `incompatible` — the right row resolved, but the pinned version moved or the
 *   resolved capability cannot satisfy the declared constraint.
 * - `consent_required` — resolvable, but a human-present consent round trip is
 *   required before the credential exists (Descope Adaptive Connect).
 * - `approval_required` — resolvable and connected, but policy requires a human
 *   approval before dispatch.
 * - `not_required` — the requirement does not apply on this path.
 */
export const WorkItemExecutionPreflightDecisionSchema = z.object({
	kind: z.enum([
		"assignment",
		"runtime_profile",
		"policy",
		"app_assignment",
		"tool",
		"connection",
		"workspace_resource",
		"workstation",
		"browser",
		"skill",
		"policy_pack",
		"model",
		"layout",
		"output",
	]),
	subject: z.string().min(1),
	verdict: z.enum([
		"allowed",
		"denied",
		"missing",
		"incompatible",
		"consent_required",
		"approval_required",
		"not_required",
	]),
	reason: z.string().min(1),
	declaredPin: ExecutionPreflightPinSchema.nullish().describe(
		"The exact version pin the requirement declared; omitted for kinds that carry no pin",
	),
	resolvedPin: ExecutionPreflightPinSchema.nullish().describe(
		"What actually resolved from a real read; null when nothing resolved — never inferred from the declaration",
	),
});
export type WorkItemExecutionPreflightDecision = z.infer<
	typeof WorkItemExecutionPreflightDecisionSchema
>;

export const WorkItemExecutionPreflightSchema = z.object({
	workItemId: z.uuid(),
	status: z.enum(["not_configured", "ready", "needs_approval", "blocked"]),
	dispatchAllowed: z.boolean(),
	manifest: WorkItemCapabilityBundleSchema.nullable(),
	targetTedi: z
		.object({ id: z.uuid(), slug: z.string(), name: z.string() })
		.nullable(),
	runtimeProfile: z
		.object({
			id: z.uuid(),
			slug: z.string(),
			name: z.string(),
			status: z.string(),
		})
		.nullable(),
	policyPack: z
		.object({
			id: z.uuid(),
			slug: z.string(),
			name: z.string(),
			status: z.string(),
			requiresApproval: z.boolean(),
		})
		.nullable(),
	executionRequirement: ExecutionRequirementSchema.nullable(),
	decisions: z.array(WorkItemExecutionPreflightDecisionSchema),
	blockingReasons: z.array(z.string()),
	resolvedAt: z.string(),
});
export type WorkItemExecutionPreflight = z.infer<
	typeof WorkItemExecutionPreflightSchema
>;

export const BuiltInWorkExecutorSchema = z.enum([
	"human",
	"tedi",
	"codex",
	"claude-code",
	"cursor",
	"antigravity",
	"opencode",
	"devin",
	"t3",
	"any-local",
]);
export const WorkExecutorSchema = z.union([
	BuiltInWorkExecutorSchema,
	ConfiguredLocalExecutorSchema,
]);
export type WorkExecutor = z.infer<typeof WorkExecutorSchema>;

export function workExecutorReference(executor: string): WorkExecutorReference {
	return {
		type:
			executor === "human"
				? "human"
				: executor === "tedi"
					? "tedi"
					: "external_agent",
		id: executor,
	};
}

/**
 * Destination for Work a local runner owns. Unlike `workExecutorReference`,
 * "tedi" here is the Mac tedi lane (an external agent), never the cloud tedi.
 */
export function localWorkExecutorReference(
	executor: string,
): WorkExecutorReference {
	return { type: "external_agent", id: executor };
}

export function isLaneReadyExecutorReference(
	executor: WorkExecutorReference | undefined,
): boolean {
	if (!executor) return false;
	if (executor.type === "human" || executor.type === "tedi") return true;
	return (
		executor.type === "external_agent" &&
		(executor.id === "any-local" ||
			LocalExecutorSchema.safeParse(executor.id).success)
	);
}

export const LaneDispatchPlanSchema = z
	.object({
		state: z.enum(["held", "ready"]),
		score: z.number().finite().optional(),
		reason: z
			.string()
			.trim()
			.min(1)
			.max(300)
			.optional()
			.describe(
				"Why a runner stopped starting this Work, in one plain line. Held Work with a reason is listed as stuck; the next specification edit makes it ready again.",
			),
		note: z
			.string()
			.max(2000)
			.optional()
			.describe("The last failure the runner saw before it held the Work."),
		repository: z
			.string()
			.regex(/^[\w.-]+\/[\w.-]+$/)
			.optional()
			.describe(
				"GitHub owner/name of the only repository a local runner checkout may claim this Work from; runners whose origin differs skip it.",
			),
		executor: z
			.union([
				BuiltInLocalExecutorSchema.exclude(["tedi"]),
				ConfiguredLocalExecutorSchema,
			])
			.optional()
			.describe(
				"The only local executor harness whose verified external Agent-Session may admit this Work; a session reporting another harness is refused. Paired with model. Owner-set only; runner plan edits cannot add, change or remove it.",
			),
		model: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"The exact model the admitting external Agent-Session must report: its modelId, or provider/modelId. Paired with executor.",
			),
	})
	.strict()
	.superRefine((plan, context) => {
		if ((plan.executor === undefined) !== (plan.model === undefined))
			context.addIssue({
				code: "custom",
				message: "A model requirement needs both executor and model",
			});
	});
export type LaneDispatchPlan = z.infer<typeof LaneDispatchPlanSchema>;

export const REOPENED_HOLD_REASON =
	"This task was reopened. It waits until someone starts it.";

/** A reopened tedi or agent task, held until a person starts it. */
export function isReopenedHold(item: {
	dispatchState?: string | null;
	metadata?: Record<string, unknown> | null;
}) {
	const plan = item.metadata?.laneDispatch as { reason?: unknown } | null;
	return item.dispatchState === "held" && plan?.reason === REOPENED_HOLD_REASON;
}

/**
 * The exact executor+model a dispatch plan demands of the admitting external
 * Agent-Session, read leniently from a stored `metadata.laneDispatch`
 * fragment (which carries no `state`). A half-written or malformed pin still
 * returns the requirement, so admission fails closed instead of silently
 * dropping it. Stored only through `LaneDispatchPlanSchema`, which keeps the
 * pair together; a row written around the schema leaves empty fields nothing
 * can satisfy.
 */
export function laneDispatchModelRequirement(
	fragment: unknown,
): { executor: string; model: string } | undefined {
	if (
		typeof fragment !== "object" ||
		fragment === null ||
		Array.isArray(fragment)
	)
		return undefined;
	const { executor, model } = fragment as {
		executor?: unknown;
		model?: unknown;
	};
	if (executor === undefined && model === undefined) return undefined;
	return {
		executor: typeof executor === "string" ? executor.trim() : "",
		model: typeof model === "string" ? model.trim() : "",
	};
}
