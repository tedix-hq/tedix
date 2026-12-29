import { descopeIssuer } from "@tedix/auth/external-identity";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import {
	acceptPendingInvitations,
	addMember,
	updateMember,
} from "@tedix/db/queries/organization-members";
import {
	bindOrganizationExternalIdentity,
	createOrganization,
	generateUniqueSlug,
	getOrganizationByDescopeId,
	getOrganizationByExternalIdentity,
} from "@tedix/db/queries/organizations/records";
import { upsertUserForExternalIdentity } from "@tedix/db/queries/users";
import {
	resolveBillingSettlementMode,
	resolveInstallationEntitlementGrants,
} from "../../lib/billing-settlement-mode";
import { getDescopeManagement } from "../../lib/descope-management";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { withServiceAuth } from "../service-auth";
import {
	filterGrantableOverrides,
	organizationsOs,
} from "./organizations-base";

export const syncFromDescopeContract = organizationsOs.syncFromDescope
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			descopeTenantId,
			descopeUserId,
			email,
			name,
			role = "member",
		} = input;
		const identityIssuer = descopeIssuer(
			context.env.DESCOPE_PROJECT_ID,
			context.env.DESCOPE_BASE_URL,
		);
		const tenantIdentity = {
			provider: "descope",
			issuer: identityIssuer,
			subject: descopeTenantId,
		};

		// Find or create organization by Descope tenant ID
		let org =
			(await getOrganizationByExternalIdentity(db, tenantIdentity)) ??
			(await getOrganizationByDescopeId(db, descopeTenantId));

		if (!org) {
			// Resolve the real Descope tenant name so the new org gets a meaningful
			// name/slug instead of one derived from the opaque tenant id. The SDK
			// client already honors DESCOPE_BASE_URL, so no raw fetch is needed.
			let tenantName: string | null = null;
			const mgmt = getDescopeManagement(context.env);
			if (mgmt) {
				try {
					const loaded = await mgmt.management.tenant.load(descopeTenantId);
					if (loaded.ok && loaded.data?.name) {
						tenantName = loaded.data.name;
					}
				} catch (error) {
					console.warn(
						"[Organizations] Failed to load Descope tenant name (non-blocking)",
						{ exception: safeExceptionTopology(error) },
					);
				}
			}

			// Create organization with Descope tenant ID
			const slug = await generateUniqueSlug(db, tenantName ?? descopeTenantId);
			org = await createOrganization(
				db,
				{
					name: tenantName ?? `Organization ${descopeTenantId.slice(-8)}`,
					slug,
					descopeTenantId,
				},
				{
					settlementMode: resolveBillingSettlementMode(context.env),
					runtimeEntitlementGrants: resolveInstallationEntitlementGrants(
						context.env,
					),
				},
			);
		}
		await bindOrganizationExternalIdentity(db, org.id, tenantIdentity);

		// Upsert user record
		const canonicalUser = await upsertUserForExternalIdentity(db, {
			identity: {
				provider: "descope",
				issuer: identityIssuer,
				subject: descopeUserId,
			},
			email,
			name: name ?? email.split("@")[0],
		});

		// Find or create member
		let member =
			(await getMemberByCanonicalUserId(db, org.id, canonicalUser.id, {
				direct: true,
			})) ??
			(await getMemberByUserId(db, org.id, descopeUserId, { direct: true })) ??
			(
				await acceptPendingInvitations(db, {
					organizationId: org.id,
					userId: canonicalUser.id,
					email,
					name,
				})
			)[0];

		if (!member) {
			// Add member to organization
			member = await addMember(db, {
				organizationId: org.id,
				userId: canonicalUser.id,
				email,
				name: name ?? email.split("@")[0],
				role: role as "owner" | "admin" | "member" | "viewer",
				status: "active",
				invitedAt: new Date().toISOString(),
				inviteAcceptedAt: new Date().toISOString(),
			});
		} else {
			// Sync member info: propagate name/email changes and reactivate if needed
			const memberName = name ?? email.split("@")[0];
			const updates: Record<string, string> = {};
			if (memberName && memberName !== member.name) updates.name = memberName;
			if (email && email !== member.email) updates.email = email;
			if (member.status !== "active") {
				updates.status = "active";
				updates.inviteAcceptedAt = new Date().toISOString();
			}
			if (member.userId !== canonicalUser.id) {
				updates.userId = canonicalUser.id;
			}
			if (Object.keys(updates).length > 0) {
				member = await updateMember(db, member.id, updates);
			}
		}

		return {
			organization: {
				id: org.id,
				name: org.name,
				slug: org.slug,
				descopeTenantId: org.descopeTenantId,
				logoUrl: org.logoUrl,
				description: org.description,
				appsCount: null, // Not available during sync
				features: null, // Not available during sync
				metadata: null, // Not available during sync
				createdAt: org.createdAt,
				updatedAt: org.updatedAt,
			},
			member: {
				id: member.id,
				organizationId: member.organizationId,
				descopeUserId: member.descopeUserId,
				email: member.email,
				name: member.name,
				avatarUrl: member.avatarUrl,
				role: member.role,
				customPermissions: filterGrantableOverrides(member.customPermissions),
				status: member.status,
				invitedAt: member.invitedAt,
				invitedBy: member.invitedBy,
				inviteAcceptedAt: member.inviteAcceptedAt,
				lastActiveAt: member.lastActiveAt,
				createdAt: member.createdAt,
				updatedAt: member.updatedAt,
			},
		};
	});
