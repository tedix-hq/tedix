import { createWorkspaceDocumentOwner } from "../../services/workspace-document-owner";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import {
	listOsWorkspaces,
	updateOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { loadOsWorkspaceAudienceRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { listBuildableWorkspacesForPrincipal } from "@tedix/db/queries/os-workspace-access/batch-reads";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access/tedi";
import {
	getOsWorkspaceSummary,
	listOsWorkspaceSummaries,
} from "@tedix/db/queries/os-workspaces/summaries";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { mapWorkspace } from "./workspace-mappers";
import {
	resolveOsWorkspacePrincipal,
	resolveOsWorkspaceViewer,
} from "../../services/os-workspace-visibility";
import { scheduleOsWorkspaceSummaryPublish } from "../../services/workspace-summaries";
import {
	archive,
	deleteWorkspace,
	previewArchivedCleanup,
	purgeArchived,
	rehearseStorageRecovery,
	restore,
} from "./workspace-library-lifecycle";
import {
	authorOs,
	creator,
	queryDb,
	readOs,
	requirePrivateOwner,
	requireWorkspace,
	rethrowNameConflict,
	visibilityPatch,
} from "./workspace-library-guards";
import { removeIcon, setIcon } from "./workspace-library-icons";
import {
	choosePersonal,
	createFromConversation,
	personal,
} from "./workspace-library-personal";
import {
	listPreferences,
	setFavorite,
	touch,
} from "./workspace-library-preferences";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";

const list = readOs.workspaces.list.handler(async ({ input, context }) => {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const principal = input.buildOnly
		? await resolveOsWorkspacePrincipal(context)
		: null;
	const buildable = principal
		? await listBuildableWorkspacesForPrincipal(
				db,
				organizationId,
				principal.actorId,
				principal.actorKind,
			)
		: [];
	if (input.buildOnly && !buildable.length)
		return { items: [], truncated: false };
	const rows = await listOsWorkspaces(
		db,
		organizationId,
		input.buildOnly
			? { userIds: [], onlyWorkspaceIds: buildable.map(({ id }) => id) }
			: await resolveOsWorkspaceViewer(context),
		{
			status: input.status,
			search: input.search,
			limit: input.limit + 1,
			offset: input.offset,
		},
	);
	// The org-wide listing — admin, search and the command palette — attaches
	// each workspace's published summary row; workspaces without one yet read
	// `summary: null` until their first queued snapshot lands.
	const summaries = new Map(
		(await listOsWorkspaceSummaries(db, organizationId)).map((row) => [
			row.workspaceId,
			row,
		]),
	);
	const listed = rows.slice(0, input.limit);
	const audience = await loadOsWorkspaceAudienceRows(db, {
		organizationId,
		workspaceIds: listed
			.filter((row) => row.visibility === "private")
			.map((row) => row.id),
	});
	const sharedWithOthers = (row: (typeof listed)[number]) =>
		row.visibility === "private" &&
		!workspaceOnlyOpenableBy({
			userId: row.ownerUserId ?? "",
			workspace: row,
			edges: audience.edges.filter((edge) => edge.workspaceId === row.id),
			links: audience.links.filter((link) => link.workspaceId === row.id),
		});
	return {
		items: listed.map((row) => ({
			...mapWorkspace(row, summaries.get(row.id) ?? null),
			...(sharedWithOthers(row) ? { sharedWithOthers: true } : {}),
		})),
		truncated: rows.length > input.limit,
	};
});

const create = authorOs.workspaces.create.handler(
	async ({ input, context }) => {
		const accountable = creator(context);
		const timestamp = new Date().toISOString();
		const ownerUserId =
			input.visibility === "private"
				? await requirePrivateOwner(context)
				: null;
		try {
			const row = await createWorkspaceDocumentOwner(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId: requireOrgId(context),
				name: input.name,
				description: input.description ?? null,
				status: "active",
				visibility: ownerUserId ? "private" : "org",
				ownerUserId,
				createdByKind: accountable.kind,
				createdById: accountable.id,
				createdAt: timestamp,
				updatedAt: timestamp,
			});
			scheduleOsWorkspaceSummaryPublish(context, {
				organizationId: row.organizationId,
				workspaceId: row.id,
			});
			return { workspace: mapWorkspace(row) };
		} catch (error) {
			rethrowNameConflict(error);
		}
	},
);

const get = readOs.workspaces.get.handler(async ({ input, context }) => {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const summary = await getOsWorkspaceSummary(queryDb(context), {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	});
	const organization = await getOrganizationProfile(
		queryDb(context),
		workspace.organizationId,
	);
	const origin = buildSurfaceUrl("os", organization?.slug, {
		platformDomain: platformDomain(context.env),
	});
	return {
		workspace: mapWorkspace(workspace, summary ?? null),
		url: origin ? new URL(`/workspace/${workspace.id}`, origin).href : null,
	};
});

const update = authorOs.workspaces.update.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId, {
			// Only the owner changes who can see or owns a private workspace.
			ownerOnly:
				input.visibility !== undefined || input.ownerUserId !== undefined,
			tediOwnerOnlyMessage: (visibility) =>
				visibility === "org"
					? "The member who created this workspace can make it private in Workspaces."
					: "The workspace owner can change its access in Workspaces.",
		});
		const visibility = await visibilityPatch(
			context,
			workspace,
			input.visibility,
			input.ownerUserId,
		);
		try {
			const row = await updateOsWorkspace(
				queryDb(context),
				{
					organizationId: requireOrgId(context),
					workspaceId: input.workspaceId,
				},
				{
					// An edit form sends back the name it showed: not a rename.
					...(input.name !== undefined &&
					input.name !== osWorkspaceDisplayName(workspace.name)
						? { name: input.name }
						: {}),
					...(input.description !== undefined
						? { description: input.description }
						: {}),
					...visibility,
				},
			);
			if (!row) {
				throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
			}
			scheduleOsWorkspaceSummaryPublish(context, {
				organizationId: row.organizationId,
				workspaceId: row.id,
			});
			return { workspace: mapWorkspace(row) };
		} catch (error) {
			rethrowNameConflict(error);
		}
	},
);

