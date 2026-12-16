import { deleteWorkspaceWithDocuments } from "../../services/workspace-document-delete";
import {
	saveConversationWorkspace,
	workspacePlacementId,
} from "../../services/workspace-document-placement";
import { verifiedExternalAgent } from "./work-items-principal";
import { createWorkspaceDocumentOwner } from "../../services/workspace-document-owner";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getOrganizationProfile } from "@tedix/db/queries/organizations";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import {
	type OsWorkspacePreference,
	OsWorkspacePreferenceSchema,
	type WorkspaceRecoveryDrillResult,
} from "@tedix/api-contract/schemas/os-workspaces";
import { listOsCollaborationProposals } from "@tedix/db/queries/os-workspaces/collaboration";
import { listOsShareLinks } from "@tedix/db/queries/os-shares";
import { hasProviderInstallationForWorkspace } from "@tedix/db/queries/provider-installations";
import {
	getOsWorkspace,
	getOsWorkspaceByName,
	choosePersonalOsWorkspace,
	getPersonalOsWorkspace,
	listPersonalOsWorkspaces,
	listOsWorkspaces,
	updateOsWorkspace,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations";
import {
	isWorkspaceGuestTediAllowed,
	readWorkspaceSessionRole,
} from "@tedix/db/queries/os-workspace-access";
import {
	getOsWorkspaceSummary,
	listOsWorkspaceSummaries,
} from "@tedix/db/queries/os-workspaces/summaries";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import {
	getUserConfig,
	listUserConfigs,
	upsertUserConfig,
} from "@tedix/db/queries/user-configs";

import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import { AUTHZ, userHoldsPermission } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { mapWorkspace } from "./os-workspaces-shared";
import {
	buildDeliveryUrl,
	deleteCfImage,
	extractImageId,
	uploadImageBytes,
} from "../../lib/cf-images";
import {
	checkOsWorkspaceIcon,
	decodeOsWorkspaceIcon,
} from "../../services/os-workspace-icon";
import {
	assertOsWorkspaceVisible,
	resolveOsWorkspaceOwnerCandidate,
	resolveOsWorkspaceViewer,
} from "../../services/os-workspace-visibility";
import { resolveKernelConversationAccess } from "../../kernel/conversation-access";
import {
	DEFAULT_OS_WORKSPACE_NAME,
	ensureDefaultOsWorkspace,
	getChatsOsWorkspace,
} from "../../services/os-default-workspace";
import { scheduleOsWorkspaceSummaryPublish } from "../../services/workspace-summaries";
import { purgeArchivedOsItems } from "../../services/os-archived-purge";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);
const adminOs = authed.use(AUTHZ.osAdmin);

function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

function creator(context: BaseContext): { kind: OsCreatedByKind; id: string } {
	if (context.externalAgentPrincipalId) {
		return { kind: "external_agent", id: context.externalAgentPrincipalId };
	}
	if (context.tediId) return { kind: "tedi", id: context.tediId };
	if (context.authType === "user" && context.user?.sub) {
		return { kind: "user", id: context.user.sub };
	}
	if (context.authType === "apikey" && context.apiKey?.id) {
		return { kind: "service", id: context.apiKey.id };
	}
	if (context.serviceAccount?.clientId) {
		return { kind: "service", id: context.serviceAccount.clientId };
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"No accountable principal for a Tedix OS workspace write",
	);
}

function isUniqueConstraintError(error: unknown): boolean {
	for (let cursor = error; cursor instanceof Error; cursor = cursor.cause) {
		if (/unique constraint/i.test(cursor.message)) return true;
	}
	return false;
}

function rethrowNameConflict(error: unknown): never {
	if (isUniqueConstraintError(error)) {
		throw createError(
			ErrorCodes.CONFLICT,
			"A workspace with this name already exists in the organization",
			error,
		);
	}
	throw error;
}

async function requireWorkspace(
	context: BaseContext,
	workspaceId: string,
	options: { ownerOnly?: boolean } = {},
) {
	const organizationId = requireOrgId(context);
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId,
		workspaceId,
	});
	if (!workspace) {
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	}
	await assertOsWorkspaceVisible(
		context,
		workspace,
		"OS workspace not found",
		options,
	);
	return workspace;
}

