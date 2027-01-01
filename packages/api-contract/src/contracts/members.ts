import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Members Contract for oRPC
 * Type-safe API contract for organization member management endpoints
 *
 * D1 owns membership; Descope holds the corresponding auth associations.
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import {
	MemberIdParamSchema,
	OrgIdParamSchema,
	PaginationMetaSchema,
} from "../schemas/common";
import { OrganizationPermissionSchema } from "../schemas/user-settings";
import {
	MemberRemovalChoiceSchema,
	MemberRemovalPreviewSchema,
	MemberRemovalRecordSchema,
	MemberRemovalSummarySchema,
	RemovalCheckInputSchema,
	RemovalCheckSchema,
	RemovalScheduleChangeSchema,
	RemovalScheduleSchema,
} from "../schemas/member-removal";
import {
	MembershipReconciliationSchema,
	RepairMembershipInputSchema,
	MemberRoleSchema,
	MemberSchema,
	MemberStatusSchema,
} from "../schemas/organization";

/**
 * Members contract defining all organization member management endpoints
 *
 * Team administration requires admin/owner access; human seat owners may suspend their agents.
 */
export const membersContract = oc
	.errors(baseErrors)
	.route({ tags: ["members"], prefix: "/organizations" })
	.router({
		suspendAgentSeat: oc
			.route({
				method: "POST",
				path: "/{organizationId}/members/{memberId}/suspend-agent",
				summary: "Suspend a browser agent seat",
				mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
			})
			.input(OrgIdParamSchema.extend(MemberIdParamSchema.shape).strict())
			.output(z.object({ data: MemberSchema })),
		getMembershipReconciliation: oc
			.route({
				method: "GET",
				path: "/{organizationId}/members/reconciliation",
				summary: "Compare D1 and Descope membership",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(OrgIdParamSchema.strict())
			.output(MembershipReconciliationSchema),

		repairMembership: oc
			.route({
				method: "POST",
				path: "/{organizationId}/members/reconciliation/repair",
				summary: "Repair one membership divergence with an audit record",
				description:
					"D1 remains authoritative. Explicitly restore a Descope association and its D1 role, or remove a Descope-only association. Rechecks current membership before repair; never creates or activates a D1 member, sends mail, or changes provider credentials.",
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(
				OrgIdParamSchema.extend(RepairMembershipInputSchema.shape).strict(),
			)
			.output(z.object({ repairId: z.uuid(), verified: z.literal(true) })),

		/**
		 * List all members for an organization
		 * GET /organizations/{organizationId}/members
		 */
		listMembers: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{organizationId}/members",
				summary: "List organization members",
				description:
					"Show who is on your team: list all members of an organization with pagination and filtering",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(
				z.strictObject({
					...OrgIdParamSchema.shape,
					limit: z.coerce.number().int().min(1).max(100).default(100),
					offset: z.coerce.number().int().min(0).default(0),
					status: MemberStatusSchema.optional(),
					role: MemberRoleSchema.optional(),
					search: z
						.string()
						.max(200)
						.optional()
						.describe(
							"Words the member's name or email contains, in any order",
						),
				}),
			)
			.output(
				z.object({
					data: z.array(MemberSchema),
					pagination: PaginationMetaSchema,
				}),
			),

		/**
		 * Get a specific member
		 * GET /organizations/{organizationId}/members/{memberId}
		 */
		getMember: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{organizationId}/members/{memberId}",
				summary: "Get organization member by ID",
				description:
					"Get detailed information about a specific organization member",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(OrgIdParamSchema.extend(MemberIdParamSchema.shape))
			.output(
				z.object({
					data: MemberSchema,
				}),
			),

		/** Assignable tenant roles and their canonical permission grants. */
		listRoles: oc
			.route({
				method: "GET",
				path: "/{organizationId}/roles",
				summary: "List assignable organization roles",
				description:
					"List the roles a tenant operator may assign, with the permissions each role grants. Platform and machine roles are excluded.",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(OrgIdParamSchema.strict())
			.output(
				z.object({
					data: z.array(
						z.object({
							role: MemberRoleSchema,
							label: z.string(),
							description: z.string(),
							responsibility: z.string(),
							permissions: z.array(OrganizationPermissionSchema),
						}),
					),
				}),
			),

		/** Permissions that may be granted as additive member overrides. */
		listPermissions: oc
			.route({
				method: "GET",
				path: "/{organizationId}/permissions",
				summary: "List grantable organization permissions",
				description:
					"List the permissions a tenant operator may grant as member overrides. Platform-only permissions are excluded.",
				mcp: { tool: "list_members_permissions", scope: "mcp:settings.read" },
			})
			.input(OrgIdParamSchema.strict())
			.output(
				z.object({
					data: z.array(
						z.object({
							permission: OrganizationPermissionSchema,
							label: z.string(),
							description: z.string(),
							group: z.string(),
						}),
					),
				}),
			),

		/** MCP capability grants shown on the tenant's Roles page. */
		listCapabilityScopes: oc
			.route({
				method: "GET",
				path: "/{organizationId}/capability-scopes",
				summary: "List MCP capability scopes",
				description:
					"List the exact MCP capability grants, their descriptions, and whether they are reserved for tenant administration.",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(OrgIdParamSchema.strict())
			.output(
				z.object({
					data: z.array(
						z.object({
							scope: z.string(),
							label: z.string(),
							description: z.string(),
							humanOnly: z.boolean(),
						}),
					),
				}),
			),

		/**
		 * Invite a new member to the organization
		 * POST /organizations/{organizationId}/members/invite
		 */
		inviteMember: oc
			.route({
				mcp: {
					writeRisk: "high",
					nameScopes: { invite_member: "mcp:settings" },
				},
				tags: ["REST"],
				method: "POST",
				path: "/{organizationId}/members/invite",
				summary: "Invite a new member to the organization",
				description:
					"Send an invitation to a new member (requires admin/owner role)",
				successStatus: 201,
			})
			.input(
				OrgIdParamSchema.extend({
					email: z.email({ message: "Invalid email address" }),
					role: MemberRoleSchema.default("member"),
				}),
			)
			.output(
				z.object({
					data: MemberSchema,
					inviteUrl: z
						.url()
						.optional()
						.describe(
							"The page where the invited person joins after signing in with that email address.",
						),
				}),
			),

		setMemberIdentity: oc
			.route({
				method: "PUT",
				path: "/{organizationId}/members/{memberId}/identity",
				summary: "Set a member's identity",
				description:
					"Choose human, external_agent for a display label, or browser_agent to opt into an agent seat. Browser seats require member/viewer access and an active human owner's canonical user id; token claims and custom permissions cannot grant approval or team management. Representation does not delegate the owner's access.",
				mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
			})
			.input(
				OrgIdParamSchema.extend({
					...MemberIdParamSchema.shape,
					identity: z.discriminatedUnion("kind", [
						z.strictObject({ kind: z.literal("human") }),
						z.strictObject({
							kind: z.enum(["external_agent", "browser_agent"]),
							displayName: z.string().trim().min(1).max(100),
							representedUserId: z.string().min(1).max(300),
							/** The agent's own avatar; omit to keep it, null to clear it. */
							avatarUrl: z.url().max(2048).nullable().optional(),
						}),
					]),
				}).strict(),
			)
			.output(z.object({ data: MemberSchema })),

		updateMemberRole: oc
			.route({
				mcp: {
					writeRisk: "high",
					nameScopes: { update_member_role: "mcp:settings" },
				},
				tags: ["REST"],
				method: "PATCH",
				path: "/{organizationId}/members/{memberId}/role",
				summary: "Update a member's role",
				description:
					"Change the role of an organization member (requires admin/owner role)",
			})
			.input(
				OrgIdParamSchema.extend({
					...MemberIdParamSchema.shape,
					role: MemberRoleSchema,
				}),
			)
			.output(
				z.object({
					data: MemberSchema,
				}),
			),

		/**
		 * Replace a member's additive permission overrides
		 * PUT /organizations/{organizationId}/members/{memberId}/permissions
		 */
		setMemberPermissions: oc
			.route({
				tags: ["REST"],
				method: "PUT",
				path: "/{organizationId}/members/{memberId}/permissions",
				summary: "Set a member's permission overrides",
				description:
					"Replace the additive permission grants layered on a member's role. Send the complete desired list; an empty array clears every override. Only permissions the owner role itself holds may be granted, so platform authority can never be delegated here.",
				mcp: { writeRisk: "high", scope: "mcp:settings.admin" },
			})
			.input(
				OrgIdParamSchema.extend({
					...MemberIdParamSchema.shape,
					permissions: z.array(OrganizationPermissionSchema),
				}),
			)
			.output(
				z.object({
					data: MemberSchema,
				}),
			),

		listRemovals: oc
			.route({
				method: "GET",
				path: "/{organizationId}/member-removals",
				summary: "List removed people and who removed them (admins only)",
				mcp: { tool: "list_member_removals", scope: "mcp:settings.read" },
			})
			.input(
				OrgIdParamSchema.extend({
					limit: z.number().int().min(1).max(100).default(25),
					offset: z.number().int().min(0).default(0),
					role: MemberRoleSchema.optional(),
					search: z.string().max(200).optional(),
				}).strict(),
			)
			.output(
				z.object({
					data: z.array(MemberRemovalSummarySchema),
					pagination: PaginationMetaSchema,
				}),
			),
		getRemoval: oc
			.route({
				method: "GET",
				path: "/{organizationId}/member-removals/{removalId}",
				summary: "Read a removed person's handover record (admins only)",
				mcp: { tool: "read_member_removal", scope: "mcp:settings.read" },
			})
			.input(
				OrgIdParamSchema.extend({
					removalId: z.string().min(1).max(128),
				}).strict(),
			)
			.output(MemberRemovalRecordSchema),
		recordRemovalCheck: oc
			.route({
				method: "POST",
				path: "/{organizationId}/member-removals/{removalId}/checks",
				summary: "Record a sourced result for a member removal check",
				description:
					"Record an observed result with its source. For files and access, name the test identity and what it could open. For schedules, cite the first due run and its execution authority. For links, cite the audience and role before and after or the deliberate revocation. For connections, cite a read-only test under the replacement account. Leave anything without evidence unchecked.",
				mcp: {
					tool: "record_member_removal_check",
					scope: "mcp:settings.admin",
				},
			})
			.input(
				OrgIdParamSchema.extend({
					removalId: z.string().min(1).max(128),
					result: RemovalCheckInputSchema,
				}).strict(),
			)
			.output(RemovalCheckSchema),
		removalPreview: oc
			.route({
				method: "GET",
				path: "/{organizationId}/members/{memberId}/removal-preview",
				summary: "Review what an organization member owns before removal",
				description:
					"Show items that transfer, items needing a new account or authorization, any unchecked tedi hosts, and eligible recipients. Names are shown only when the caller may see them.",
				mcp: {
					tool: "preview_member_removal",
					scope: "mcp:settings.admin",
				},
			})
			.input(OrgIdParamSchema.extend(MemberIdParamSchema.shape))
			.output(MemberRemovalPreviewSchema),

		changeRemovalSchedule: oc
			.route({
				method: "POST",
				path: "/{organizationId}/members/{memberId}/removal-schedule",
				summary: "Pause or authorize a repeating task before member removal",
				description:
					"Use a schedule from the member removal preview. An authorized admin can pause a task. Fresh authorization requires the signed-in colleague and never transfers the departing person's grant.",
				mcp: {
					tool: "change_member_removal_schedule",
					scope: "mcp:settings.admin",
				},
			})
			.input(
				OrgIdParamSchema.extend({
					...MemberIdParamSchema.shape,
					change: RemovalScheduleChangeSchema,
				}).strict(),
			)
			.output(RemovalScheduleSchema),

		/**
		 * Remove a member from the organization
		 * DELETE /organizations/{organizationId}/members/{memberId}
		 */
		removeMember: oc
			.route({
				mcp: {
					writeRisk: "high",
					nameScopes: { remove_member: "mcp:settings" },
				},
				tags: ["REST"],
				method: "DELETE",
				path: "/{organizationId}/members/{memberId}",
				summary: "Remove a member from the organization",
				description:
					"Remove an organization member. If they own anything, first review the inventory and supply an active member as the new owner. If the preview lists unchecked tedi hosts, the admin must explicitly accept proceeding and submit that reviewed inventory. Requires admin/owner role; cannot remove an owner.",
				successStatus: 200,
			})
			.input(
				OrgIdParamSchema.extend({
					...MemberIdParamSchema.shape,
					...MemberRemovalChoiceSchema.shape,
				}),
			)
			.output(
				z.object({
					success: z.boolean(),
					message: z.string(),
					providerSyncPending: z.boolean().optional(),
				}),
			),

		/**
		 * Accept a pending invitation
		 * POST /organizations/invitations/{memberId}/accept
		 */
		acceptInvitation: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "/invitations/{memberId}/accept",
				summary: "Accept a pending invitation",
				description: "Accept a pending member invitation and link user account",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				MemberIdParamSchema.extend({
					descopeUserId: z.string().min(1, "Descope user ID required"),
					name: z.string().optional(),
					avatarUrl: z.url().optional(),
				}),
			)
			.output(
				z.object({
					data: MemberSchema,
				}),
			),
	});
