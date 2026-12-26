import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { assertDescopeOk } from "@tedix/auth/descope";
import { installDefaultWorkApps } from "../../services/default-work-apps";
import { getDescopeManagement } from "../../lib/descope-management";
import type { CreateOrganizationInput } from "@tedix/api-contract/schemas/organization";
import { descopeIssuer } from "@tedix/auth/external-identity";
import type { JWTPayload } from "@tedix/auth/types";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { addMember } from "@tedix/db/queries/organization-members";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import {
	bindOrganizationExternalIdentity,
	isSlugAvailable as checkSlugAvailable,
	createOrganization,
	generateUniqueSlug,
	getOrganizationByDescopeId,
} from "@tedix/db/queries/organizations/records";
import { upsertUserForExternalIdentity } from "@tedix/db/queries/users";
import {
	resolveBillingSettlementMode,
	resolveInstallationEntitlementGrants,
} from "../../lib/billing-settlement-mode";
import { autoProvisionFirstTedi } from "../../lib/tedi-provisioning";
import {
	isPersonWithCurrentRole,
	withAuthorization,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { descopeTenantRolesForMemberRole } from "./organizations-descope-membership";
import { authedOrganizationsOs, mapOrgToContract } from "./organizations-base";

/**
 * Contract-based create procedure implementation
 */
export const createOrganizationContract = authedOrganizationsOs.create
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler permits a signed-in human to create their own organization and separately verifies platform machine authority.",
			},
			"platform:admin",
		),
	)
	.handler(({ input, context }) => createOrganizationResources(context, input));

/**
 * Workstation GitHub App authority names which installations belong to an
 * organization, so the organization cannot grant it to itself.
 */
export function assertGithubWorkstationCredentialsAuthority(
	context: BaseContext,
	metadata: object | null | undefined,
): void {
	if (
		metadata &&
		"githubWorkstationCredentials" in metadata &&
		!isPlatformPrincipal(context)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only platform authority can change workstation GitHub App authority",
		);
}

/** Internal provider onboarding; its caller owns provider authorization and defaults. */
export function createOrganizationForProvider(
	context: BaseContext,
	input: CreateOrganizationInput,
) {
	if (
		!input.metadata?.providerCustomerKey ||
		!input.ownerUserId ||
		!input.ownerEmail
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Provider customer identity and owner are required",
		);
	return createOrganizationResources(context, input, true);
}