/**
 * The member who will own a private workspace: the one human the caller acts
 * for. Machine principals cannot own one.
 */
async function requirePrivateOwner(context: BaseContext): Promise<string> {
	const owner = await resolveOsWorkspaceOwnerCandidate(context);
	if (!owner) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A private workspace needs a member to own it; call as that member or their own tedi",
		);
	}
	return owner;
}

/**
 * Visibility patch for update. Making a workspace private hides it from every
 * other member, so only the member who created it may do that; sharing a
 * private workspace again is the owner's call (non-owners never reach here,
 * because requireWorkspace already hid it from them). With `ownerUserId` a
 * private workspace is given to another member (see `giveToMember`).
 */
async function visibilityPatch(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	visibility: OsWorkspaceRow["visibility"] | undefined,
	ownerUserId: string | undefined,
): Promise<Pick<OsWorkspaceRow, "visibility" | "ownerUserId"> | null> {
	if (ownerUserId !== undefined) {
		if ((visibility ?? workspace.visibility) !== "private") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a private workspace has an owner; send visibility private",
			);
		}
		return giveToMember(context, workspace, ownerUserId);
	}
	if (!visibility || visibility === workspace.visibility) return null;
	if (visibility === "org") return { visibility, ownerUserId: null };
	const owner = await requirePrivateOwner(context);
	if (workspace.createdByKind !== "user" || workspace.createdById !== owner) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the member who created this workspace can make it private",
		);
	}
	return { visibility, ownerUserId: owner };
}

/**
 * Give a workspace to one member as a private workspace. A signed-in person
 * may do it when they own it now (its private owner, or the member who
 * created an org workspace), or when they administer the organization and
 * give an org workspace to someone else. The new owner must be an active
 * member. Afterwards only the new owner sees it, the giver included.
 */
async function giveToMember(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	ownerUserId: string,
): Promise<Pick<OsWorkspaceRow, "visibility" | "ownerUserId">> {
	const caller =
		context.authType === "user" && !context.tediId ? context.user?.sub : null;
	const ownsIt =
		Boolean(caller) &&
		(workspace.visibility === "private"
			? workspace.ownerUserId === caller
			: workspace.createdByKind === "user" && workspace.createdById === caller);
	const adminForMember =
		workspace.visibility === "org" &&
		ownerUserId !== caller &&
		userHoldsPermission(context, "settings:manage");
	if (!caller || !(ownsIt || adminForMember)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the workspace's owner, or an organization admin giving it to a member, can choose its owner",
		);
	}
	const member = await getMemberByUserId(
		context.db,
		requireOrgId(context),
		ownerUserId,
	);
	if (member?.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The new owner must be an active member of this organization",
		);
	}
	return { visibility: "private", ownerUserId };
}

