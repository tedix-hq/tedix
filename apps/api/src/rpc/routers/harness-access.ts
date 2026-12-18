import { kernelHarnessSubjectId } from "@tedix/db/queries/harness-version/subjects";
import { getHarnessVersionById } from "../../services/harness-persistence";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireTediAccess, type TediAccessPolicy } from "../tedi-access";

/**
 * A tedi JWT reaches only its own ledger; org-scoped scorers reach their
 * organization's tedis; platform principals record cross-org scorer evidence.
 */
export const HARNESS_TEDI_ACCESS: TediAccessPolicy = {
	scope: "principal",
	tediIdentity: "exclusive",
	platformAuthority: "platform-principal",
};

export function harnessVersionBelongsToTedi(
	tedi: { id: string; organizationId: string },
	version: { tediId: string; orgId?: string | null },
): boolean {
	return (
		version.tediId === tedi.id &&
		(version.orgId == null || version.orgId === tedi.organizationId)
	);
}

export async function requireHarnessVersionAccess(
	context: BaseContext,
	tediId: string,
	harnessVersionId: string,
) {
	const tedi = await requireTediAccess(context, tediId, HARNESS_TEDI_ACCESS);
	const version = await getHarnessVersionById(context.db, harnessVersionId);
	if (!version) {
		throw createError(ErrorCodes.NOT_FOUND, "Harness version not found");
	}
	if (!harnessVersionBelongsToTedi(tedi, version)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Harness version does not belong to this tedi",
		);
	}
	return { tedi, version };
}

export function canAccessHarnessKernelSubject(
	context: BaseContext,
): { subjectKind: "kernel"; subjectId: string } | null {
	if (!context.organizationId) return null;
	return {
		subjectKind: "kernel",
		subjectId: kernelHarnessSubjectId(context.organizationId),
	};
}

export function requireKernelHarnessSubject(context: BaseContext): {
	subjectKind: "kernel";
	subjectId: string;
} {
	const subject = canAccessHarnessKernelSubject(context);
	if (!subject) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	return subject;
}
