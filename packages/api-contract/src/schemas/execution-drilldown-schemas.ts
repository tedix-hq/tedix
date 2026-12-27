import * as z from "zod";
import {
	AppDescriptorSchema,
	ExecutionEventSchema,
} from "./app-analytics-schemas";

export const PrincipalDescriptorSchema = z.object({
	id: z.string(),
	type: z.enum([
		"user",
		"tedi",
		"kernel",
		"m2m",
		"service",
		"apiKey",
		"external_agent",
		"anonymous",
		"unknown",
	]),
	label: z.string(),
	secondary: z.string().nullable(),
	slug: z.string().nullable(),
	avatarUrl: z.string().nullable(),
	unresolved: z.boolean(),
});
export type PrincipalDescriptor = z.infer<typeof PrincipalDescriptorSchema>;

export const ToolDescriptorSchema = z.object({
	id: z.string(),
	label: z.string(),
	toolName: z.string(),
	title: z.string().nullable(),
	appId: z.string().nullable(),
	appLabel: z.string().nullable(),
	appSlug: z.string().nullable(),
	unresolved: z.boolean(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

export const IdentityCoverageWarningDetailSchema = z.object({
	code: z.string(),
	label: z.string(),
	severity: z.enum(["info", "warning", "critical"]),
	message: z.string(),
	recommendedAction: z.string().nullable(),
});
export type IdentityCoverageWarningDetail = z.infer<
	typeof IdentityCoverageWarningDetailSchema
>;

export const IdentityCoverageSchema = z.object({
	actorResolved: z.boolean(),
	subjectPresent: z.boolean(),
	subjectResolved: z.boolean(),
	agentPresent: z.boolean(),
	agentResolved: z.boolean(),
	appResolved: z.boolean(),
	toolResolved: z.boolean(),
	clientPresent: z.boolean(),
	warnings: z.array(z.string()),
	warningDetails: z.array(IdentityCoverageWarningDetailSchema),
});
export type IdentityCoverage = z.infer<typeof IdentityCoverageSchema>;

export const DelegationChainSchema = z.object({
	mode: z.string().nullable(),
	actor: PrincipalDescriptorSchema,
	subject: PrincipalDescriptorSchema.nullable(),
	agent: PrincipalDescriptorSchema.nullable(),
	client: z
		.object({
			id: z.string(),
			label: z.string(),
		})
		.nullable(),
	summary: z.string(),
});
export type DelegationChain = z.infer<typeof DelegationChainSchema>;

/** Who ran an execution. Sourced from D1 audit_events, absent for AE-sourced rows. */
export const ExecutionActorSchema = z.object({
	actorId: z.string(),
	actorType: z.string(),
});

/** Tells an empty or short answer apart from "nothing ever happened". */
export const SearchedSinceSchema = z
	.string()
	.nullish()
	.describe(
		"Set when events from before this time were not searched. Find those with the audit search or an audit export.",
	);

export const ExecutionDrilldownSchema = z.object({
	execution: ExecutionEventSchema.nullable(),
	toolCalls: z.array(ExecutionEventSchema),
	/** The principal that ran the execution. Null when unknown (AE fallback). */
	actor: ExecutionActorSchema.nullish(),
	/** Human-readable actor/subject/agent chain. Null when unknown (AE fallback). */
	attribution: DelegationChainSchema.nullish(),
	/** Whether actor/app/tool/subject enrichment was complete enough for a review. */
	identityCoverage: IdentityCoverageSchema.nullish(),
	/** Request trace id correlating all events of the execution. */
	traceId: z.string().nullish(),
	/** MCP OAuth client id (e.g. "Claude") when present in the audit metadata. */
	clientId: z.string().nullish(),
	/** Which lane answered: "audit" (authoritative) or "analytics_engine" (sampled fallback). */
	source: z.enum(["audit", "analytics_engine"]).nullish(),
	searchedSince: SearchedSinceSchema,
});

export type ExecutionActor = z.infer<typeof ExecutionActorSchema>;
export type ExecutionDrilldown = z.infer<typeof ExecutionDrilldownSchema>;

/**
 * One row in the audit-backed activity feed (recent activity / trace drilldown).
 * Sourced from D1 `audit_events` — carries the actor, unlike AE.
 */
export const ActivityItemSchema = z.object({
	timestamp: z.string(),
	actorId: z.string(),
	actorType: z.string(),
	actor: PrincipalDescriptorSchema,
	subject: PrincipalDescriptorSchema.nullable(),
	agent: PrincipalDescriptorSchema.nullable(),
	attribution: DelegationChainSchema,
	identityCoverage: IdentityCoverageSchema,
	/** Full audit action, e.g. "mcp.tool.execute" / "mcp.code.error". */
	action: z.string(),
	success: z.boolean(),
	/** Tool name (audit resourceId) — null for non-tool events. */
	toolName: z.string().nullable(),
	tool: ToolDescriptorSchema.nullable(),
	appId: z.string().nullable(),
	app: AppDescriptorSchema.nullable(),
	executionId: z.string().nullable(),
	traceId: z.string().nullable(),
	clientId: z.string().nullable(),
	delegationMode: z.string().nullable(),
	durationMs: z.number().nullable(),
	errorCode: z.string().nullable(),
	securityDecision: z.object({
		disposition: z.enum(["executed", "denied"]),
		denialReason: z
			.string()
			.nullable()
			.describe("Stable reason for denied requests; null for executed events."),
		httpStatus: z
			.number()
			.nullable()
			.describe(
				"HTTP status returned by a pre-dispatch denial; null for executed events.",
			),
		mcpMethod: z
			.string()
			.nullable()
			.describe(
				"Validated MCP method when available; null for legacy or non-JSON requests.",
			),
		riskTier: z
			.enum([
				"read",
				"bounded_write",
				"high_impact_write",
				"external_side_effect",
			])
			.nullable()
			.describe(
				"Config-driven tool risk tier; null until a tool has an explicit classification.",
			),
	}),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

export const RecentActivitySchema = z.object({
	items: z.array(ActivityItemSchema),
	searchedSince: SearchedSinceSchema,
});
export type RecentActivity = z.infer<typeof RecentActivitySchema>;
