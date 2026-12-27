import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { getDescopeManagement } from "../../lib/descope-management";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";

export type TedixMemberRole = "owner" | "admin" | "member" | "viewer";

const DESCOPE_TENANT_ADMIN_ROLE = "admin";
const DESCOPE_TENANT_ADMIN_ROLES = new Set([
	"Admin",
	DESCOPE_TENANT_ADMIN_ROLE,
]);
const DESCOPE_NEW_TENANT_ASSOCIATION_RETRY_DELAYS_MS = [
	250, 750, 1_500,
] as const;

type DescopeSdkError = {
	errorCode?: string;
	errorDescription?: string;
};

export function normalizeMemberRole(role: unknown): TedixMemberRole {
	if (
		role === "owner" ||
		role === "admin" ||
		role === "member" ||
		role === "viewer"
	) {
		return role;
	}
	if (typeof role === "string" && DESCOPE_TENANT_ADMIN_ROLES.has(role)) {
		return "admin";
	}
	return "member";
}

export function memberRoleFromTenantRoles(
	roles: readonly string[] | undefined,
): TedixMemberRole | undefined {
	if (!roles?.length) return undefined;

	for (const preferred of ["owner", "admin"] as const) {
		if (roles.includes(preferred)) return preferred;
	}

	if (roles.some((role) => DESCOPE_TENANT_ADMIN_ROLES.has(role))) {
		return "admin";
	}
	for (const fallback of ["member", "viewer"] as const) {
		if (roles.includes(fallback)) return fallback;
	}
	return undefined;
}

export function descopeTenantRolesForMemberRole(
	role: TedixMemberRole,
): string[] {
	if (role === "owner" || role === "admin") {
		return [role, DESCOPE_TENANT_ADMIN_ROLE];
	}
	return [role];
}

/**
 * Whether Descope has verified this address for this user. An installation
 * without a management key has only the token's email claim, which invitation
 * links trust as well. A failed read is a "no": the next sign-in asks again.
 */
export async function isDescopeEmailVerified(
	env: CloudflareEnv,
	userId: string,
	email: string,
): Promise<boolean> {
	const mgmt = getDescopeManagement(env);
	if (!mgmt) return true;
	try {
		const { ok, data } = await mgmt.management.user.loadByUserId(userId);
		return (
			ok &&
			data?.verifiedEmail === true &&
			data.email?.trim().toLowerCase() === email.trim().toLowerCase()
		);
	} catch (error) {
		console.warn(
			"[Organizations] Failed to check the invited email in Descope",
			{ exception: safeExceptionTopology(error) },
		);
		return false;
	}
}

function isAlreadyPresentDescopeError(
	error: DescopeSdkError | null | undefined,
): boolean {
	return (
		error?.errorCode === "E023002" ||
		/already (exist|associat|member|assign|part of)/i.test(
			error?.errorDescription ?? "",
		)
	);
}

const DESCOPE_DUPLICATE_TENANT_ERROR_CODE = "E073307";

function isDuplicateTenantError(
	error: DescopeSdkError | null | undefined,
): boolean {
	return error?.errorCode === DESCOPE_DUPLICATE_TENANT_ERROR_CODE;
}

/**
 * A provider display name no other tenant holds. The suffix comes from the
 * tenant rather than its owner, so one person can own two organizations with
 * the same taken name.
 */
function uniqueTenantName(name: string, tenantId: string): string {
	return `${name} ${tenantId.slice(-8)}`;
}

/**
 * Create a tenant by ID. Descope reports a duplicate tenant ID and a duplicate
 * tenant name as the same E073307, and tenant names are unique per project, so
 * names like "Personal organization" or "Acme" collide across users.
 * Distinguish the two by reloading: an ID conflict means a concurrent request
 * won the create; a name conflict is retried once with a tenant-unique suffix.
 * Returns whether this call created the tenant.
 */
export async function createDescopeTenantById(
	mgmt: NonNullable<ReturnType<typeof getDescopeManagement>>,
	input: { name: string; tenantId: string },
): Promise<boolean> {
	const { tenantId } = input;
	const created = await mgmt.management.tenant.createWithId(
		tenantId,
		input.name,
		[],
	);
	if (created.ok) return true;
	if ((await mgmt.management.tenant.load(tenantId)).ok) return false;
	if (!isDuplicateTenantError(created.error))
		throw descopeFailure("Failed to create Descope tenant", created.error);
	const renamed = await mgmt.management.tenant.createWithId(
		tenantId,
		uniqueTenantName(input.name, tenantId),
		[],
	);
	if (renamed.ok) return true;
	// A concurrent request may have won the create with the same suffix.
	if ((await mgmt.management.tenant.load(tenantId)).ok) return false;
	throw descopeFailure("Failed to create Descope tenant", renamed.error);
}

