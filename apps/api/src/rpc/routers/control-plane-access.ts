import { isPlatformPrincipal } from "@tedix/auth/types";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { requireOrganizationAccess, requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

/**
 * Authorize a mutation (update/delete) on a control-plane record. A tenant admin
 * may only mutate an `organization`-scoped record owned by their OWN org;
 * `system` records (organizationId === null, shared platform-wide) and other
 * orgs' records are platform-only. Returns NOT_FOUND (not FORBIDDEN) for
 * out-of-boundary ids so the existence of cross-org/system records isn't leaked.
 */
export function assertOwnedControlPlaneRecord(
	context: BaseContext,
	record: { scope: string; organizationId: string | null } | null | undefined,
	notFoundMessage: string,
): void {
	if (!record) {
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	}
	if (isPlatformPrincipal(context)) return;
	if (
		record.scope === "system" ||
		record.organizationId !== context.organizationId
	) {
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	}
}

/**
 * Authorize a READ of a control-plane record by id. Read visibility is wider
 * than mutation visibility and must mirror exactly what the corresponding
 * `list*` query returns for this caller: the org's own records plus `system`
 * records, which are shared platform-wide and assignable by every org. That is
 * why this cannot reuse {@link assertOwnedControlPlaneRecord} — that guard
 * rejects `system` records, which is right for a mutation and wrong for a read.
 *
 * Without this the get-by-id handlers only asserted that the CALLER had an org,
 * never that the RECORD belonged to it, so any authenticated tenant could read
 * any other tenant's runtime profile, policy pack, or workspace template set by
 * id — while the update/delete siblings were correctly guarded. NOT_FOUND
 * rather than FORBIDDEN, so the existence of another org's record isn't leaked.
 */
export function assertReadableControlPlaneRecord<
	T extends { scope: string; organizationId: string | null },
>(
	context: BaseContext,
	record: T | null | undefined,
	notFoundMessage: string,
): asserts record is T {
	if (!record) {
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	}
	if (isPlatformPrincipal(context)) return;
	if (record.scope === "system") return;
	if (record.organizationId !== context.organizationId) {
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	}
}

/**
 * The organization a list reads. A caller reads its own; naming another one is
 * refused unless the caller is a platform principal, so a request field can
 * never widen an organization credential.
 */
export function listOrganizationId(
	context: BaseContext,
	requested: string | undefined,
): string {
	return requested
		? requireOrganizationAccess(context, requested)
		: requireOrgId(context);
}

/**
 * Coerce a caller-supplied create scope: only platform principals may mint
 * `system`-scoped records (which surface to and are assignable by every org).
 */
export function resolveCreateScope(
	context: BaseContext,
	requested: string | undefined,
): "system" | "organization" {
	if (requested === "system" && !isPlatformPrincipal(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only platform administrators can create system-scoped records.",
		);
	}
	return requested === "system" ? "system" : "organization";
}

export async function assertOwnedTedi(
	context: BaseContext,
	tediId: string,
): Promise<string> {
	const organizationId = requireOrgId(context);
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	return organizationId;
}
