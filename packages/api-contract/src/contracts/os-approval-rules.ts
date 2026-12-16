import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OrganizationApprovalRuleSchema } from "../schemas/organization-approval-policy";

/**
 * Tedix OS auto-approval policies (v1): per-organization rules that
 * auto-resolve pending tedi approval requests matching an action kind.
 *
 * Rules apply at creation and through an explicit, idempotent sweep. Home
 * writes require an exact tool and verb scope. Destructive actions never match.
 * Every auto-resolution records the rule id in its resolution note.
 */

export const OsApprovalRuleSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	/** Matches `tedi_approval_requests.action_type` exactly. */
	actionKind: z.string(),
	subject: OrganizationApprovalRuleSchema.shape.subject,
	riskLevel: OrganizationApprovalRuleSchema.shape.riskLevel,
	authorityKey: OrganizationApprovalRuleSchema.shape.authorityKey,
	approverType: OrganizationApprovalRuleSchema.shape.approverType,
	approverId: OrganizationApprovalRuleSchema.shape.approverId,
	toolSlug: z.string().nullable(),
	verb: z.string().nullable(),
	decision: OrganizationApprovalRuleSchema.shape.decision,
	enabled: z.boolean(),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	/** When the rule was last disabled (ISO 8601); null while enabled. */
	disabledAt: z
		.string()
		.nullable()
		.describe(
			"Lifecycle marker: set when the rule was disabled; null while the rule is enabled or was never disabled",
		),
	/** After this instant a standing approval stops approving; null never expires. */
	expiresAt: z.string().nullable(),
	/** When the rule last auto-approved a request; null if it never has. */
	lastUsedAt: z.string().nullable(),
});

export type OsApprovalRule = z.infer<typeof OsApprovalRuleSchema>;

/** How long a standing approval lasts: 1, 7 or 30 days, or null for no end. */
export const OsApprovalRuleDurationSchema = z
	.union([z.literal(1), z.literal(7), z.literal(30)])
	.nullable()
	.describe("Days until the standing approval expires; null never expires");

export const OsApprovalRuleMatchSchema = z.object({
	approvalId: z.string(),
	ruleId: z.string(),
});

export type OsApprovalRuleMatch = z.infer<typeof OsApprovalRuleMatchSchema>;

export const osApprovalRulesContract = oc
	.route({ tags: ["os-approval-rules"], prefix: "/os-approval-rules" })
	.errors(baseErrors)
	.router({
		create: oc
			.route({
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create an auto-approval rule",
				description:
					"Create an enabled standing approval for an action kind and optional exact tool and verb, lasting expiresInDays (1, 7 or 30) or with no end. Repeated creation of the same scope returns its rule, renewed when expired or when a duration is given. Rules apply at creation and through the manual sweep; destructive actions never match; an expired rule stops approving.",
				successStatus: 201,
				mcp: {
					tool: "create_os_approval_rule",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(
				z
					.object({
						actionKind: z.string().trim().min(1).max(200),
						subject:
							OrganizationApprovalRuleSchema.shape.subject.default("runtime"),
						riskLevel:
							OrganizationApprovalRuleSchema.shape.riskLevel.default(null),
						decision:
							OrganizationApprovalRuleSchema.shape.decision.default("approve"),
						authorityKey:
							OrganizationApprovalRuleSchema.shape.authorityKey.default(null),
						approverType:
							OrganizationApprovalRuleSchema.shape.approverType.default(null),
						approverId:
							OrganizationApprovalRuleSchema.shape.approverId.default(null),
						toolSlug: z.string().trim().min(1).max(500).optional(),
						verb: z.string().trim().min(1).max(100).optional(),
						expiresInDays: OsApprovalRuleDurationSchema.optional(),
					})
					.strict()
					.refine(
						(input) => !input.expiresInDays || input.decision === "approve",
						"Only a standing approval can expire",
					)
					.refine(
						(input) =>
							OrganizationApprovalRuleSchema.safeParse({
								...input,
								id: "input",
								organizationId: "input",
								enabled: true,
								toolSlug: input.toolSlug ?? null,
								verb: input.verb ?? null,
							}).success,
						"Invalid approval rule selectors or requirement",
					),
			)
			.output(z.object({ rule: OsApprovalRuleSchema })),

		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List auto-approval rules",
				description:
					"List the organization's auto-approval rules, newest first, including disabled rules.",
				mcp: {
					tool: "list_os_approval_rules",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.output(z.object({ items: z.array(OsApprovalRuleSchema) })),

		setEnabled: oc
			.route({
				method: "POST",
				path: "/{ruleId}/enabled",
				summary: "Enable or disable an auto-approval rule",
				description:
					"Turning a standing approval on with expiresInDays (1, 7, 30 or null for no end) sets how long it lasts from now; this renews an expired rule.",
				mcp: {
					tool: "set_os_approval_rule_enabled",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.input(
				z
					.object({
						ruleId: z.uuid(),
						enabled: z.boolean(),
						expiresInDays: OsApprovalRuleDurationSchema.optional(),
					})
					.refine(
						(input) => input.enabled || input.expiresInDays === undefined,
						"Only turning a rule on can set how long it lasts",
					),
			)
			.output(z.object({ rule: OsApprovalRuleSchema })),

		delete: oc
			.route({
				method: "DELETE",
				path: "/{ruleId}",
				summary: "Permanently delete a disabled auto-approval rule",
				description:
					"Requires os:admin and a disabled rule. Historical approval and audit rows keep the deleted rule id in their evidence.",
				mcp: {
					tool: "delete_os_approval_rule",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(z.object({ ruleId: z.uuid() }))
			.output(z.object({ deleted: z.literal(true) })),

		apply: oc
			.route({
				method: "POST",
				path: "/apply",
				summary: "Apply enabled auto-approval rules to pending approvals",
				description:
					"Idempotent sweep: resolves eligible pending approvals matching an enabled action kind and its optional exact tool and verb scope, through the canonical resolution path, with the rule id in the resolution note. Destructive actions, deploys, browser takeover, resolved requests, and expired approvals are skipped.",
				mcp: {
					tool: "apply_os_approval_rules",
					kind: "write",
					scope: "mcp:apps.write",
				},
			})
			.output(
				z.object({
					/** How many approvals this sweep actually resolved. */
					resolved: z.number().int().nonnegative(),
					/** Rule matches whose resolution returned BAD_REQUEST, CONFLICT, or FORBIDDEN. */
					skipped: z.number().int().nonnegative(),
					/** The approval→rule pairing for every resolution in this sweep. */
					ruleMatches: z.array(OsApprovalRuleMatchSchema),
				}),
			),
	});

export type OsApprovalRulesContract = typeof osApprovalRulesContract;
