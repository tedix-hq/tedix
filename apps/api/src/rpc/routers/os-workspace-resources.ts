import { isWorkspaceSkillResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { releaseWorkspaceSkillTediRoles } from "../../services/os-workspace-tedi-role";
import {
	discoverWorkspaceConnections,
	requireConnectionSender,
} from "../../services/workspace-available-connections";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OsWorkspaceResourceSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { queryWorkspaceResource } from "../../services/workspace-resource-storage";

import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { resolveWorkspaceResourceAvailabilities } from "../../services/os-workspace-resource-availability";
import {
	authorizeWorkspaceResourceRead,
	resolveWorkspacePersonalReadCredential,
} from "../../services/os-workspace-resource-read-authority";
import {
	listWorkspaceDriveFiles,
	readWorkspaceDriveFile,
} from "../../services/os-workspace-drive-read";
import { readWorkspaceDrivePdf } from "../../services/os-workspace-drive-pdf-read";
import { prepareWorkspaceRepositoryWork } from "../../services/os-workspace-repository-work";
import { startTediRunInChat } from "../../services/workspace-tedi-run";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import {
	createWorkspaceSource,
	linkWorkspaceConnections,
	mapWorkspaceResource,
	projectWorkspaceResource,
	requireWorkspaceResourceConnection,
} from "./os-workspace-resource-links";
import {
	personalAccountBinding,
	verifiedResourceScopes,
} from "./os-workspace-resource-selection";
import { requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";
import { reviewWorkspaceStandingAccess } from "../../services/workspace-standing-access";
import { getRequestOrganizationMembership } from "../org-membership";
import { revokeWorkspaceConnectionGrant } from "@tedix/db/queries/mcp-grants";

export { mapWorkspaceResource };

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

async function requireStandingAccessReviewer(context: BaseContext) {
	const organizationId = requireOrgId(context);
	const subject = context.user?.sub;
	if (
		context.authType !== "user" ||
		!subject ||
		!context.userId ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in organization administrator is required.",
		);
	const member = await getRequestOrganizationMembership(
		context,
		organizationId,
		subject,
	);
	if (
		member?.userId !== context.userId ||
		member.status !== "active" ||
		!["owner", "admin"].includes(member.role)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A signed-in organization administrator is required.",
		);
	return subject;
}

const reviewStandingAccess = authorOs.resources.reviewStandingAccess.handler(
	async ({ context, input }) => {
		const reviewer = await requireStandingAccessReviewer(context);
		const resource = await requireResource(
			context,
			input.workspaceId,
			input.resourceId,
		);
		return reviewWorkspaceStandingAccess(context, resource, reviewer, input);
	},
);

const revokeStandingAccess = authorOs.resources.revokeStandingAccess.handler(
	async ({ context, input }) => {
		await requireStandingAccessReviewer(context);
		const workspace = await requireWorkspace(context, input.workspaceId);
		await revokeWorkspaceConnectionGrant(
			context.db,
			{
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			},
			input.grantId,
		);
		return { withdrawn: true as const };
	},
);

export async function requireResource(
	context: BaseContext,
	workspaceId: string,
	resourceId: string,
): Promise<OsWorkspaceResourceRow> {
	const organizationId = requireOrgId(context);
	const row = await queryWorkspaceResource(queryDb(context), "get", {
		organizationId,
		workspaceId,
		resourceId,
	});
	if (!row) {
		throw createError(ErrorCodes.NOT_FOUND, "Workspace resource not found");
	}
	await requireWorkspace(context, workspaceId);
	return row;
}

const list = readOs.resources.list.handler(async ({ input, context }) => {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const rows = await listOsWorkspaceResources(queryDb(context), {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
		status: input.status,
		slots: input.slots,
		limit: input.limit + 1,
		offset: input.offset,
		hideInactiveOutputs: true,
	});
	const resources = rows.slice(0, input.limit).map(mapWorkspaceResource);
	const truncated = rows.length > input.limit;
	const availabilities = await resolveWorkspaceResourceAvailabilities(
		context,
		resources,
	);
	return {
		items: resources.map((resource, index) =>
			OsWorkspaceResourceSchema.parse({
				...resource,
				availability: availabilities[index],
			}),
		),
		truncated,
		nextOffset: truncated ? (input.offset ?? 0) + input.limit : null,
	};
});

const create = authorOs.resources.create.handler(({ input, context }) =>
	createWorkspaceSource(context, input),
);

const availableConnections = readOs.resources.availableConnections.handler(
	async ({ input, context }) => {
		if (context.authType !== "user" || !context.user?.sub || context.tediId)
			throw createError(ErrorCodes.FORBIDDEN, "A signed-in person is required");
		await requireConnectionSender(context, input.workspaceId, context.user.sub);
		return discoverWorkspaceConnections(context);
	},
);

const linkConnections = authorOs.resources.linkConnections.handler(
	({ input, context }) => linkWorkspaceConnections(context, input),
);

const get = readOs.resources.get.handler(async ({ input, context }) => ({
	resource: await projectWorkspaceResource(
		context,
		await requireResource(context, input.workspaceId, input.resourceId),
	),
}));

const listDriveFiles = readOs.resources.listDriveFiles.handler(
	async ({ input, context }) => {
		const authorized = await authorizeWorkspaceResourceRead(context, {
			...input,
			expectedProviderId: "google-drive",
			expectedResourceType: "folder",
		});
		return listWorkspaceDriveFiles(context, { ...input, ...authorized });
	},
);
const readDriveFile = readOs.resources.readDriveFile.handler(
	async ({ input, context }) => {
		const authorized = await authorizeWorkspaceResourceRead(context, {
			...input,
			expectedProviderId: "google-drive",
			expectedResourceType: ["file", "folder"],
		});
		return {
			read: await readWorkspaceDriveFile(context, { ...input, ...authorized }),
		};
	},
);

const readPdf = readOs.resources.readPdf.handler(async ({ input, context }) => {
	const { resource, requiredScopes } = await authorizeWorkspaceResourceRead(
		context,
		{
			workspaceId: input.workspaceId,
			resourceId: input.resourceId,
			expectedProviderId: "google-drive",
			expectedResourceType: "file",
		},
	);
	return {
		pdf: await readWorkspaceDrivePdf(
			context,
			{
				resource,
				requiredScopes,
				pageStart: input.pageStart,
				pageLimit: input.pageLimit,
				charOffset: input.charOffset,
			},
			resource.connectionScope === "user"
				? {
						resolveToken: () =>
							resolveWorkspacePersonalReadCredential(
								context,
								resource,
								requiredScopes,
							),
					}
				: {},
		),
	};
});

const startRepositoryWork = authorOs.resources.startRepositoryWork.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const resourceRow = await requireResource(
			context,
			input.workspaceId,
			input.resourceId,
		);
		const { workItemId, dispatch } = await prepareWorkspaceRepositoryWork(
			context,
			{
				input,
				resourceRow,
				resource: mapWorkspaceResource(resourceRow),
				workspace,
			},
		);
		const run = await startTediRunInChat(context, {
			organizationId: dispatch.organizationId,
			workspaceId: workspace.id,
			userId: dispatch.userId,
			tediId: dispatch.delegateToTediId,
			workItemId,
			title: input.task,
			text: input.task,
			content: dispatch.content,
			idempotencyKey: dispatch.idempotencyKey,
			metadata: dispatch.metadata,
		});
		return { workItemId, ...run };
	},
);

