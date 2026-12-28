import {
	getMemberByUserId,
	getMemberByCanonicalUserId,
} from "@tedix/db/queries/member-reads";
import { getOsShareGrantApprover } from "@tedix/db/queries/os-shares";
import { workspaceSkillCollaboration } from "./workspace-skill-collaboration";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	isAppRuntimeManifest,
	appRuntimePermission,
} from "@tedix/api-contract/utils/app-runtime";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	hasTedisReadAuthorization,
	hasRequiredScope,
} from "../rpc/orpc-authorization";

export interface GuestSkillReadScope {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	shareLinkId: string;
}

export async function approvedGuestSkillRead(
	db: DbQueryClient,
	scope: GuestSkillReadScope,
	slot: string,
	resources?: readonly OsWorkspaceResourceRow[],
) {
	const grant = await workspaceSkillCollaboration({
		operation: "getShareGrant",
		params: { ...scope, slot },
	});
	if (!grant) return null;
	// The stored revision records what the owner approved. Code edits may keep
	// that approval only when both revisions grant exactly the same skill read.
	const revisionIds = [...new Set([grant.revisionId, scope.revisionId])];
	const [revisions, member, bound] = await Promise.all([
		Promise.all(
			revisionIds.map((revisionId) =>
				getOsGadgetRevision(db, {
					organizationId: scope.organizationId,
					revisionId,
				}),
			),
		),
		getOsShareGrantApprover(db, scope.organizationId, grant.approvedByUserId),
		resources ??
			listOsWorkspaceResources(db, {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				status: "active",
				slots: [slot],
				limit: 1,
			}),
	]);
	for (const revision of revisions) {
		if (!revision || revision.gadgetId !== scope.gadgetId) return null;
		try {
			const manifest = OsGadgetManifestSchema.parse(
				JSON.parse(revision.manifest),
			);
			const slotGrant = manifest.resourceGrants?.find((g) => g.slot === slot);
			if (
				!isAppRuntimeManifest(manifest) ||
				!slotGrant ||
				slotGrant.operations.length !== 1 ||
				slotGrant.operations[0] !== "skills.read"
			)
				return null;
		} catch {
			return null;
		}
	}
	if (
		!member ||
		member.kind !== "human" ||
		member.status !== "active" ||
		!["owner", "admin"].includes(member.role)
	)
		return null;
	const resource = bound.find(
		(row) => row.id === grant.resourceId && row.slot === slot,
	);
	if (
		!resource ||
		resource.status !== "active" ||
		resource.organizationId !== scope.organizationId ||
		resource.workspaceId !== scope.workspaceId ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "skill" ||
		resource.providerResourceId !== grant.providerResourceId
	)
		return null;
	return { grant, member, resource };
}

/** Only an active human owner/admin can approve an exact existing read grant. */
export async function prepareGuestSkillReadGrants(
	context: BaseContext,
	link: OsShareLinkRow,
	slots: readonly string[],
) {
	const member =
		context.authType === "user" && context.user?.sub
			? context.userId
				? await getMemberByCanonicalUserId(
						context.db,
						link.organizationId,
						context.userId,
					)
				: await getMemberByUserId(
						context.db,
						link.organizationId,
						context.user.sub,
					)
			: null;
	const userId = member?.userId;
	if (
		!userId ||
		!member ||
		member.kind !== "human" ||
		member.status !== "active" ||
		!["owner", "admin"].includes(member.role) ||
		!hasTedisReadAuthorization(context) ||
		!hasRequiredScope(context, "tedis:read")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An organization owner or admin must approve guest research access",
		);
	if (
		link.resourceType !== "gadget" ||
		link.role !== "use" ||
		link.access !== "anyone_with_link" ||
		link.policyMaxRole === "viewer"
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Guest research access requires an anyone-with-link app use link",
		);
	if (
		link.revokedAt ||
		link.disabledAt ||
		(link.expiresAt && Date.parse(link.expiresAt) <= Date.now())
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Guest research access requires an active link",
		);
	const app = await getOsGadget(context.db, {
		organizationId: link.organizationId,
		gadgetId: link.resourceId,
	});
	const revisionId =
		link.revisionMode === "pinned"
			? link.pinnedRevisionId
			: app?.currentRevisionId;
	const revision = revisionId
		? await getOsGadgetRevision(context.db, {
				organizationId: link.organizationId,
				revisionId,
			})
		: null;
	if (
		!app ||
		app.status !== "active" ||
		!revision ||
		revision.gadgetId !== app.id
	)
		throw createError(ErrorCodes.NOT_FOUND, "App revision not found");
	let storedManifest: unknown;
	try {
		storedManifest = JSON.parse(revision.manifest);
	} catch {
		storedManifest = null;
	}
	const parsed = OsGadgetManifestSchema.safeParse(storedManifest);
	if (!parsed.success || !isAppRuntimeManifest(parsed.data))
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This app cannot grant guest research access",
		);
	const manifest = parsed.data;
	const resources = await listOsWorkspaceResources(context.db, {
		organizationId: link.organizationId,
		workspaceId: app.workspaceId,
		status: "active",
		slots: [...slots],
	});
	const grants = slots.map((slot) => {
		const resource = resources.find(
			(row) =>
				row.slot === slot &&
				row.providerId === "tedix" &&
				row.resourceType === "skill",
		);
		const grant = manifest.resourceGrants?.find((g) => g.slot === slot);
		if (
			!resource ||
			!grant ||
			grant.operations.some((op) => op !== "skills.read") ||
			!appRuntimePermission({
				role: "use",
				grants: manifest.resourceGrants ?? [],
				operation: "skills.read",
				slot,
			}).allowed
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Guest research access must name an existing skill read-only slot",
			);
		return {
			id: crypto.randomUUID(),
			organizationId: link.organizationId,
			shareLinkId: link.id,
			workspaceId: app.workspaceId,
			gadgetId: app.id,
			revisionId: revision.id,
			resourceId: resource.id,
			providerResourceId: resource.providerResourceId,
			slot,
			approvedByUserId: userId,
			approvedAt: new Date().toISOString(),
			revokedAt: null,
		};
	});
	return { workspaceId: app.workspaceId, gadgetId: app.id, grants };
}
