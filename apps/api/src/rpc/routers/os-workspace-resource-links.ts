import {
	type OsWorkspaceResource,
	type OsWorkspaceResourceSelection,
	OsWorkspaceResourceSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	isWorkspaceLinkResource,
	isWorkspaceSkillResource,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { LinkWorkspaceConnectionsInputSchema } from "@tedix/api-contract/schemas/workspace-available-connections";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import {
	createConnectionInstance,
	listConnectionInstances,
	recordConnectionGrant,
} from "@tedix/db/queries/connection-instances";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import type { z } from "zod";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import {
	discoverWorkspaceConnections,
	requireConnectionSender,
} from "../../services/workspace-available-connections";
import {
	createOsWorkspaceResource,
	findOsWorkspaceTenantResource,
	restoreOsWorkspaceResource,
} from "../../services/workspace-resource-storage";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { adoptDefaultPersonalConnection } from "./connections/connection-candidates";
import { verifyWorkspaceResourceSelection } from "./os-workspace-resource-selection";
import { requireWorkspace } from "./workspace-guards";
import { queryDb, resolveCreator } from "./workspace-request-context";

function parseJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

export function mapWorkspaceResource(
	row: OsWorkspaceResourceRow,
): OsWorkspaceResource {
	return OsWorkspaceResourceSchema.parse({
		...row,
		requiredScopes: parseJson(row.requiredScopes),
		metadata: parseJson(row.metadata),
	});
}

export async function projectWorkspaceResource(
	context: BaseContext,
	row: OsWorkspaceResourceRow,
	checkedAvailability?: Awaited<
		ReturnType<typeof resolveWorkspaceResourceAvailability>
	>,
): Promise<OsWorkspaceResource> {
	const resource = mapWorkspaceResource(row);
	const availability =
		checkedAvailability ??
		(await resolveWorkspaceResourceAvailability(context, resource));
	return OsWorkspaceResourceSchema.parse({ ...resource, availability });
}

export async function requireWorkspaceResourceConnection(
	context: BaseContext,
	resource: Parameters<typeof resolveWorkspaceResourceAvailability>[1],
) {
	const availability = await resolveWorkspaceResourceAvailability(
		context,
		resource,
	);
	if (availability.status !== "available")
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			availability.reason ?? "The selected connection is unavailable.",
		);
	return availability;
}

/**
 * Attaching an organization resource that was removed from this Workspace
 * restores that reference with the new slot and name instead of failing on
 * the removed row. Returns undefined when nothing removed matches or the
 * slot is taken.
 */
async function restoreRemovedTenantResource(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		selection: OsWorkspaceResourceSelection;
		slot: string | null;
		requiredScopes: string;
		providerAccess: OsWorkspaceResourceRow["providerAccess"];
		now: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	if (
		params.selection.connectionScope !== "tenant" ||
		params.selection.connectionInstanceId
	)
		return undefined;
	const db = queryDb(context);
	const removed = await findOsWorkspaceTenantResource(db, {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
		providerId: params.selection.providerId,
		resourceType: params.selection.resourceType,
		providerResourceId: params.selection.providerResourceId,
	});
	if (removed?.status !== "removed") return undefined;
	try {
		return await restoreOsWorkspaceResource(db, {
			organizationId: params.organizationId,
			workspaceId: params.workspaceId,
			resourceId: removed.id,
			now: params.now,
			replace: {
				slot: params.slot,
				name: params.selection.name,
				metadata: JSON.stringify(params.selection.metadata),
				requiredScopes: params.requiredScopes,
				providerAccess: params.providerAccess,
			},
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) return undefined;
		throw error;
	}
}

export async function createWorkspaceSource(
	context: BaseContext,
	input: {
		workspaceId: string;
		selection: OsWorkspaceResourceSelection;
		slot?: string;
		requireAvailableConnection?: boolean;
	},
) {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const creator = resolveCreator(context);
	if (
		input.selection.providerId === "tedix" &&
		input.selection.resourceType === "file"
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Use requestFileUpload and confirmFileUpload to attach a workspace file",
		);
	if (
		isWorkspaceLinkResource(input.selection) &&
		!isWorkspaceSkillResource(input.selection)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Tedis and connections are linked with the skills that use them: link the skill (schedules link), or run link_os_workspace_factory_skills",
		);
	if (
		isWorkspaceSkillResource(input.selection) &&
		(input.selection.connectionScope !== "tenant" ||
			!(await getSkillEntry(
				context.db,
				input.selection.providerResourceId,
				workspace.organizationId,
			)))
	)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"A scheduled skill link needs the id of a skill in this organization and connectionScope tenant",
		);
	const { requiredScopes, providerAccess, ...binding } =
		await verifyWorkspaceResourceSelection(context, input.selection);
	const availability = input.requireAvailableConnection
		? await requireWorkspaceResourceConnection(context, {
				organizationId: workspace.organizationId,
				providerId: input.selection.providerId,
				connectionScope: input.selection.connectionScope,
				...binding,
				requiredScopes,
				status: "active",
			})
		: undefined;
	const now = new Date().toISOString();
	const restored = await restoreRemovedTenantResource(context, {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
		selection: input.selection,
		slot: input.slot ?? null,
		requiredScopes: JSON.stringify(requiredScopes),
		providerAccess,
		now,
	});
	if (restored)
		return {
			resource: await projectWorkspaceResource(context, restored, availability),
		};
	try {
		const row = await createOsWorkspaceResource(queryDb(context), {
			id: crypto.randomUUID(),
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
			slot: input.slot ?? null,
			providerId: input.selection.providerId,
			connectionScope: input.selection.connectionScope,
			...binding,
			requiredScopes: JSON.stringify(requiredScopes),
			providerAccess,
			resourceType: input.selection.resourceType,
			providerResourceId: input.selection.providerResourceId,
			name: input.selection.name,
			metadata: JSON.stringify(input.selection.metadata),
			status: "active",
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
			updatedAt: now,
			removedAt: null,
		});
		return {
			resource: await projectWorkspaceResource(context, row, availability),
		};
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This provider resource or slot is already attached to the Workspace",
			);
		}
		throw error;
	}
}

