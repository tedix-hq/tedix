/** Launcher bootstrap for the signed-in user's organization. */
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getDescopeManagement } from "../../lib/descope-management";
import { descopeProjectUserIdentity } from "@tedix/auth/external-identity";
import type { JWTPayload } from "@tedix/auth/types";
import { getTenantId, getTenantRoles } from "@tedix/auth/types";
import { coreStoreStats } from "@tedix/db/core-store/scope";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import {
	getMemberByCanonicalUserId,
	hasPendingInvitation,
} from "@tedix/db/queries/member-reads";
import { acceptPendingInvitations } from "@tedix/db/queries/organization-members";
import {
	ensureOrgAndMember,
	ensurePersonalOrg,
} from "@tedix/db/queries/organization-sync";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	resolveBillingSettlementMode,
	resolveInstallationEntitlementGrants,
} from "../../lib/billing-settlement-mode";
import { ensureOrganizationUnifiedGateway } from "../../lib/organization-mcp-gateway";
import { isCredentialFreeLocalDemo } from "../../lib/organization-mcp-gateway-local-demo";
import { autoProvisionFirstTedi } from "../../lib/tedi-provisioning";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	ensurePersonalDescopeTenantMembership,
	isDescopeEmailVerified,
	memberRoleFromTenantRoles,
	normalizeMemberRole,
} from "./organizations-descope-membership";
import {
	authedOrganizationsOs,
	filterGrantableOverrides,
	mapOrgToContract,
} from "./organizations-base";

type StoreStats = Partial<NonNullable<ReturnType<typeof coreStoreStats>>>;

/** Database and identity cache use since `before`. */
function storeUse(before: StoreStats) {
	const now: StoreStats = coreStoreStats() ?? {};
	const since = (
		key: "statementMs" | "calls" | "cacheMs" | "cacheReads" | "cacheMisses",
	) => (now[key] ?? 0) - (before[key] ?? 0);
	return {
		DbMs: since("statementMs"),
		DbCalls: since("calls"),
		CacheMs: since("cacheMs"),
		CacheReads: since("cacheReads"),
		CacheMisses: since("cacheMisses"),
	};
}

/** Durations of one bootstrap in ms, for its log line; never account data. */
class BootstrapTimings {
	private readonly startedAt = Date.now();
	private readonly before = { ...coreStoreStats() };
	private readonly steps: Record<string, number> = {};

	/** `work` starts here, so its share of the database and cache time is its own. */
	async time<T>(step: string, work: () => Promise<T>): Promise<T> {
		const startedAt = Date.now();
		const before = { ...coreStoreStats() };
		try {
			return await work();
		} finally {
			this.steps[`${step}Ms`] = Date.now() - startedAt;
			const shares = Object.entries(storeUse(before));
			for (const [name, value] of shares)
				if (value) this.steps[`${step}${name}`] = value;
		}
	}

	log(): void {
		const { DbMs: databaseMs, DbCalls: databaseCalls } = storeUse(this.before);
		console.info({
			event: "organization_bootstrap",
			totalMs: Date.now() - this.startedAt,
			databaseMs,
			databaseCalls,
			...this.steps,
		});
	}
}