const list = readOs.workspaces.list.handler(async ({ input, context }) => {
	const organizationId = requireOrgId(context);
	const db = queryDb(context);
	const rows = await listOsWorkspaces(
		db,
		organizationId,
		await resolveOsWorkspaceViewer(context),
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
	return {
		items: rows
			.slice(0, input.limit)
			.map((row) => mapWorkspace(row, summaries.get(row.id) ?? null)),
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

/**
 * The calling member's own private workspace. Chats with a picked tedi run
 * in it, so the chat page asks for it before it opens the connection.
 */
const personal = authorOs.workspaces.personal.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const ownerUserId = input.create
			? await requirePrivateOwner(context)
			: await resolveOsWorkspaceOwnerCandidate(context);
		if (!ownerUserId) return { workspace: null, created: false, choices: [] };
		const [existing, choices] = await Promise.all([
			(input.defaultChats ? getChatsOsWorkspace : getPersonalOsWorkspace)(db, {
				organizationId,
				ownerUserId,
			}),
			listPersonalOsWorkspaces(db, { organizationId, ownerUserId }),
		]);
		if (existing || !input.create)
			return {
				workspace: existing ? mapWorkspace(existing) : null,
				created: false,
				choices: choices.map((row) => mapWorkspace(row)),
			};
		const accountable = creator(context);
		const workspace = await ensureDefaultOsWorkspace(db, {
			organizationId,
			ownerUserId,
			createdByKind: accountable.kind,
			createdById: accountable.id,
			defaultChats: input.defaultChats,
		});
		if (!workspace)
			throw createError(
				ErrorCodes.CONFLICT,
				"Your private workspace could not be created",
			);
		return {
			workspace: mapWorkspace(workspace),
			created: true,
			choices: [mapWorkspace(workspace)],
		};
	},
);

const choosePersonal = authorOs.workspaces.choosePersonal.handler(
	async ({ input, context }) => {
		const workspace = await choosePersonalOsWorkspace(queryDb(context), {
			organizationId: requireOrgId(context),
			ownerUserId: requirePersonalUser(context),
			workspaceId: input.workspaceId,
		});
		if (!workspace)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Chats can only run in one of your own private workspaces that nobody else can open",
			);
		return { workspace: mapWorkspace(workspace) };
	},
);

/**
 * "Save as workspace" on a chat: a new workspace holding that conversation and
 * the outputs it made. A conversation already in a workspace is refused.
 */
const createFromConversation =
	authorOs.workspaces.createFromConversation.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const access = await resolveKernelConversationAccess(context.db, {
				conversationId: input.conversationId,
				descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
				organizationId,
				required: "edit",
			});
			if (!access.allowed) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Access denied to this conversation",
				);
			}
			const db = queryDb(context);
			// A chat belongs to the member who saves it, so its workspace stays
			// private to them (its outputs may already sit in their private space).
			const owner = await resolveOsWorkspaceOwnerCandidate(context);
			const [conversation, general, personal] = await Promise.all([
				getKernelConversation(context.db, {
					organizationId,
					conversationId: input.conversationId,
				}),
				getOsWorkspaceByName(db, {
					organizationId,
					name: DEFAULT_OS_WORKSPACE_NAME,
				}),
				owner
					? getPersonalOsWorkspace(db, { organizationId, ownerUserId: owner })
					: undefined,
			]);
			if (!conversation || conversation.deletedAt) {
				throw createError(ErrorCodes.NOT_FOUND, "Conversation not found");
			}
			const accountable = creator(context);
			const timestamp = new Date().toISOString();
			const workspaceId = await workspacePlacementId(
				organizationId,
				`conversation:${input.conversationId}`,
			);
			const save = (name: string) =>
				saveConversationWorkspace(db, {
					workspace: {
						id: workspaceId,
						organizationId,
						name,
						description: input.description ?? null,
						status: "active",
						visibility: owner ? "private" : "org",
						ownerUserId: owner,
						createdByKind: accountable.kind,
						createdById: accountable.id,
						createdAt: timestamp,
						updatedAt: timestamp,
					},
					conversationId: input.conversationId,
					fromWorkspaceIds: [
						...(general?.visibility === "org" ? [general.id] : []),
						...(personal ? [personal.id] : []),
					],
				});
			let saved;
			try {
				saved = await save(input.name);
			} catch (error) {
				if (!isUniqueConstraintError(error)) throw error;
				try {
					saved = await save(
						`${input.name.slice(0, 109).trimEnd()} · ${workspaceId.slice(0, 8)}`,
					);
				} catch (retryError) {
					rethrowNameConflict(retryError);
				}
			}
			return {
				workspace: mapWorkspace(saved.workspace),
				movedOutputIds: saved.movedOutputIds,
			};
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
					...(input.name !== undefined ? { name: input.name } : {}),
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

const ICON_EXTENSIONS = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/svg+xml": "svg",
} as const;

async function saveIconUrl(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "iconUrl">,
	iconUrl: string | null,
) {
	const row = await updateOsWorkspace(
		queryDb(context),
		{
			organizationId: requireOrgId(context),
			workspaceId: workspace.id,
			expectedIconUrl: workspace.iconUrl,
		},
		{ iconUrl },
	);
	if (!row) {
		throw createError(
			ErrorCodes.CONFLICT,
			"The workspace icon changed. Try again.",
		);
	}
	return row;
}

/** Best-effort: a stale stored image costs storage, never correctness. */
async function deleteStoredIcon(context: BaseContext, iconUrl: string | null) {
	const imageId = extractImageId(iconUrl);
	if (imageId) await deleteCfImage(context.env, imageId).catch(() => {});
}

