/**
 * Organization Schemas for oRPC Contracts
 * Zod schemas for Organization and Member entity validation
 */

import * as z from "zod";
import { OrganizationPermissionSchema } from "./user-settings";
import { OrganizationFeaturesSchema } from "./organization-features";
import { OrganizationMetadataSchema } from "./organization-metadata";

// =============================================================================
// ENUMS
// =============================================================================

/**
 * Organization type
 * Must match packages/db/src/schema/organizations.ts
 */
export const OrganizationTypeSchema = z.enum(["personal", "organization"]);
export type OrganizationType = z.infer<typeof OrganizationTypeSchema>;

/**
 * Member role
 */
export const MemberRoleSchema = z.enum(["owner", "admin", "member", "viewer"]);
export type MemberRole = z.infer<typeof MemberRoleSchema>;

/**
 * Member status
 */
export const MemberStatusSchema = z.enum(["active", "invited", "deactivated"]);
export type MemberStatus = z.infer<typeof MemberStatusSchema>;

// =============================================================================
// ORGANIZATION ENTITY SCHEMAS
// =============================================================================

/**
 * Full Organization schema (response)
 */
export const OrganizationSchema = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z.string(),
	type: OrganizationTypeSchema.default("organization"),
	descopeTenantId: z.string().nullable(),
	logoUrl: z.string().nullable(),
	description: z.string().nullable(),
	appsCount: z.number().nullable(),
	features: OrganizationFeaturesSchema.nullable(),
	metadata: OrganizationMetadataSchema.nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type Organization = z.infer<typeof OrganizationSchema>;

/**
 * Organization list item schema (simplified for list views)
 */
export const OrganizationListItemSchema = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z.string(),
	type: OrganizationTypeSchema.default("organization"),
	logoUrl: z.string().nullable(),
	appsCount: z.number().nullable(),
	createdAt: z.string().nullable(),
});
export type OrganizationListItem = z.infer<typeof OrganizationListItemSchema>;

// =============================================================================
// MEMBER ENTITY SCHEMAS
// =============================================================================

/**
 * Full Member schema (response)
 */
export const MemberSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	/** The subject this person signs in with; null until an invited person has. */
	descopeUserId: z.string().nullable(),
	userId: z.string().nullable().optional(),
	email: z.email(),
	name: z.string().nullable(),
	/**
	 * Resolved for display: a person's profile picture, the avatar of the tedi
	 * that signs in as this member, or the avatar stored on an external agent.
	 */
	avatarUrl: z.string().nullable(),
	role: MemberRoleSchema,
	/** Browser seats are opt-in; external_agent remains a display label. */
	kind: z.enum(["human", "external_agent", "browser_agent"]).optional(),
	representedUserId: z.string().nullable().optional(),
	representedUserName: z.string().nullable().optional(),
	/** The live tedi whose identity this membership is, when there is one. */
	tediId: z.string().nullable().optional(),
	/**
	 * Additive permission grants layered on top of the role. Always the
	 * canonical vocabulary — never a separate capability model — and bounded to
	 * what the `owner` role itself holds, so an override can never carry
	 * `platform:admin`.
	 */
	customPermissions: z
		.array(OrganizationPermissionSchema)
		.nullable()
		.describe(
			"Additive permission grants layered on the member's role. Null when the member has no overrides, which is the common case and is stored as SQL NULL rather than an empty array so the column stays cheap for the overwhelming majority of rows. Always reported filtered to what a tenant admin may grant, matching what the API guards honor.",
		),
	status: MemberStatusSchema.nullable(),
	invitedAt: z.string().nullable(),
	invitedBy: z.string().nullable(),
	inviteAcceptedAt: z.string().nullable(),
	lastActiveAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});
export type Member = z.infer<typeof MemberSchema>;

// =============================================================================
// INPUT SCHEMAS
// =============================================================================

/**
 * Create organization input schema
 */
export const CreateOrganizationInputSchema = z.object({
	name: z.string().min(1, "Name is required").max(100),
	slug: z.string().min(1).max(100).optional(),
	logoUrl: z.url().optional(),
	description: z.string().max(500).optional(),
	metadata: OrganizationMetadataSchema.strict().optional(),
	/**
	 * Owner email — required for non-User-JWT auth (API key, service binding,
	 * tedi, skill workflow). Ignored when caller is a User JWT (uses user.email).
	 *
	 * Platform-admin authority is required to create an org under a different
	 * user — see `isPlatformPrincipal()`.
	 */
	ownerEmail: z
		.email()
		.optional()
		.describe(
			"Descope email of the human who will own the new org. REQUIRED (together with ownerUserId) for every non-user caller — API key, tedi, or skill workflow. Ignored for a signed-in user, who becomes the owner automatically. A tedi cannot own an org: it must name a human here.",
		),
	/** Owner Descope userId — paired with ownerEmail for non-User-JWT auth. */
	ownerUserId: z
		.string()
		.optional()
		.describe(
			"Descope userId of the owner (e.g. 'U39z...'), paired with ownerEmail. REQUIRED alongside ownerEmail for non-user callers; omitting it fails with 'Platform-admin org creation requires ownerEmail + ownerUserId'. Resolve it from the owner's email first if you only have the address.",
		),
});
export type CreateOrganizationInput = z.infer<
	typeof CreateOrganizationInputSchema
>;

/**
 * Update organization input schema
 */
export const UpdateOrganizationInputSchema = z.object({
	name: z.string().min(1).max(100).optional(),
	slug: z.string().min(1).max(100).optional(),
	logoUrl: z.url().nullable().optional(),
	description: z.string().max(500).nullable().optional(),
	metadata: OrganizationMetadataSchema.strict().optional(),
});
export type UpdateOrganizationInput = z.infer<
	typeof UpdateOrganizationInputSchema
>;

/**
 * Invite member input schema
 */
export const InviteMemberInputSchema = z.object({
	email: z.email("Valid email is required"),
	role: MemberRoleSchema.optional().default("member"),
});
export type InviteMemberInput = z.infer<typeof InviteMemberInputSchema>;

/**
 * Update member role input schema
 */
export const UpdateMemberRoleInputSchema = z.object({
	role: MemberRoleSchema,
});
export type UpdateMemberRoleInput = z.infer<typeof UpdateMemberRoleInputSchema>;

export const MembershipDivergenceSchema = z.object({
	kind: z.enum([
		"missing_descope",
		"missing_d1",
		"inactive_d1",
		"identity_conflict",
		"role_mismatch",
	]),
	memberId: z.string().nullable(),
	descopeUserId: z.string().nullable(),
	email: z.string().nullable(),
	role: MemberRoleSchema.nullable(),
	descopeRoles: z.array(z.string()),
});
export type MembershipDivergence = z.infer<typeof MembershipDivergenceSchema>;

export const MembershipReconciliationSchema = z.object({
	tenantId: z.string(),
	checkedAt: z.iso.datetime(),
	/** D1 members whose Descope association agrees; absent from older servers. */
	matchedCount: z.number().int().nonnegative().optional(),
	divergences: z.array(MembershipDivergenceSchema),
});

export const RepairMembershipInputSchema = z.object({
	action: z.enum(["restore_descope", "remove_descope"]),
	// D1 member ID for restore; provider user ID for removal.
	targetId: z.string().min(1),
	reason: z.string().trim().min(1).max(1000),
	confirm: z.literal(true),
});
