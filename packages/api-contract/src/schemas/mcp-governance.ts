/**
 * MCP tool-approval grant resolution — I/O schemas.
 *
 * Internal, service-binding-only endpoints that `apps/mcp` calls to verify
 * authorization at the tool dispatch boundary. `apps/mcp` has no general
 * `@tedix/db` access (see root `AGENTS.md`/`CLAUDE.md` MCP Platform
 * invariants), so this is the compliant path instead of a direct D1 query
 * from the MCP edge — mirrors `tedis.listRuntimeMetaBySlugs`.
 *
 * Durable tool grants remain separate from Home's write-proposal approvals.
 * The Home receipt verifier checks an already admitted exact call; it does
 * not create a tool grant or make a new policy decision.
 */

import * as z from "zod";
import { OrganizationApprovalRuleSchema } from "./organization-approval-policy";
import { JsonValueSchema } from "./common";
import { ToolActionTypeSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { DeclaredToolClassSchema } from "@tedix/api-contract/utils/tool-declared-class";

/**
 * Who approved a consumed request and a SHA-256 of what they were shown,
 * computed by the API from the stored request when it consumes it. The
 * gateway copies it into the call's change record.
 */
export const ConsumedApprovalEvidenceSchema = z.object({
	/** The approving user's id, or `policy` for an automatic resolution. */
	approverId: z.string().min(1),
	approvedAt: z.string().min(1),
	presentedHash: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Exact Home write receipt, checked again at the MCP dispatch boundary. */
export const ResolveHomeToolApprovalInputSchema = z.object({
	organizationId: z.string().min(1),
	/** Absent only for a policy-approved agent-started run on the tenant credential. */
	userId: z.string().min(1).optional(),
	appSlug: z.string().min(1),
	toolName: z.string().min(1),
	args: z.record(z.string(), JsonValueSchema),
	approvalRequestId: z.uuid(),
	/** "tenant" for agent-started runs. A hybrid tool resolves its fallback before dispatch. */
	credential: z.enum(["user", "tenant"]).default("user"),
	connectionBinding: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
});
export const ResolveHomeToolApprovalResponseSchema = z.object({
	approved: z.boolean(),
	connectionAuthorized: z.literal(true).optional(),
	/** The named user asked for this write in their own session, not through an agent. */
	startedByPerson: z.literal(true).optional(),
	/** Accountable creator from the consumed receipt, not a delegated session. */
	initiatingAgentPrincipalId: z.uuid().optional(),
	/** Present when the receipt was consumed by this call. */
	evidence: ConsumedApprovalEvidenceSchema.optional(),
});

export const ResolveSkillManifestAuthorizationInputSchema = z.object({
	organizationId: z.string().min(1),
	runId: z.string().min(1),
	skillId: z.string().min(1),
	tediId: z.string().min(1),
	executionEpoch: z.number().int().nonnegative(),
	method: z.string().min(1),
	namespace: z.string().optional(),
	sourceAppSlug: z.string().optional(),
	targetTediId: z.string().optional(),
	reasonTurn: z.literal(true).optional(),
});
export const ResolveSkillManifestAuthorizationResponseSchema = z.object({
	approved: z.boolean(),
	skillId: z.string().optional(),
	revision: z.number().int().positive().optional(),
	denialReason: z.literal("skill_draft").optional(),
});

const SkillConsentDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const SkillToolStatusSchema = z.object({
	namespace: z.string(),
	method: z.string(),
	status: z.enum(["allowed", "not_allowed", "ended"]),
});

export const ReviewedSkillToolSchema = SkillToolStatusSchema.extend({
	appSlug: z.string(),
	title: z.string().nullable(),
	/** What the provider says the tool does. */
	description: z.string().nullable(),
	toolId: z.string(),
	consentId: z.string().nullable(),
	account: z.string().nullable(),
	mountDigest: SkillConsentDigestSchema.nullable(),
	accountRevision: SkillConsentDigestSchema.nullable(),
	/** Why the connection's own limits refuse this tedi and skill revision. */
	accountRefusal: z.string().nullable(),
});

export const SkillToolConsentScopeSchema = z.object({
	skillId: z.string().min(1).max(128),
	tediId: z.string().min(1).max(128),
	appSlug: z
		.string()
		.regex(/^[a-z0-9][a-z0-9_-]*$/)
		.max(100),
	toolId: z
		.string()
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
		.max(200),
	namespace: z
		.string()
		.regex(/^[a-zA-Z0-9_]+$/)
		.max(100),
	method: z
		.string()
		.regex(/^[a-zA-Z0-9_]+$/)
		.max(100),
});

export const IssueSkillToolConsentInputSchema =
	SkillToolConsentScopeSchema.extend({
		skillRevision: z.number().int().positive(),
		expiresAt: z.iso.datetime(),
	});

export const SkillToolConsentSchema = IssueSkillToolConsentInputSchema.extend({
	id: z.uuid(),
	workflowSha256: SkillConsentDigestSchema,
	consentedBy: z.string().min(1),
	consentedAt: z.iso.datetime(),
	revokedAt: z.iso.datetime().nullable(),
});

export const SkillToolConsentMountSchema = z.object({
	sourceAppId: z.string().min(1),
	sourceToolId: z.string().min(1),
	providerId: z.string().min(1),
	connectionInstanceId: z.uuid().optional(),
	requestedScopes: z.array(z.string()),
	mountDigest: SkillConsentDigestSchema,
});

export const ResolveSkillToolConsentInputSchema =
	SkillToolConsentScopeSchema.extend({
		organizationId: z.string().min(1),
		runId: z.string().min(1),
		executionEpoch: z.number().int().nonnegative(),
		mountDigest: SkillConsentDigestSchema.nullable(),
	});

export const ResolveSkillToolConsentResponseSchema = z.object({
	consent: SkillToolConsentSchema.nullable(),
	accountRevisionDigest: SkillConsentDigestSchema.optional(),
});

/** The stored payload kind of a skill run's parked destructive call. */
export const SKILL_TOOL_CALL_KIND = "mcp_skill_tool_call";

export const RequestSkillToolApprovalInputSchema =
	ResolveSkillToolConsentInputSchema.extend({
		mountDigest: SkillConsentDigestSchema,
		/** Stable across every retry and resume of the same workflow call. */
		callKey: z.string().regex(/^wfidem_[a-f0-9]{64}$/),
		stepName: z.string().min(1).max(500),
		args: z.record(z.string(), JsonValueSchema),
		/** False reads and consumes an existing decision without opening a card. */
		create: z.boolean(),
	});

export const RequestSkillToolApprovalResponseSchema = z.object({
	status: z.enum([
		"none",
		"pending",
		"approved",
		"rejected",
		"expired",
		"used",
		"void",
	]),
	approvalRequestId: z.uuid().optional(),
	url: z.string().optional(),
	evidence: ConsumedApprovalEvidenceSchema.optional(),
});

export const McpToolApprovalGrantKindSchema = z.enum(["once", "always"]);

export const ResolveMcpToolApprovalGrantInputSchema = z.object({
	organizationId: z.string().min(1),
	/** Normalized caller actor id — see `normalizeCallerIdentity` in apps/mcp. */
	subjectId: z.string().min(1),
	appSlug: z.string().min(1),
	toolId: z.string().min(1),
	grantKind: McpToolApprovalGrantKindSchema,
});

export const ResolveMcpToolApprovalGrantResponseSchema = z.object({
	approved: z.boolean(),
	grantId: z.string().nullable(),
});

/** Gateway lookup: did an org admin let this declared action type run without asking? */
export const ResolveActionTypeOptInInputSchema = z.object({
	organizationId: z.string().min(1),
	actionType: ToolActionTypeSchema,
});
export const ResolveActionTypeOptInResponseSchema = z.object({
	approved: z.boolean(),
	grantId: z.string().nullable(),
});

export const ActionTypeOptInSchema = z.object({
	grantId: z.string(),
	actionType: z.string(),
	reason: z.string().nullable(),
	createdAt: z.string(),
});
export const ListActionTypeOptInsResponseSchema = z.object({
	data: z.array(ActionTypeOptInSchema),
});
export const SetActionTypeOptInInputSchema = z.object({
	actionType: ToolActionTypeSchema.describe(
		"Declared tool action type, for example comment_on_issue.",
	),
	enabled: z
		.boolean()
		.describe("true lets this action run without asking; false asks again."),
});
export const SetActionTypeOptInResponseSchema = z.object({
	actionType: z.string(),
	enabled: z.boolean(),
	optIn: ActionTypeOptInSchema.nullable(),
});

export const ResolveAgentTransportPolicyInputSchema = z.object({
	organizationId: z.string().min(1),
	tediId: z.string().min(1).optional(),
});
export const ResolveAgentTransportPolicyResponseSchema = z.object({
	approvalPolicy: z
		.object({
			organizationId: z.string(),
			revision: z.number().int().nonnegative(),
			rules: z.array(OrganizationApprovalRuleSchema).max(1000),
		})
		.optional(),
	requireExplicitApprovalPolicy: z.boolean(),
	autonomy: z
		.object({
			version: z.literal(1),
			maxRisk: z.enum(["medium", "high"]),
			askForClasses: z.array(z.string()).optional(),
			policyPack: z
				.object({ id: z.string(), version: z.number().int().positive() })
				.optional(),
		})
		.optional(),
	/**
	 * `false` when the organization opted out of the platform-default autonomy
	 * (organization-autonomy.v1.json) or the caller's tedi is unknown.
	 */
	platformAutonomy: z.literal(false).optional(),
	/** The organization's changes to the everyday auto-approval default. */
	autoApproval: z
		.object({
			disabledGroups: z.array(z.string()),
			addedTools: z.array(z.string()),
			removedTools: z.array(z.string()),
		})
		.optional(),
});

/**
 * Organization tool gateway (control-plane capability "tool-gateway", Work
 * 464d6b8c). The MCP gateway resolves it once per external upstream call;
 * the policy metadata never carries the credential — that is released
 * separately under connection-credential authority for the exact pinned
 * revision.
 */
export const ResolveToolGatewayInputSchema = z.object({
	organizationId: z.string().min(1),
	/** Resolve exactly this recorded policy_packs revision instead of head. */
	pinnedRevisionId: z.string().min(1).optional(),
});
export const ResolveToolGatewayResponseSchema = z.object({
	/**
	 * The organization-owned gateway an approved tool call is routed to;
	 * `null` means the organization inherits the platform default (direct
	 * upstream calls). Never a platform revision: a platform head would point
	 * back into Tedix, which the target checks refuse anyway.
	 */
	gateway: z
		.object({
			endpoint: z.string(),
			authHeader: z.enum(["authorization", "api-key"]),
			credentialRef: z.string(),
			/** The `policy_packs` revision that answered — the call pins it. */
			revisionId: z.string(),
			version: z.number(),
		})
		.nullable(),
	/**
	 * An organization override that cannot be honored (definition does not
	 * parse). A broken override stops the call — never a silent platform
	 * fallback.
	 */
	broken: z.object({ revisionId: z.string(), reason: z.string() }).optional(),
});

export const ResolveToolGatewaySecretInputSchema = z.object({
	organizationId: z.string().min(1),
	/** The exact `policy_packs` revision the caller resolved and pinned. */
	revisionId: z.string().min(1),
});
export const ResolveToolGatewaySecretResponseSchema = z.object({
	/** The decrypted organization secret named by the pinned revision. */
	credential: z.string(),
});

const AutoApprovalToolNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.regex(/^[a-z0-9_]+$/i, "Use the tool's name, for example rename_os_output");

export const OrganizationAutoApprovalSchema = z.object({
	groups: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
			enabled: z.boolean(),
		}),
	),
	addedTools: z.array(z.string()),
	removedTools: z.array(z.string()),
	/**
	 * true lets a verified agent session acting for an owner or admin brief the
	 * organization's own tedis without an approval card. Off by default.
	 */
	agentDelegation: z.boolean(),
});