const setIcon = authorOs.workspaces.setIcon.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const decoded = decodeOsWorkspaceIcon(input.fileData);
		if (!decoded) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The image is not valid base64",
			);
		}
		const checked = checkOsWorkspaceIcon(decoded, input.contentType);
		if (!checked.ok) {
			throw createError(ErrorCodes.BAD_REQUEST, checked.reason);
		}
		const { id } = await uploadImageBytes(
			context.env,
			checked.bytes.slice().buffer,
			{
				filename: `workspace-icon.${ICON_EXTENSIONS[input.contentType]}`,
				contentType: input.contentType,
				metadata: {
					entityType: "os_workspace",
					entityId: workspace.id,
					organizationId: workspace.organizationId,
				},
			},
		);
		const row = await saveIconUrl(
			context,
			workspace,
			buildDeliveryUrl(context.env.CF_ACCOUNT_HASH, id),
		).catch(async (error: unknown) => {
			await deleteCfImage(context.env, id).catch(() => {});
			throw error;
		});
		await deleteStoredIcon(context, workspace.iconUrl);
		return { workspace: mapWorkspace(row) };
	},
);

const removeIcon = authorOs.workspaces.removeIcon.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		if (!workspace.iconUrl) return { workspace: mapWorkspace(workspace) };
		const row = await saveIconUrl(context, workspace, null);
		await deleteStoredIcon(context, workspace.iconUrl);
		return { workspace: mapWorkspace(row) };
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

const archive = authorOs.workspaces.archive.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId, {
			ownerOnly: true,
		});
		await assertRowDependentsClear(
			context,
			{
				kind: "workspace",
				id: workspace.id,
				orgId: workspace.organizationId,
				noun: "workspace",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsWorkspace(
			queryDb(context),
			{
				organizationId: requireOrgId(context),
				workspaceId: input.workspaceId,
			},
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

const rehearseStorageRecovery =
	authorOs.workspaces.rehearseStorageRecovery.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const agent = await verifiedExternalAgent(context, organizationId);
			if (!agent || agent.ownerBound) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workspace recovery requires a machine agent session",
				);
			}
			const runtime = (
				context.env as unknown as {
					WORKSPACE_RUNTIME?: {
						rehearseStorageRecovery(
							organizationId: string,
							agentId: string,
							drillId: string,
							phase: typeof input.phase,
						): Promise<WorkspaceRecoveryDrillResult>;
					};
				}
			).WORKSPACE_RUNTIME;
			if (!runtime)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace runtime unavailable",
				);
			return runtime.rehearseStorageRecovery(
				organizationId,
				agent.executor.id,
				input.drillId,
				input.phase,
			);
		},
	);

const restore = authorOs.workspaces.restore.handler(
	async ({ input, context }) => {
		await requireWorkspace(context, input.workspaceId, { ownerOnly: true });
		const row = await updateOsWorkspace(
			queryDb(context),
			{
				organizationId: requireOrgId(context),
				workspaceId: input.workspaceId,
			},
			{ status: "active" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

/** Agent suggestions are the record of who changed what, so they outlive a delete. */
const WORKSPACE_REVIEW_HISTORY_MESSAGE =
	"Agents suggested changes to documents or apps in this workspace. Tedix keeps those suggestions as a record of who changed what, so this workspace can't be deleted. Keep it archived: it stays hidden from Workspaces.";

const deleteWorkspace = adminOs.workspaces.delete.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId, {
			ownerOnly: true,
		});
		if (workspace.status !== "archived") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Archive this workspace before you delete it permanently.",
			);
		}
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const refuseInstallation = () =>
			createError(
				ErrorCodes.BAD_REQUEST,
				"A partner app installation uses this workspace. Move or remove the installation before deleting it. You can keep the workspace archived.",
			);
		if (await hasProviderInstallationForWorkspace(queryDb(context), scope)) {
			throw refuseInstallation();
		}
		const proposals = await listOsCollaborationProposals(
			queryDb(context),
			workspace.organizationId,
			{ workspaceId: workspace.id, limit: 1 },
		);
		if (proposals.length > 0) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				WORKSPACE_REVIEW_HISTORY_MESSAGE,
			);
		}
		const shares = await listOsShareLinks(queryDb(context), {
			organizationId: workspace.organizationId,
			resourceType: "workspace",
			resourceId: workspace.id,
		});
		if (shares.some((share) => share.revokedAt === null)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This workspace still has share links. Turn them off, then delete it.",
			);
		}
		await assertRowDependentsClear(
			context,
			{
				kind: "workspace",
				id: workspace.id,
				orgId: workspace.organizationId,
				noun: "workspace",
				action: "deleted",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		let removed: boolean;
		try {
			removed = await deleteWorkspaceWithDocuments(
				queryDb(context),
				workspace,
				context.env.SKILL_ARTIFACTS,
				preferenceNamespace(workspace.organizationId),
			);
		} catch (error) {
			// An installation may have been attached after the preflight read.
			if (await hasProviderInstallationForWorkspace(queryDb(context), scope)) {
				throw refuseInstallation();
			}
			throw error;
		}
		if (!removed) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { deleted: true as const };
	},
);