/** The only texts a failed link shows; provider and database errors stay in logs. */
const LINK_FAILURE = {
	unavailable: "This account is unavailable. Check Connections and try again.",
	identityChanged: "The account changed while it was being added. Try again.",
	failed: "This account could not be added. Try again later.",
} as const;

class LinkFailure extends Error {}

export async function linkWorkspaceConnections(
	context: BaseContext,
	input: z.infer<typeof LinkWorkspaceConnectionsInputSchema>,
) {
	if (context.authType !== "user" || !context.user?.sub || context.tediId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can add these connections",
		);
	const userId = context.user.sub;
	await requireConnectionSender(context, input.workspaceId, userId);
	const available = await discoverWorkspaceConnections(context);
	const linked = await listOsWorkspaceResources(queryDb(context), {
		organizationId: requireOrgId(context),
		workspaceId: input.workspaceId,
		status: "active",
		limit: 1000,
	});
	// One source per account: the account is its provider, scope, owner and
	// named instance (none for the default account), whatever id chose it.
	const accounts = linked
		.filter((row) => row.resourceType === "account")
		.map((row) => ({
			providerId: row.providerId,
			scope: row.connectionScope,
			owner: row.personalOwnerUserId ?? null,
			instanceId: row.connectionInstanceId ?? null,
			providerResourceId: row.providerResourceId,
		}));
	const added: Array<{ id: string; name: string }> = [];
	const failed: Array<{ id: string; message: string }> = [];
	for (const id of new Set(input.connections)) {
		try {
			const connection = available.find((item) => item.id === id);
			if (!connection?.connectedForYou)
				throw new LinkFailure(LINK_FAILURE.unavailable);
			const scope =
				connection.connectionScope === "personal" ? "user" : "tenant";
			const owner = scope === "user" ? userId : null;
			const sameAccount = (instanceId: string | null) =>
				accounts.some(
					(account) =>
						account.providerId === connection.providerId &&
						account.scope === scope &&
						account.owner === owner &&
						(account.providerResourceId === id ||
							account.instanceId === instanceId),
				);
			let instanceId = connection.connectionInstanceId ?? null;
			if (sameAccount(instanceId)) {
				added.push({ id, name: connection.label });
				continue;
			}
			if (scope === "user" && !instanceId) {
				const grant = await adoptDefaultPersonalConnection(context, {
					userId,
					providerId: connection.providerId,
				});
				const instanceOwner = { userId };
				const existing = (
					await listConnectionInstances(context.db, instanceOwner)
				).find(
					(row) =>
						row.providerId === connection.providerId &&
						row.tokenIds.includes(grant.tokenId),
				);
				const instance =
					existing ??
					(await createConnectionInstance(context.db, {
						id: crypto.randomUUID(),
						ownerUserId: userId,
						providerId: connection.providerId,
						label: connection.label,
					}));
				if (
					!existing &&
					!(
						await recordConnectionGrant(context.db, {
							owner: instanceOwner,
							id: instance.id,
							providerId: connection.providerId,
							tokenId: grant.tokenId,
							tokenSub: grant.tokenSub,
						})
					).length
				)
					throw new LinkFailure(LINK_FAILURE.identityChanged);
				instanceId = instance.id;
				// The default login may already be linked as its named account.
				if (sameAccount(instanceId)) {
					added.push({ id, name: connection.label });
					continue;
				}
			}
			await createWorkspaceSource(context, {
				workspaceId: input.workspaceId,
				selection: {
					providerId: connection.providerId,
					connectionScope: scope,
					...(instanceId ? { connectionInstanceId: instanceId } : {}),
					resourceType: "account",
					providerResourceId: id,
					name: connection.label,
					requiredScopes: [],
					metadata: {},
				},
			});
			accounts.push({
				providerId: connection.providerId,
				scope,
				owner,
				instanceId,
				providerResourceId: id,
			});
			added.push({ id, name: connection.label });
		} catch (error) {
			if (!(error instanceof LinkFailure))
				console.error("Workspace connection link failed", {
					workspaceId: input.workspaceId,
					connection: id,
					error,
				});
			failed.push({
				id,
				message:
					error instanceof LinkFailure ? error.message : LINK_FAILURE.failed,
			});
		}
	}
	return { added, failed };
}