async function createOrganizationResources(
	context: BaseContext,
	input: CreateOrganizationInput,
	providerAuthorized = false,
) {
	if (input.metadata?.workGmailDraft !== undefined)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Designate a Gmail test draft after creating the organization.",
		);
	if (input.metadata?.agentBrowserChat !== undefined)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Designate a test Chat workspace after creating the organization.",
		);
	if (input.metadata?.gatewayVerification !== undefined)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Grant gateway fixture verification after creating the organization.",
		);
	if (input.metadata?.workProposalTriage !== undefined)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Configure Work proposal triage after organization creation",
		);
	if (input.metadata?.delegatedApprovals !== undefined)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Configure delegated approvals in organization settings after creation so the owner decision is audited",
		);
	if (input.metadata?.sensitiveDataEgressApproval === true)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Enable exact fetch approvals in organization settings after creation so the decision is audited",
		);
	if (
		input.metadata?.agentRequestApprovals !== undefined &&
		!isPersonWithCurrentRole(context)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Agent request approval policy requires the human organization owner's decision",
		);
	if (
		((input.metadata?.providerCustomerKey && !providerAuthorized) ||
			(input.metadata && "providerOnboarding" in input.metadata)) &&
		!isPlatformPrincipal(context)
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only platform authority can bind provider customer identity",
		);
	}

	assertGithubWorkstationCredentialsAuthority(context, input.metadata);

	const { db, user } = context as BaseContext & {
		user?: JWTPayload;
	};

	// Two valid creator paths:
	// 1. User JWT — creator = user.sub (normal Tedix OS signup flow)
	// 2. Platform principal — API key / M2M / a `platform_admin` tedi (whose
	//    `platform:admin` capability scope the MCP edge forwards). Creator =
	//    ownerUserId + ownerEmail from input. Used by skill workflows,
	//    onboarding scripts, and tedis creating an org on a human's behalf.
	//    A tedi never lands on path 1 (`withAuth` deliberately leaves
	//    `context.user` unset for tedi callers), so it cannot make ITSELF the
	//    owner — it must name a human explicitly.
	let userId: string;
	let memberEmail: string | undefined;
	let memberName: string | null = null;
	if (user?.sub && !providerAuthorized) {
		userId = user.sub;
		memberEmail = user.email;
		memberName = user.name ?? null;
	} else if (providerAuthorized || isPlatformPrincipal(context)) {
		if (!input.ownerEmail || !input.ownerUserId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Platform-admin org creation requires ownerEmail + ownerUserId in input",
			);
		}
		userId = input.ownerUserId;
		memberEmail = input.ownerEmail;
		memberName = null;
	} else {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Authentication required to create organization",
		);
	}

	// Provider re-entry resolves on the deterministic tenant id, never on the
	// handle: the handle is a human address derived from an editable name, so a
	// retry must find the same organization even after it was renamed, and must
	// not mint a second one just because `generateUniqueSlug` avoided the taken
	// handle it created on the first pass.
	const providerKey = input.metadata?.providerCustomerKey;
	let existingProviderOrg = providerKey
		? await getOrganizationByDescopeId(db, `org_${providerKey}`)
		: undefined;

	// An existing organization keeps its handle; a new one derives it from the
	// display name (slugify → suffix on collision → uuid suffix).
	const slug =
		input.slug ??
		existingProviderOrg?.slug ??
		(await generateUniqueSlug(db, input.name));

	// Check slug availability
	const available = await checkSlugAvailable(db, slug);
	if (
		!available &&
		(!providerKey ||
			existingProviderOrg?.metadata?.providerCustomerKey !== providerKey)
	) {
		throw createError(ErrorCodes.CONFLICT, `Slug "${slug}" is already taken`);
	}

	if (!memberEmail) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Unable to resolve user email for organization creation",
		);
	}

	// A usable organization needs a Descope tenant. Automatic provider setup
	// uses its platform-owned opaque key so cross-request retries converge on
	// the same external identity; ordinary organizations receive a UUID.
	// Neither identity depends on an editable display name or tenant slug.

	let descopeTenantId = existingProviderOrg?.descopeTenantId ?? undefined;
	const mgmt = getDescopeManagement(context.env);
	if (mgmt && !descopeTenantId) {
		const desiredTenantId = `org_${input.metadata?.providerCustomerKey ?? crypto.randomUUID()}`;
		const adoptIfExists = async () => {
			try {
				const existing = await mgmt.management.tenant.load(desiredTenantId);
				if (existing.ok && existing.data) descopeTenantId = desiredTenantId;
			} catch {
				// leave descopeTenantId undefined → fail-fast below
			}
		};
		try {
			const tenantResult = await mgmt.management.tenant.createWithId(
				desiredTenantId,
				input.name,
				[],
			);
			if (tenantResult.ok) {
				descopeTenantId = desiredTenantId;
			} else {
				// Not ok — may be a replay where the tenant already exists.
				await adoptIfExists();
			}
		} catch (error) {
			console.warn("[Organizations] Failed to create Descope tenant", {
				exception: safeExceptionTopology(error),
			});
			await adoptIfExists();
		}
	}

	// Fail fast: never persist an unusable org. A null descopeTenantId (no mgmt
	// key, or a genuine Descope create failure) would 403 every org-scoped call
	// via the orpc tenant map — the tenant-drift class. (1.3b)
	if (!descopeTenantId) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization creation requires Descope tenant provisioning, which is currently unavailable. No organization was created — please retry.",
		);
	}

	if (mgmt && !existingProviderOrg?.descopeTenantId) {
		assertDescopeOk(
			await mgmt.management.tenant.updateDefaultRoles(descopeTenantId, [
				"member",
			]),
			"tenant.updateDefaultRoles",
		);
	}

	// Create organization in D1
	try {
		existingProviderOrg ??= await createOrganization(
			db,
			{
				name: input.name,
				slug,
				logoUrl: input.logoUrl,
				description: input.description,
				metadata: input.metadata,
				descopeTenantId: descopeTenantId,
			},
			{
				settlementMode: resolveBillingSettlementMode(context.env),
				runtimeEntitlementGrants: resolveInstallationEntitlementGrants(
					context.env,
				),
			},
		);
	} catch (error) {
		// Only this platform-owned operation may adopt a concurrent create. The
		// racing writer may have won a different handle, so adopt on tenant id.
		const winner = providerKey
			? await getOrganizationByDescopeId(db, `org_${providerKey}`)
			: undefined;
		if (!winner || winner.metadata?.providerCustomerKey !== providerKey)
			throw error;
		existingProviderOrg = winner;
	}
	const org = existingProviderOrg;
	if (org.descopeTenantId !== descopeTenantId) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Provider customer tenant identity has changed",
		);
	}
	const identityIssuer = descopeIssuer(
		context.env.DESCOPE_PROJECT_ID,
		context.env.DESCOPE_BASE_URL,
	);
	const canonicalUser = await upsertUserForExternalIdentity(db, {
		identity: {
			provider: "descope",
			issuer: identityIssuer,
			subject: userId,
		},
		email: memberEmail,
		name: memberName,
	});
	await bindOrganizationExternalIdentity(db, org.id, {
		provider: "descope",
		issuer: identityIssuer,
		subject: descopeTenantId,
	});

	// Add creator as owner in D1
	const owner = await getMemberByUserId(db, org.id, userId);
	if (owner && (owner.role !== "owner" || owner.status !== "active")) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Provider customer owner membership has changed",
		);
	}
	if (!owner)
		try {
			await addMember(db, {
				organizationId: org.id,
				userId: canonicalUser.id,
				descopeUserId: userId,
				email: memberEmail,
				name: memberName,
				avatarUrl: null,
				role: "owner",
				status: "active",
			});
		} catch (error) {
			const winner = providerKey
				? await getMemberByUserId(db, org.id, userId)
				: undefined;
			if (!winner || winner.role !== "owner" || winner.status !== "active")
				throw error;
		}

	// Sync creator's roles to Descope so JWT tenants[descopeTenantId].roles
	// is populated. Two roles needed:
	//   - "owner": our project-level RBAC role for human `withPermission()`
	//     checks (see docs/engineering/platform/auth.md, RBAC).
	//   - "admin": Descope admin capability required to connect
	//     outbound OAuth applications at tenant scope. Without it, the first
	//     time a creator tries to connect any org-level OAuth provider they
	//     hit Descope error E152002 "User session validation failed, user is
	//     not tenant admin".
	if (mgmt && descopeTenantId) {
		assertDescopeOk(
			await mgmt.management.user.addTenantRoles(
				userId,
				descopeTenantId,
				descopeTenantRolesForMemberRole("owner"),
			),
			"user.addTenantRoles",
		);
	}

	// Organization creation is not complete until its accountable default worker
	// exists. This covers API/provider-created organizations as well as the OS
	// onboarding path below; retries converge because provisioning is guarded by
	// the organization's existing tedi inventory.
	try {
		await autoProvisionFirstTedi(db, context.env, org.id, memberName, userId);
	} catch (error) {
		console.error("[Organizations] Default tedi provisioning failed", {
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization tedi provisioning is incomplete. Please retry creation.",
		);
	}

	await installDefaultWorkApps(db, org.id, { kind: "user", id: userId });
	return mapOrgToContract(org);
}
