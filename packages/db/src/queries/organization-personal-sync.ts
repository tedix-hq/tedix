import type { BillingSettlementMode } from "@tedix/api-contract/schemas/billing-settlement-mode";
import type { RuntimeEntitlementGrant } from "@tedix/api-contract/schemas/runtime-entitlement-grants";
import type { DbClient } from "../client";
import type { OrganizationMember } from "../schema/organization-members";
import type { Organization } from "../schema/organizations";
import { isUniqueConstraintError } from "../utils/unique-constraint";
import { getMemberByCanonicalUserId, getMemberByUserId } from "./member-reads";
import { addMember, updateMember } from "./organization-members";
import {
	bindOrganizationExternalIdentity,
	createOrganization,
	generateUniqueSlug,
	getPersonalOrganization,
} from "./organizations/records";

/**
 * Reconcile a personal organization and its owner membership after user identity sync.
 * The synthetic tenant ID lets the Descope `dct` claim route to this organization.
 */
export async function syncPersonalOrg(
	db: DbClient,
	{
		userId,
		descopeUserId,
		userName,
		userEmail,
		identityIssuer,
	}: {
		userId: string;
		descopeUserId: string;
		userName?: string;
		userEmail?: string;
		identityIssuer: string;
	},
	options: {
		settlementMode: BillingSettlementMode;
		runtimeEntitlementGrants?: RuntimeEntitlementGrant[];
	},
) {
	// 1. Check if a personal org already exists for this user
	const existing = await getPersonalOrganization(db, descopeUserId);

	if (existing) {
		await bindOrganizationExternalIdentity(db, existing.id, {
			provider: "descope",
			issuer: identityIssuer,
			subject: existing.descopeTenantId ?? `personal_${descopeUserId}`,
		});
		// Personal org exists — find the member record
		let member =
			(await getMemberByCanonicalUserId(db, existing.id, userId, {
				direct: true,
			})) ??
			(await getMemberByUserId(db, existing.id, descopeUserId, {
				direct: true,
			}));
		if (!member) {
			// Edge case: org exists but member was removed — re-add as owner
			const newMember = await addMember(db, {
				organizationId: existing.id,
				userId,
				email: userEmail ?? "",
				name: userName ?? null,
				role: "owner",
				status: "active",
			});
			return { organization: existing, member: newMember, created: false };
		}
		if (member.userId !== userId) {
			member = await updateMember(db, member.id, { userId });
		}
		return { organization: existing, member, created: false };
	}
	// 2. Create new personal organization
	const organizationName = userName
		? `${userName}'s organization`
		: "Personal organization";

	// Generate a unique slug with "personal-" prefix and a short random ID
	const shortId = crypto.randomUUID().substring(0, 8);
	const baseSlug = `personal-${shortId}`;
	const slug = await generateUniqueSlug(db, baseSlug);

	// Synthetic Descope tenant ID for personal orgs
	const descopeTenantId = `personal_${descopeUserId}`;

	let organization: Organization;
	let createdOrganization = true;
	try {
		organization = await createOrganization(
			db,
			{
				name: organizationName,
				slug,
				type: "personal",
				descopeTenantId,
			},
			options,
		);
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		createdOrganization = false;
		const racedOrganization = await getPersonalOrganization(db, descopeUserId);
		if (!racedOrganization) throw error;
		const racedMember = await getMemberByUserId(
			db,
			racedOrganization.id,
			descopeUserId,
			{ direct: true },
		);
		if (racedMember) {
			const canonicalMember =
				racedMember.userId === userId
					? racedMember
					: await updateMember(db, racedMember.id, { userId });
			await bindOrganizationExternalIdentity(db, racedOrganization.id, {
				provider: "descope",
				issuer: identityIssuer,
				subject: descopeTenantId,
			});
			return {
				organization: racedOrganization,
				member: canonicalMember,
				created: false,
			};
		}
		organization = racedOrganization;
	}
	await bindOrganizationExternalIdentity(db, organization.id, {
		provider: "descope",
		issuer: identityIssuer,
		subject: descopeTenantId,
	});

	// 3. Create member record as owner
	let member: OrganizationMember;
	try {
		member = await addMember(db, {
			organizationId: organization.id,
			userId,
			email: userEmail ?? "",
			name: userName ?? null,
			role: "owner",
			status: "active",
		});
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		const racedMember = await getMemberByUserId(
			db,
			organization.id,
			descopeUserId,
			{ direct: true },
		);
		if (!racedMember) throw error;
		member = racedMember;
	}

	return { organization, member, created: createdOrganization };
}