/**
 * Only a member with build access names the default, and only a tedi they
 * could pick themselves, so nobody makes another member's personal tedi
 * answer for everyone.
 */
const setDefaultTedi = authorOs.workspaces.setDefaultTedi.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const callerId = context.authType === "user" ? context.user?.sub : null;
		if (!callerId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a member can choose the workspace's default tedi",
			);
		}
		const database = queryDb(context);
		if (
			(await readWorkspaceSessionRole(database, workspace.id, callerId)) !==
			"build"
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"You need build access to this workspace to choose its default tedi",
			);
		}
		if (
			input.tediId &&
			!(await isWorkspaceGuestTediAllowed(
				database,
				workspace.organizationId,
				{ actorKind: "user", actorId: callerId },
				input.tediId,
			))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose an active organization tedi or one of your own",
			);
		}
		const row = await updateOsWorkspace(
			database,
			{ organizationId: workspace.organizationId, workspaceId: workspace.id },
			{ defaultTediId: input.tediId },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

/** Only a member with build access decides what the agent and tedis may do. */
const setAgentAccess = authorOs.workspaces.setAgentAccess.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const callerId = context.authType === "user" ? context.user?.sub : null;
		const database = queryDb(context);
		if (
			!callerId ||
			(await readWorkspaceSessionRole(database, workspace.id, callerId)) !==
				"build"
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"You need build access to this workspace to change what the agent and tedis may do in it",
			);
		}
		const row = await updateOsWorkspace(
			database,
			{ organizationId: workspace.organizationId, workspaceId: workspace.id },
			{
				...(input.machineAccess !== undefined
					? { machineAccess: input.machineAccess }
					: {}),
				...(input.highestApprovalMode !== undefined
					? { highestApprovalMode: input.highestApprovalMode }
					: {}),
			},
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

export const osWorkspaceProcedures = {
	list,
	create,
	createFromConversation,
	personal,
	choosePersonal,
	get,
	update,
	setIcon,
	removeIcon,
	setDefaultTedi,
	setAgentAccess,
	archive,
	restore,
	rehearseStorageRecovery,
	delete: deleteWorkspace,
	purgeArchived,
	previewArchivedCleanup,
};
export const osWorkspacePreferenceProcedures = {
	list: listPreferences,
	setFavorite,
	touch,
};