async function ensureBootstrapTediAndGateway(
	db: BaseContext["db"],
	env: CloudflareEnv,
	organization: { id: string; name: string; slug: string },
	userName: JWTPayload["name"],
	userId: string,
): Promise<void> {
	// Every workspace starts with one accountable worker. Keep this synchronous:
	// Home delegation, approved writes, and unified-gateway assignment all rely
	// on the default tedi being visible in the same launcher request cycle.
	let defaultTediCreated = false;
	try {
		defaultTediCreated = Boolean(
			await autoProvisionFirstTedi(db, env, organization.id, userName, userId),
		);
	} catch (error) {
		console.error("[Organizations] Default tedi provisioning failed", {
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace tedi provisioning is incomplete. Please retry sign-in.",
		);
	}

	// Assign the first tedi to the organization's unified gateway before OS is
	// enabled — the aggregator is the worker's Work bridge, not an OS feature.
	// ensureOrganizationUnifiedGateway only marks a gateway ready after the
	// assignment and AIH client sync succeed, so "no ready gateway" is also
	// the retry signal for a partial previous attempt. Re-running it when this
	// request created the missing tedi repairs organizations whose gateway was
	// finalized before the default-tedi invariant existed. Skipping the
	// reconcile when a ready gateway already exists keeps ordinary launcher
	// reads cheap.
	const existingGateway = (
		await getOrganizationAggregatorGateways(db, [organization.id])
	).get(organization.id);
	// The sample seed creates an address for chat before projecting tools.
	const localGateway =
		existingGateway && isCredentialFreeLocalDemo(env)
			? await getAppBySlugForOrg(db, existingGateway.slug, organization.id)
			: undefined;
	const localNeedsTools =
		localGateway != null &&
		getAppMetadataJson(localGateway)?.mcpConfig?.provisioningStatus !== "ready";
	if (!existingGateway || defaultTediCreated || localNeedsTools) {
		try {
			await ensureOrganizationUnifiedGateway(db, env, {
				organizationId: organization.id,
				organizationName: organization.name,
				organizationSlug: organization.slug,
				gatewaySlug: existingGateway?.slug,
			});
		} catch (error) {
			console.error("[Organizations] Default tedi gateway assignment failed", {
				exception: safeExceptionTopology(error),
			});
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Workspace gateway assignment is incomplete. Please retry sign-in.",
			);
		}
	}
}

/**
 * Contract-based getMyOrganization procedure implementation
 * User-authenticated endpoint that ensures organization and member exist.
 * Used by the Tedix OS launcher bootstrap instead of syncFromDescope (no
 * service token needed).
 */