const preferenceNamespace = (organizationId: string) =>
	`tedix-os-workspaces:${organizationId}`;

const purgeArchived = adminOs.workspaces.purgeArchived.handler(
	async ({ input, context }) =>
		purgeArchivedOsItems(context, input, {
			workspacePreferenceNamespace: preferenceNamespace(requireOrgId(context)),
		}),
);

const previewArchivedCleanup =
	adminOs.workspaces.previewArchivedCleanup.handler(
		async ({ input, context }) =>
			purgeArchivedOsItems(
				context,
				{ ...input, dryRun: true },
				{
					workspacePreferenceNamespace: preferenceNamespace(
						requireOrgId(context),
					),
				},
			),
	);

function requirePersonalUser(context: BaseContext): string {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.externalAgentPrincipalId ||
		context.tediId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Workspace favorites and recency require a human user session",
		);
	}
	return context.user.sub;
}

function mapPreference(input: {
	key: string;
	value: Record<string, JsonValue>;
	updatedAt: string | null;
}): OsWorkspacePreference | null {
	const parsed = OsWorkspacePreferenceSchema.safeParse({
		workspaceId: input.key,
		favorite:
			typeof input.value.favorite === "boolean" ? input.value.favorite : false,
		lastOpenedAt:
			typeof input.value.lastOpenedAt === "string"
				? input.value.lastOpenedAt
				: null,
		updatedAt: input.updatedAt,
	});
	return parsed.success ? parsed.data : null;
}

async function readPreference(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "organizationId">,
) {
	const row = await getUserConfig(queryDb(context), {
		userId: requirePersonalUser(context),
		namespace: preferenceNamespace(workspace.organizationId),
		key: workspace.id,
	});
	return row ? mapPreference(row) : null;
}

async function writePreference(
	context: BaseContext,
	workspace: Pick<OsWorkspaceRow, "id" | "organizationId">,
	value: { favorite: boolean; lastOpenedAt: string | null },
) {
	const row = await upsertUserConfig(queryDb(context), {
		userId: requirePersonalUser(context),
		namespace: preferenceNamespace(workspace.organizationId),
		key: workspace.id,
		value,
	});
	const preference = mapPreference(row);
	if (!preference) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Saved workspace preference could not be read",
		);
	}
	return preference;
}

const listPreferences = readOs.workspacePreferences.list.handler(
	async ({ context }) => {
		const organizationId = requireOrgId(context);
		const rows = await listUserConfigs(queryDb(context), {
			userId: requirePersonalUser(context),
			namespace: preferenceNamespace(organizationId),
			limit: 500,
		});
		return {
			items: rows.flatMap((row) => {
				const preference = mapPreference(row);
				return preference ? [preference] : [];
			}),
		};
	},
);

const setFavorite = readOs.workspacePreferences.setFavorite.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const current = await readPreference(context, workspace);
		return {
			preference: await writePreference(context, workspace, {
				favorite: input.favorite,
				lastOpenedAt: current?.lastOpenedAt ?? null,
			}),
		};
	},
);

const touch = readOs.workspacePreferences.touch.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const current = await readPreference(context, workspace);
		return {
			preference: await writePreference(context, workspace, {
				favorite: current?.favorite ?? false,
				lastOpenedAt: new Date().toISOString(),
			}),
		};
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