export const SetOrganizationAutoApprovalInputSchema = z.discriminatedUnion(
	"kind",
	[
		z.object({
			kind: z.literal("group"),
			groupId: z.string().min(1).max(100),
			enabled: z
				.boolean()
				.describe("true runs this default group without asking"),
		}),
		z.object({
			kind: z.literal("agentDelegation"),
			enabled: z
				.boolean()
				.describe(
					"true lets a verified owner or admin agent session brief your tedis without an approval card",
				),
		}),
		z.object({
			kind: z.literal("tool"),
			toolName: AutoApprovalToolNameSchema,
			mode: z
				.enum(["auto", "ask", "default"])
				.describe(
					"auto runs this tool without asking, ask always asks, default follows the platform list",
				),
		}),
	],
);

/** An organization's own publishing channel, for example `example.com/blog`. */
export const OwnedChannelNameSchema = z.string().trim().min(1).max(200);
/** Content collection an owned-channel receipt covers, for example `posts`. */
export const OwnedChannelCollectionSchema = z.string().trim().min(1).max(100);
/** Id of the tedi an organization lets publish to its owned channel. */
export const OwnedChannelPublisherTediIdSchema = z.uuid();

/**
 * Server-attributed owner/admin user authorization attached to the exact Work
 * Item a tedi owns.
 * The API additionally enforces authorship, active claim ownership, expiry,
 * and a maximum 30-day validity window from the server-stamped comment time.
 */