/** Rename a tenant, keeping its provider name unique when the name is taken. */
export async function renameDescopeTenant(
	mgmt: NonNullable<ReturnType<typeof getDescopeManagement>>,
	input: { name: string; tenantId: string },
): Promise<void> {
	const { tenantId } = input;
	let renamed = await mgmt.management.tenant.patchTenant(tenantId, {
		name: input.name,
	});
	if (!renamed.ok && isDuplicateTenantError(renamed.error))
		renamed = await mgmt.management.tenant.patchTenant(tenantId, {
			name: uniqueTenantName(input.name, tenantId),
		});
	if (!renamed.ok)
		throw descopeFailure("Failed to rename Descope tenant", renamed.error);
}

function isNewTenantPropagationError(
	error: DescopeSdkError | null | undefined,
): boolean {
	return error?.errorCode === "E112201";
}

/** Associate a user, waiting while a tenant made moments ago propagates. */
async function addUserToTenant(
	mgmt: NonNullable<ReturnType<typeof getDescopeManagement>>,
	input: { loginId: string; tenantId: string; createdTenant: boolean },
) {
	const { loginId, tenantId } = input;
	let association = await mgmt.management.user.addTenant(loginId, tenantId);
	if (!input.createdTenant) return association;
	for (const delayMs of DESCOPE_NEW_TENANT_ASSOCIATION_RETRY_DELAYS_MS) {
		if (association.ok || !isNewTenantPropagationError(association.error))
			break;
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		association = await mgmt.management.user.addTenant(loginId, tenantId);
	}
	return association;
}

function descopeFailure(operation: string, error?: DescopeSdkError | null) {
	return new Error(
		`${operation}: ${error?.errorCode ?? "unknown"} ${error?.errorDescription ?? "unknown error"}`,
	);
}

export function hasDescopeOwnerRoles(roles?: readonly string[]): boolean {
	return roles?.includes("owner") === true && roles.includes("admin");
}

/** Reconcile the creator's association and roles using Descope's login ID. */
export async function ensureDescopeOwnerRoles(
	mgmt: NonNullable<ReturnType<typeof getDescopeManagement>>,
	input: {
		tenantId: string;
		loginId: string;
		userId: string;
		isAlreadyAssociated: boolean;
		createdTenant: boolean;
	},
): Promise<void> {
	const roles = descopeTenantRolesForMemberRole("owner");
	if (!input.isAlreadyAssociated) {
		const association = await addUserToTenant(mgmt, input);
		if (!association.ok && !isAlreadyPresentDescopeError(association.error))
			throw descopeFailure(
				"Failed to associate organization creator",
				association.error,
			);
	}
	const assigned = await mgmt.management.user.addTenantRoles(
		input.loginId,
		input.tenantId,
		roles,
	);
	if (!assigned.ok) {
		const user = await mgmt.management.user.loadByUserId(input.userId);
		const membership = user.data?.userTenants?.find(
			(entry) => entry.tenantId === input.tenantId,
		);
		if (
			user.ok &&
			user.data?.userId === input.userId &&
			hasDescopeOwnerRoles(membership?.roleNames)
		)
			return;
		throw descopeFailure(
			"Failed to assign organization creator roles",
			assigned.error,
		);
	}
}

/** Reconcile the identity-plane half of a personal workspace. */
export async function ensurePersonalDescopeTenantMembership(
	mgmt: NonNullable<ReturnType<typeof getDescopeManagement>>,
	input: {
		fallbackLoginId: string;
		name: string;
		tenantId: string;
		userId: string;
	},
): Promise<void> {
	const existingTenant = await mgmt.management.tenant.load(input.tenantId);
	const createdTenant = existingTenant.ok
		? false
		: await createDescopeTenantById(mgmt, input);

	const loadedUser = await mgmt.management.user.loadByUserId(input.userId);
	if (!loadedUser.ok) {
		throw descopeFailure(
			"Failed to load personal Descope user",
			loadedUser.error,
		);
	}
	const loginId = loadedUser.data?.loginIds?.[0] ?? input.fallbackLoginId;
	if (!loginId)
		throw baseErrorConstructors.BAD_GATEWAY({
			message: "Personal Descope user has no login ID",
		});

	const requiredOwnerRoles = descopeTenantRolesForMemberRole("owner");
	const alreadyProvisioned =
		!createdTenant &&
		(loadedUser.data?.userTenants ?? []).some(
			(membership) =>
				membership.tenantId === input.tenantId &&
				requiredOwnerRoles.every((role) =>
					(membership.roleNames ?? []).includes(role),
				),
		);
	if (alreadyProvisioned) return;

	const tenantMembership = await addUserToTenant(mgmt, {
		loginId,
		tenantId: input.tenantId,
		createdTenant,
	});
	if (
		!tenantMembership.ok &&
		!isAlreadyPresentDescopeError(tenantMembership.error)
	) {
		throw descopeFailure(
			"Failed to associate personal Descope tenant",
			tenantMembership.error,
		);
	}

	const tenantRoles = await mgmt.management.user.addTenantRoles(
		loginId,
		input.tenantId,
		descopeTenantRolesForMemberRole("owner"),
	);
	if (!tenantRoles.ok && !isAlreadyPresentDescopeError(tenantRoles.error)) {
		throw descopeFailure(
			"Failed to assign personal Descope tenant roles",
			tenantRoles.error,
		);
	}
}