const rename = authorOs.resources.rename.handler(async ({ input, context }) => {
	const current = await requireResource(
		context,
		input.workspaceId,
		input.resourceId,
	);
	if (current.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Removed resources cannot be updated",
		);
	}
	let row: OsWorkspaceResourceRow | undefined;
	try {
		row = await queryWorkspaceResource(queryDb(context), "rename", {
			organizationId: current.organizationId,
			workspaceId: current.workspaceId,
			resourceId: current.id,
			name: input.name,
			slot: input.slot,
			expectedUpdatedAt: input.expectedUpdatedAt,
			now: new Date().toISOString(),
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This slot is already attached to the Workspace",
			);
		}
		throw error;
	}
	if (!row) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Workspace resource changed; reload before updating",
		);
	}
	return { resource: await projectWorkspaceResource(context, row) };
});

const rebind = authorOs.resources.rebind.handler(async ({ input, context }) => {
	const workspace = await requireWorkspace(context, input.workspaceId);
	if (workspace.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Archived Workspaces cannot be rebound",
		);
	}
	const current = await requireResource(
		context,
		input.workspaceId,
		input.resourceId,
	);
	if (current.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Removed resources cannot be rebound",
		);
	}
	const binding = await personalAccountBinding(
		context,
		input.connectionScope,
		current.providerId,
		input.connectionInstanceId,
	);
	const verifiedScopes = await verifiedResourceScopes(context, {
		providerId: current.providerId,
		resourceType: current.resourceType,
		providerResourceId: current.providerResourceId,
		connectionScope: input.connectionScope,
		connectionInstanceId: input.connectionInstanceId,
		providerAccess: input.providerAccess ?? current.providerAccess,
		requiredScopes:
			input.requiredScopes ?? (JSON.parse(current.requiredScopes) as string[]),
	});
	const availability = input.requireAvailableConnection
		? await requireWorkspaceResourceConnection(context, {
				organizationId: current.organizationId,
				providerId: current.providerId,
				connectionScope: input.connectionScope,
				...binding,
				requiredScopes: verifiedScopes.requiredScopes,
				status: "active",
			})
		: undefined;
	const previousUpdatedAt = Date.parse(current.updatedAt);
	const now = new Date(
		Math.max(
			Date.now(),
			Number.isFinite(previousUpdatedAt) ? previousUpdatedAt + 1 : 0,
		),
	).toISOString();
	let row: OsWorkspaceResourceRow | undefined;
	try {
		row = await queryWorkspaceResource(queryDb(context), "rebind", {
			organizationId: current.organizationId,
			workspaceId: current.workspaceId,
			resourceId: current.id,
			connectionScope: input.connectionScope,
			...binding,
			requiredScopes: JSON.stringify(verifiedScopes.requiredScopes),
			providerAccess: verifiedScopes.providerAccess,
			expectedUpdatedAt: input.expectedUpdatedAt,
			now,
		});
	} catch (error) {
		if (isUniqueConstraintError(error)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This provider object is already bound in the Workspace for that connection scope",
			);
		}
		throw error;
	}
	if (!row) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Workspace resource changed; reload before rebinding",
		);
	}
	return {
		resource: await projectWorkspaceResource(context, row, availability),
	};
});

const remove = authorOs.resources.remove.handler(async ({ input, context }) => {
	const current = await requireResource(
		context,
		input.workspaceId,
		input.resourceId,
	);
	if (current.status !== "active") {
		return { resource: await projectWorkspaceResource(context, current) };
	}
	const row = await queryWorkspaceResource(queryDb(context), "remove", {
		organizationId: current.organizationId,
		workspaceId: current.workspaceId,
		resourceId: current.id,
		expectedUpdatedAt: input.expectedUpdatedAt,
		now: new Date().toISOString(),
	});
	if (!row) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Workspace resource changed; reload before removing",
		);
	}
	if (isWorkspaceSkillResource(row))
		await releaseWorkspaceSkillTediRoles(context, {
			organizationId: row.organizationId,
			workspaceId: row.workspaceId,
			skillId: row.providerResourceId,
		});
	return { resource: await projectWorkspaceResource(context, row) };
});

export const osWorkspaceResourceProcedures = {
	reviewStandingAccess,
	revokeStandingAccess,
	availableConnections,
	linkConnections,
	list,
	create,
	get,
	readPdf,
	listDriveFiles,
	readDriveFile,
	startRepositoryWork,
	rebind,
	rename,
	remove,
};