export const OwnedChannelAuthorizationReceiptSchema = z
	.object({
		version: z.literal(1),
		campaignKey: z.string().trim().min(1).max(128),
		/** The organization's configured `metadata.ownedChannel.channel`. */
		channel: OwnedChannelNameSchema,
		allowedAction: z.literal("content_publish"),
		contentRisk: z.literal("low"),
		/** The organization's configured `metadata.ownedChannel.collection`. */
		collection: OwnedChannelCollectionSchema,
		/** Exact draft ids approved for this bounded campaign window. */
		contentIds: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
		validUntil: z.iso.datetime({ offset: true }),
	})
	.strict();
export type OwnedChannelAuthorizationReceipt = z.infer<
	typeof OwnedChannelAuthorizationReceiptSchema
>;

/** Written by the accepting owner/admin. A staged CMS job id embeds its source commit. */
export const WebsiteAuthorizationSchema = z
	.strictObject({
		site: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
		sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
		candidateId: z
			.string()
			.regex(
				/^cms-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-e[0-9]{1,16}-v[1-9][0-9]{0,15}-s[a-f0-9]{40}$/,
			)
			.optional(),
		content: z
			.array(
				z.strictObject({
					collection: z.string().min(1).max(100),
					id: z.string().min(1).max(200),
					locale: z.string().min(1).max(64).optional(),
					_rev: z.string().min(1).max(500),
				}),
			)
			.max(20)
			.optional(),
	})
	.refine(
		(scope) =>
			!scope.candidateId ||
			scope.candidateId.endsWith(`-s${scope.sourceCommit}`),
		{
			path: ["candidateId"],
			message: "The staged candidate must name the authorized source commit",
		},
	);
