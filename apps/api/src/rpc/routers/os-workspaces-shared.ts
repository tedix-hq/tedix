import {
	WORKSPACE_CONNECTION_RESOURCE,
	WORKSPACE_SKILL_RESOURCE,
	WORKSPACE_TEDI_RESOURCE,
	type WorkspaceSkillRunsAt,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	createOsWorkspaceProject,
	getOsWorkspaceProject,
	reactivateOsWorkspaceProject,
} from "@tedix/db/queries/os-workspaces/projects";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { OsWorkspaceProjectRow } from "@tedix/db/schema/os-workspaces";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import {
	createOsWorkspaceResource,
	findOsWorkspaceTenantResource,
	restoreOsWorkspaceResource,
	updateOsWorkspaceResourceMetadata,
} from "../../services/workspace-resource-storage";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { parseJsonColumn } from "./workspace-mappers";
import { resolveCreator } from "./workspace-request-context";

/**
 * Link a Work project to a Workspace so the Workspace's Work view lists its
 * items. Idempotent: an active link is returned as is, a removed one is
 * restored. Callers check that the workspace and project belong to the org.
 */
export async function ensureWorkspaceProjectLink(
	context: BaseContext,
	params: { organizationId: string; workspaceId: string; projectId: string },
): Promise<{ link: OsWorkspaceProjectRow; created: boolean }> {
	const db = coreQueryDb(context.env);
	const existing = await getOsWorkspaceProject(db, params);
	if (existing?.status === "active") return { link: existing, created: false };
	const now = new Date().toISOString();
	if (existing) {
		const restored = await reactivateOsWorkspaceProject(db, {
			...params,
			now,
		});
		if (restored) return { link: restored, created: true };
	}
	const creator = resolveCreator(context);
	try {
		return {
			link: await createOsWorkspaceProject(db, {
				id: crypto.randomUUID(),
				...params,
				status: "active",
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
				removedAt: null,
			}),
			created: true,
		};
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Work project link changed; reload",
			);
		}
		throw error;
	}
}

/**
 * Link one reference (a `tedix` skill, tedi or connection) to a Workspace.
 * Reuses an active link and restores a removed one; created is false when it
 * was active. With runsAt, a link that has none gains it.
 */
async function ensureWorkspaceTenantLink(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		providerId: string;
		resourceType: string;
		providerResourceId: string;
		name: string;
		runsAt?: WorkspaceSkillRunsAt;
	},
): Promise<{ created: boolean; updated?: boolean; resourceId: string }> {
	const db = coreQueryDb(context.env);
	const scope = {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
	};
	const identity = {
		...scope,
		providerId: params.providerId,
		resourceType: params.resourceType,
		providerResourceId: params.providerResourceId,
	};
	const existing = await findOsWorkspaceTenantResource(db, identity);
	const now = new Date().toISOString();
	let metadataUpdated = false;
	if (existing && params.runsAt) {
		const raw = parseJsonColumn(existing.metadata);
		const metadata =
			raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
		if (!metadata.runsAt) {
			const updated = await updateOsWorkspaceResourceMetadata(db, {
				...scope,
				resourceId: existing.id,
				expectedUpdatedAt: existing.updatedAt,
				metadata: JSON.stringify({ ...metadata, runsAt: params.runsAt }),
				now,
			});
			if (!updated)
				throw createError(
					ErrorCodes.CONFLICT,
					"Workspace resource changed; retry the factory build",
				);
			metadataUpdated = true;
		}
	}
	if (existing?.status === "active")
		return {
			created: false,
			updated: metadataUpdated,
			resourceId: existing.id,
		};
	if (existing) {
		const restored = await restoreOsWorkspaceResource(db, {
			...scope,
			resourceId: existing.id,
			now,
		});
		return { created: Boolean(restored), resourceId: existing.id };
	}
	const creator = resolveCreator(context);
	const resourceId = crypto.randomUUID();
	try {
		await createOsWorkspaceResource(db, {
			id: resourceId,
			...scope,
			slot: null,
			providerId: params.providerId,
			resourceType: params.resourceType,
			connectionScope: "tenant",
			personalOwnerUserId: null,
			connectionInstanceId: null,
			providerAccess: null,
			requiredScopes: "[]",
			providerResourceId: params.providerResourceId,
			name: params.name.slice(0, 200),
			metadata: JSON.stringify(params.runsAt ? { runsAt: params.runsAt } : {}),
			status: "active",
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
			updatedAt: now,
			removedAt: null,
		});
		return { created: true, resourceId };
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		// A concurrent link won the race; report the row it wrote.
		const winner = await findOsWorkspaceTenantResource(db, identity);
		if (!winner) throw error;
		return { created: false, resourceId: winner.id };
	}
}

