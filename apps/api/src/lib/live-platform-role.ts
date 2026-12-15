import { getManagementClient } from "@tedix/auth/client";
import type { BaseContext } from "../rpc/orpc";

/**
 * Descope session JWTs carry no project-level roles, so a Tedix OS session of
 * the platform admin was never a platform principal. The Descope user record
 * is the same source the consent screen and MCP grant check read.
 */
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_LIMIT = 500;
const LOOKUP_ATTEMPT = { timeoutMs: 700, minAttemptMs: 500 } as const;
const LOOKUP_BUDGET_MS = 1_500;

const cache = new Map<string, { platformAdmin: boolean; at: number }>();

async function holdsPlatformAdminRole(
	env: BaseContext["env"],
	descopeUserId: string,
): Promise<boolean> {
	const hit = cache.get(descopeUserId);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.platformAdmin;
	const user = await getManagementClient(
		{
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		},
		{
			deadline: Date.now() + LOOKUP_BUDGET_MS,
			idempotent: true,
			...LOOKUP_ATTEMPT,
		},
	).management.user.loadByUserId(descopeUserId);
	if (!user.ok || !user.data) throw new Error("Descope user lookup failed");
	const platformAdmin =
		user.data.roleNames?.includes("platform-admin") === true;
	cache.delete(descopeUserId);
	cache.set(descopeUserId, { platformAdmin, at: Date.now() });
	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	return platformAdmin;
}

/**
 * Add the project-level `platform-admin` role to an organization owner's or
 * admin's Descope session when their Descope user holds it. Only owners and
 * admins are looked up, so ordinary members cost no provider call; a failed
 * lookup grants nothing.
 */
export async function applyLivePlatformAdminRole(
	context: BaseContext,
): Promise<void> {
	const user = context.user;
	if (
		context.authType !== "user" ||
		!user?.sub ||
		context.browserAgentSeat ||
		context.oidcScopes !== undefined ||
		(context.userRole !== "owner" && context.userRole !== "admin") ||
		!context.env.DESCOPE_MANAGEMENT_KEY ||
		(Array.isArray(user.roles) && user.roles.includes("platform-admin"))
	)
		return;
	try {
		if (!(await holdsPlatformAdminRole(context.env, user.sub))) return;
	} catch (error) {
		console.warn("[Auth] Platform role lookup failed", {
			exception: error instanceof Error ? error.name : typeof error,
		});
		return;
	}
	context.user = {
		...user,
		roles: [...(Array.isArray(user.roles) ? user.roles : []), "platform-admin"],
	};
}