export type WebsiteAuthorization = z.infer<typeof WebsiteAuthorizationSchema>;

export const WebsiteWorkReadToolSchema = z.enum([
	"schema_list_block_types",
	"schema_get_block_type",
	"media_list",
	"media_get",
]);
export const WebsiteWorkActionSchema = z.enum([
	"theme_deploy",
	"content_publish",
	"stage_theme",
	"get_theme_candidate",
	...WebsiteWorkReadToolSchema.options,
]);

export const ResolveWorkItemAuthorizationInputSchema = z.object({
	organizationId: z.string().min(1),
	/** Normalized caller actor id — see `normalizeCallerIdentity` in apps/mcp. */
	subjectId: z.string().min(1),
	websiteCall: z
		.strictObject({
			sessionId: z.string().min(1),
			site: WebsiteAuthorizationSchema.shape.site,
			action: WebsiteWorkActionSchema,
		})
		.optional(),
	appSlug: z.string().min(1),
	toolId: z.string().min(1),
	args: z.record(z.string(), JsonValueSchema),
});
export type ResolveWorkItemAuthorizationInput = z.infer<
	typeof ResolveWorkItemAuthorizationInputSchema
>;

export const ResolveWorkItemAuthorizationResponseSchema = z.object({
	approved: z.boolean(),
	reason: z.string(),
	workItemId: z.string().nullable(),
	authorizationScopeWorkItemId: z.string().nullable(),
	authorizationCommentId: z.string().nullable(),
	attemptId: z.string().nullable(),
	campaignKey: z.string().nullable(),
	validUntil: z.string().nullable(),
});

export const AgentLifecycleEndpointSchema = z.enum([
	"workItems/addComment",
	"workItems/heartbeatAttempt",
	"workItems/issueAttemptProviderCredential",
	"workItems/appendAttemptSteps",
	"workItems/reportAttemptRepositoryInspection",
	"workItems/settleAttempt",
	"externalAgentIdentity/recordKnowledgeCheckpoint",
	"osWorkspaces/outputs/create",
	"osWorkspaces/outputs/revise",
]);

export const ResolveAgentLifecycleAuthorizationInputSchema = z.object({
	organizationId: z.string().min(1),
	principalId: z.string().min(1),
	sessionId: z.string().min(1),
	endpoint: AgentLifecycleEndpointSchema,
	args: z.record(z.string(), JsonValueSchema),
});
export const ResolveAgentLifecycleAuthorizationResponseSchema = z.object({
	approved: z.boolean(),
});

