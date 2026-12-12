import { withIdentityRoutingSnapshot } from "@tedix/db/identity-routing-cache";
import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import { createContext } from "./context";
import { authenticateUserJwt } from "./orpc-authentication";
import { userHoldsPermission } from "./orpc-authorization";

/**
 * Authenticate a human recipient opening a governed OS Gadget/workspace share.
 *
 * Share secrets narrow presentation and runtime access; they never manufacture
 * tenant membership or bypass the canonical OS permission model. This helper is
 * deliberately user-JWT-only because the shared page executes widgets through
 * that recipient's own browser session. Public output revisions bypass this
 * boundary; source-derived revisions require it and recheck every recorded
 * tenant connection.
 */
export async function authorizeOsShareRecipient(
	request: Request,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		role: "viewer" | "use" | "edit" | "build";
		accessEnvelope?: OsDerivedAccessEnvelope;
	},
): Promise<boolean> {
	const context = createContext(request, env);
	try {
		await withIdentityRoutingSnapshot(context.db, () =>
			authenticateUserJwt(context),
		);
	} catch {
		return false;
	}
	if (
		context.authType !== "user" ||
		context.organizationId !== input.organizationId
	) {
		return false;
	}
	const permissions =
		input.role === "build"
			? (["os:author", "settings:manage"] as const)
			: (["os:read", "settings:manage"] as const);
	if (
		!permissions.some((permission) => userHoldsPermission(context, permission))
	)
		return false;
	// Gadget and workspace shares have no derived-output envelope. Their
	// existing recipient boundary is the authenticated tenant permission check
	// above. Output callers parse and require an envelope before reaching here.
	if (!input.accessEnvelope) return true;
	const { authorizeDerivedOutputSources } =
		await import("../services/os-derived-resource-access");
	return authorizeDerivedOutputSources(context, {
		organizationId: input.organizationId,
		accessEnvelope: input.accessEnvelope,
	});
}

/**
 * Who is opening a governed OS share, from their own session JWT: the
 * identity an `invited` link checks against its invite list. Identity only —
 * no membership, permission or tenant check — because an invitee may belong
 * to another organization or to none. Null when the request carries no valid
 * user credential.
 */
export async function identifyOsShareRecipient(
	request: Request,
	env: CloudflareEnv,
): Promise<{ userId: string; email: string | null } | null> {
	const context = createContext(request, env);
	try {
		await withIdentityRoutingSnapshot(context.db, () =>
			authenticateUserJwt(context),
		);
	} catch {
		return null;
	}
	if (context.authType !== "user" || !context.user?.sub) return null;
	return {
		userId: context.user.sub,
		email: typeof context.user.email === "string" ? context.user.email : null,
	};
}

/**
 * Whether the person opening a governed OS share may manage its links on the
 * shared page (the Share dialog): an `os:author`, `os:admin` or
 * `settings:manage` member of the link's organization. Identity and
 * membership only — it authorizes nothing by itself; the dialog's own calls
 * stay guarded by their procedures.
 */
export async function osShareCallerMayManage(
	request: Request,
	env: CloudflareEnv,
	organizationId: string,
): Promise<boolean> {
	const context = createContext(request, env);
	try {
		await withIdentityRoutingSnapshot(context.db, () =>
			authenticateUserJwt(context),
		);
	} catch {
		return false;
	}
	if (context.authType !== "user" || context.organizationId !== organizationId)
		return false;
	return (["os:author", "os:admin", "settings:manage"] as const).some(
		(permission) => userHoldsPermission(context, permission),
	);
}

/**
 * Revalidate source access for the existing authenticated output-export route.
 * That route historically required a user JWT plus organization membership,
 * but not an OS role; keep that contract distinct from governed share roles.
 */
export async function authorizeOsOutputExportRecipient(
	request: Request,
	env: CloudflareEnv,
	input: {
		organizationId: string;
		accessEnvelope: OsDerivedAccessEnvelope;
	},
): Promise<boolean> {
	const context = createContext(request, env);
	try {
		await withIdentityRoutingSnapshot(context.db, () =>
			authenticateUserJwt(context),
		);
	} catch {
		return false;
	}
	if (
		context.authType !== "user" ||
		context.organizationId !== input.organizationId
	) {
		return false;
	}
	const { authorizeDerivedOutputSources } =
		await import("../services/os-derived-resource-access");
	return authorizeDerivedOutputSources(context, input);
}
