import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import { ORPCError } from "@orpc/server";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { createContext } from "./context";
import { authenticateUserJwt } from "./orpc-authentication";
import { hasRequiredScope, userHoldsPermission } from "./orpc-authorization";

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
		await authenticateUserJwt(context);
	} catch {
		return false;
	}
	if (
		context.authType !== "user" ||
		context.organizationId !== input.organizationId
	) {
		return false;
	}
	const permission = input.role === "build" ? "os:author" : "os:read";
	if (!userHoldsPermission(context, permission)) return false;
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
		await authenticateUserJwt(context);
	} catch {
		return null;
	}
	if (context.authType !== "user" || !context.user?.sub) return null;
	return {
		userId: context.user.sub,
		email: typeof context.user.email === "string" ? context.user.email : null,
	};
}

/** Check normal signed-in file access without granting any share permissions. */
export async function osShareCallerFileAccess(
	request: Request,
	env: CloudflareEnv,
	link: Pick<OsShareLinkRow, "organizationId" | "resourceId">,
) {
	const context = createContext(request, env);
	try {
		await authenticateUserJwt(context);
	} catch {
		return null;
	}
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.organizationId !== link.organizationId ||
		!userHoldsPermission(context, "os:read") ||
		!hasRequiredScope(context, "apps:read")
	)
		return null;
	const { requireSharedOutput } = await import("./routers/workspace-guards");
	try {
		const output = await requireSharedOutput(
			context,
			link.resourceId,
			"comment",
			"outputs.read",
		);
		return {
			status: output.status,
			isCreator:
				output.createdByKind === "user" &&
				output.createdById === context.user.sub,
		};
	} catch (error) {
		if (error instanceof ORPCError) return null;
		throw error;
	}
}

/**
 * Whether the person opening a governed OS share may manage its links on the
 * shared page (the Share dialog): an `os:author` or `os:admin`
 * member of the link's organization who can open the shared item where it
 * lives. It authorizes nothing by itself; the dialog's own calls stay guarded
 * by their procedures.
 */
export async function osShareCallerMayManage(
	request: Request,
	env: CloudflareEnv,
	link: Pick<
		OsShareLinkRow,
		"organizationId" | "resourceType" | "resourceId" | "folderPath"
	>,
): Promise<boolean> {
	const context = createContext(request, env);
	try {
		await authenticateUserJwt(context);
	} catch {
		return false;
	}
	if (
		context.authType !== "user" ||
		context.organizationId !== link.organizationId
	)
		return false;
	if (
		!(["os:author", "os:admin"] as const).some((permission) =>
			userHoldsPermission(context, permission),
		)
	)
		return false;
	if (link.resourceType === "chat") return true;
	if (link.resourceType === "selection") return false;
	// A recipient outside the item's private workspace would only see the
	// dialog fail.
	const { requireResource } = await import("./routers/share-link-guards");
	return requireResource(
		context,
		link.resourceType,
		link.resourceId,
		link.folderPath,
	).then(
		() => true,
		(error: unknown) => {
			if (error instanceof ORPCError) return false;
			throw error;
		},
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
		commentOutputId?: string;
	},
): Promise<boolean> {
	const context = createContext(request, env);
	try {
		await authenticateUserJwt(context);
	} catch {
		return false;
	}
	if (
		context.authType !== "user" ||
		context.organizationId !== input.organizationId
	) {
		return false;
	}
	if (input.commentOutputId) {
		if (
			!userHoldsPermission(context, "os:read") ||
			!hasRequiredScope(context, "apps:read")
		)
			return false;
		const { requireReadableOutput } =
			await import("./routers/os-output-comments");
		try {
			await requireReadableOutput(context, input.commentOutputId);
		} catch (error) {
			if (error instanceof ORPCError) return false;
			throw error;
		}
	}
	const { authorizeDerivedOutputSources } =
		await import("../services/os-derived-resource-access");
	return authorizeDerivedOutputSources(context, input);
}