export const OwnerToolRequestingAgentSchema = z.object({
	principalId: z.uuid(),
	sessionId: z.uuid(),
	clientRecordId: z.string().min(1),
});

/** A tedi and the scopes it held when it asked. */
export const OwnerToolRequestingTediSchema = z.object({
	tediId: z.string().min(1),
	scopes: z.array(z.string().min(1)).max(500),
});

/** Gateway-attested caller and resolved target; never a public tool input. */
export const RequestOwnerToolApprovalInputSchema = z.object({
	/** Gateway attestation of the acting human on a kernel approval replay. */
	replayUserId: z.string().min(1).optional(),
	/** Gateway attestation: a human call, with no agent session or replay. */
	directUserCall: z.boolean().optional(),
	organizationId: z.string().min(1),
	userId: z.string().min(1).optional(),
	requestingAgent: OwnerToolRequestingAgentSchema.optional(),
	/**
	 * A tedi's own call from a workspace chat. The signed viewer names the
	 * person who asked; the API verifies it and uses no other user id.
	 */
	requestingTedi: OwnerToolRequestingTediSchema.extend({
		workspaceViewer: z.string().min(1).max(4096),
	}).optional(),
	/**
	 * Gateway attestation: this is Tedix's own CMS making a short-lived link to
	 * a website draft. With `link_withheld` the gateway keeps that link out of
	 * the tool result, and the API lets the call run without a card in a chat
	 * only the person who asked can open. `review` always gets a card.
	 */
	draftPreview: z.enum(["link_withheld", "review"]).optional(),
	workItemId: z.uuid().optional(),
	appSlug: z.string().min(1),
	toolId: z.string().min(1),
	target: z.record(z.string(), JsonValueSchema),
	args: z.record(z.string(), JsonValueSchema),
	approvalRequestId: z.uuid().optional(),
	/** The live tool's declared class; standing delegation rechecks it on replay. */
	declaredClass: DeclaredToolClassSchema.optional(),
});
export const RequestOwnerToolApprovalResponseSchema = z.object({
	approved: z.boolean(),
	/** Absent when the human authorized their own call inline. */
	approvalRequestId: z.uuid().optional(),
	approvedUserId: z.string().min(1).optional(),
	/** Stored and revalidated requester of a consumed native RPC approval. */
	replayAgent: OwnerToolRequestingAgentSchema.extend({
		clientId: z.string().min(1),
		mcpServerId: z.string().min(1),
	}).optional(),
	/** Stored requester of a consumed tedi approval; the call runs as this tedi. */
	replayTedi: OwnerToolRequestingTediSchema.optional(),
	status: z.string(),
	url: z.string().url(),
	/** Present when a parked request was consumed by this call. */
	evidence: ConsumedApprovalEvidenceSchema.optional(),
	/**
	 * True when the open request is the agent's earlier call of this tool on
	 * the same Work with other arguments; approving runs that call, not this.
	 */
	forEarlierCall: z.literal(true).optional(),
});

/**
 * A gateway call approved automatically, recorded as an
 * approved approval row (resolvedBy "policy") so Activity lists it with every
 * other automatic approval.
 */
export const RecordPolicyToolApprovalInputSchema = z.object({
	organizationId: z.string().min(1),
	appSlug: z.string().min(1),
	toolId: z.string().min(1),
	reason: z.string().min(1).max(300),
	operationId: z.string().min(1).max(80),
	userId: z.string().min(1).optional(),
	tediId: z.string().min(1).optional(),
	externalAgentPrincipalId: z.string().min(1).optional(),
});
export const RecordPolicyToolApprovalResponseSchema = z.object({
	approvalRequestId: z.uuid().nullable(),
});

/** Gateway-attested owner start of an existing skill; never a public tool input. */
export const ResolveOwnerSkillStartInputSchema = z
	.object({
		organizationId: z.string().min(1),
		userId: z.string().min(1),
		skillId: z.string().min(1).optional(),
		slug: z.string().min(1).optional(),
	})
	.refine((input) => Boolean(input.skillId || input.slug), {
		message: "skillId or slug is required",
	});
export const ResolveOwnerSkillStartResponseSchema = z.object({
	approved: z.boolean(),
	skillId: z.string().optional(),
	revision: z.number().int().positive().optional(),
});