/**
 * Link a skill to a Workspace (a `tedix`/`skill` resource), so the Workspace
 * lists it among the skills that run it. Reuses an active link and restores a
 * removed one; created is false when it was active.
 */
export async function ensureWorkspaceSkillLink(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		skillId: string;
		name: string;
		runsAt?: WorkspaceSkillRunsAt;
	},
): Promise<{ created: boolean; updated?: boolean; resourceId: string }> {
	const { skillId, ...rest } = params;
	return ensureWorkspaceTenantLink(context, {
		...rest,
		...WORKSPACE_SKILL_RESOURCE,
		providerResourceId: skillId,
	});
}

/** App namespaces every skill reaches through the platform, never a connection. */
const PLATFORM_APP_SLUGS = new Set(["tedix", "tedix-unified"]);

/**
 * Link what a linked skill uses: the tedi that runs it (`tedix`/`tedi`) and
 * each organization app its manifest declares tools for (`tedix`/`connection`,
 * by app slug). Idempotent; returns the links this call created.
 */
export async function ensureWorkspaceSkillDependencyLinks(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		skill: {
			tediId: string | null;
			content: string | null;
			files: unknown;
		};
	},
): Promise<{ tedis: number; connections: number }> {
	const scope = {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
	};
	let tedis = 0;
	let connections = 0;
	if (params.skill.tediId) {
		const tedi = await getTediByIdForOrganization(
			context.db,
			params.skill.tediId,
			params.organizationId,
		);
		if (tedi) {
			// A person who links a skill shares the Workspace with its tedi, so
			// they need the right to share it. Other callers link without the role.
			if (context.authType === "user")
				await requireWorkspaceCollaboratorAccess(
					context,
					params.workspaceId,
					"sharing.write",
				);
			await ensureWorkspaceTediRole(context, {
				...scope,
				tediId: tedi.id,
				note: "Linked skill executor",
			});
			const link = await ensureWorkspaceTenantLink(context, {
				...scope,
				...WORKSPACE_TEDI_RESOURCE,
				providerResourceId: tedi.id,
				name: tedi.displayName ?? tedi.name,
			});
			if (link.created) tedis += 1;
		}
	}
	const files = params.skill.files as Record<string, string> | null;
	const manifest = parseCapabilityManifest(
		files?.["SKILL.md"] ?? params.skill.content ?? "",
	);
	const slugs = new Set(
		Object.keys(manifest.mcp).map((namespace) => namespace.replace(/_/g, "-")),
	);
	for (const slug of slugs) {
		if (PLATFORM_APP_SLUGS.has(slug)) continue;
		const app = await getAppBySlugForOrg(
			context.db,
			slug,
			params.organizationId,
		);
		if (!app) continue;
		const link = await ensureWorkspaceTenantLink(context, {
			...scope,
			...WORKSPACE_CONNECTION_RESOURCE,
			providerResourceId: app.slug,
			name: app.name,
		});
		if (link.created) connections += 1;
	}
	return { tedis, connections };
}