export const getMyOrganizationContract = authedOrganizationsOs.getMyOrganization
	// Any signed-in human may bootstrap their own organization. The handler
	// below rejects machine principals because they have no `user.sub`.
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler binds organization bootstrap authority to the authenticated human subject.",
			},
			"apps:read",
		),
	)
	.handler(async ({ context }) => {
		const { db, user } = context as BaseContext & { user?: JWTPayload };

		if (context.oidcScopes !== undefined) {
			if (!context.organizationId || !context.userId)
				throw createError(ErrorCodes.FORBIDDEN, "OIDC organization required");
			const organization = await getOrganizationById(
				db,
				context.organizationId,
			);
			const member = await getMemberByCanonicalUserId(
				db,
				context.organizationId,
				context.userId,
			);
			if (!organization || member?.status !== "active")
				throw createError(ErrorCodes.FORBIDDEN, "Active membership required");
			return {
				organization: mapOrgToContract(organization),
				member: {
					...member,
					role: normalizeMemberRole(member.role),
					customPermissions: filterGrantableOverrides(member.customPermissions),
				},
				created: { organization: false, member: false },
			};
		}

		// Require user JWT with Descope claims
		if (!user?.sub) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"User authentication required",
			);
		}

		if (!user.email) {
			throw createError(ErrorCodes.BAD_REQUEST, "Email claim missing from JWT");
		}

		const timings = new BootstrapTimings();
		const { sub: subject, email } = user;
		const tenantId = getTenantId(user);
		// A Connect (agentic app) token names the same human by an app issuer;
		// bind under the project issuer like every other login, or the lookup
		// misses and the bootstrap collides with the existing user's email.
		const identityIssuer = descopeProjectUserIdentity(user, {
			projectId: context.env.DESCOPE_PROJECT_ID,
			baseUrl: context.env.DESCOPE_BASE_URL,
		}).issuer;

		// Ensure personal org exists for this user (bootstrap for new users,
		// idempotent for returning users)
		const personalResult = await timings.time("personalOrganization", () =>
			ensurePersonalOrg(
				db,
				subject,
				user.name ?? undefined,
				email,
				identityIssuer,
				{
					settlementMode: resolveBillingSettlementMode(context.env),
					runtimeEntitlementGrants: resolveInstallationEntitlementGrants(
						context.env,
					),
				},
			),
		);

		// Someone invited by email can sign in without the invitation link. The
		// session often names no organization then, so match every invitation.
		const userId = personalResult.member.userId;
		if (
			userId &&
			(await hasPendingInvitation(db, email)) &&
			(await timings.time("providerEmailCheck", () =>
				isDescopeEmailVerified(context.env, subject, email),
			))
		) {
			await acceptPendingInvitations(db, {
				userId,
				email,
				name: user.name,
			});
		}

		// If user has a tenant claim, sync org/member from the Descope tenant.
		// Otherwise, fall back to the personal org (new user bootstrap).
		let orgResult: {
			organization: typeof personalResult.organization;
			member: typeof personalResult.member;
		};
		let createdFlags = { organization: false, member: false };

		if (tenantId) {
			// Resolve the real Descope tenant name so a freshly-synced org gets a
			// meaningful name instead of one derived from the email domain (the
			// "Tedix" default-name drift class). Mirrors the syncFromDescope path.
			let tenantName: string | null = null;
			const mgmt = getDescopeManagement(context.env);
			if (mgmt) {
				try {
					const loaded = await timings.time("providerTenantName", () =>
						mgmt.management.tenant.load(tenantId),
					);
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

			// Standard flow: user belongs to a Descope tenant, sync to D1
			const syncResult = await timings.time("organization", () =>
				ensureOrgAndMember(db, {
					settlementMode: resolveBillingSettlementMode(context.env),
					runtimeEntitlementGrants: resolveInstallationEntitlementGrants(
						context.env,
					),
					descopeTenantId: tenantId,
					identityIssuer,
					descopeUserId: subject,
					email,
					name: user.name ?? undefined,
					organizationName: tenantName ?? undefined,
					// First member is owner, others default to member
					role: memberRoleFromTenantRoles(getTenantRoles(user)),
				}),
			);
			orgResult = syncResult;
			createdFlags = syncResult.created;
		} else {
			// No tenant claim — new user, use personal org as primary
			orgResult = personalResult;
			createdFlags = {
				organization: personalResult.created,
				member: personalResult.created,
			};
		}

		// Always ensure the personal Descope tenant exists and the user is a
		// tenant member. This repairs partial D1-first signup attempts as well as
		// provisioning a brand-new identity.
		// This is idempotent — safe to run on every call, not just creation.
		// Fixes cases where D1 org exists but Descope tenant/association was lost
		// (e.g., initial signup failed due to CORS, network error, etc.)
		{
			const mgmt = getDescopeManagement(context.env);
			if (mgmt) {
				const personalTenantId = `personal_${subject}`;
				const personalName = user.name
					? `${user.name}'s organization`
					: "Personal organization";

				try {
					await timings.time("providerMembership", () =>
						ensurePersonalDescopeTenantMembership(mgmt, {
							fallbackLoginId: email,
							name: personalName,
							tenantId: personalTenantId,
							userId: subject,
						}),
					);
				} catch (error) {
					console.error(
						"[Organizations] Personal Descope membership provisioning failed",
						{ exception: safeExceptionTopology(error) },
					);
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						"Personal workspace identity provisioning is incomplete. Please retry sign-in.",
					);
				}
			}
		}

		await timings.time("tediAndGateway", () =>
			ensureBootstrapTediAndGateway(
				db,
				context.env,
				orgResult.organization,
				user.name,
				subject,
			),
		);
		timings.log();

		return {
			organization: {
				id: orgResult.organization.id,
				name: orgResult.organization.name,
				slug: orgResult.organization.slug,
				type: (orgResult.organization.type ?? "organization") as
					| "personal"
					| "organization",
				descopeTenantId: orgResult.organization.descopeTenantId,
				logoUrl: orgResult.organization.logoUrl,
				description: orgResult.organization.description,
				appsCount: orgResult.organization.appsCount ?? null,
				features: orgResult.organization.features ?? null,
				metadata: orgResult.organization.metadata ?? null,
				createdAt: orgResult.organization.createdAt,
				updatedAt: orgResult.organization.updatedAt,
			},
			member: {
				id: orgResult.member.id,
				organizationId: orgResult.member.organizationId,
				descopeUserId: orgResult.member.descopeUserId,
				email: orgResult.member.email,
				name: orgResult.member.name,
				avatarUrl: orgResult.member.avatarUrl,
				role: normalizeMemberRole(orgResult.member.role),
				customPermissions: filterGrantableOverrides(
					orgResult.member.customPermissions,
				),
				status: orgResult.member.status,
				invitedAt: orgResult.member.invitedAt,
				invitedBy: orgResult.member.invitedBy,
				inviteAcceptedAt: orgResult.member.inviteAcceptedAt,
				lastActiveAt: orgResult.member.lastActiveAt,
				createdAt: orgResult.member.createdAt,
				updatedAt: orgResult.member.updatedAt,
			},
			created: createdFlags,
		};
	});
