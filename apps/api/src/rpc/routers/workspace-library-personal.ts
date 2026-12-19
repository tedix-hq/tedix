import {
	saveConversationWorkspace,
	workspacePlacementId,
} from "../../services/workspace-document-placement";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import {
	choosePersonalOsWorkspace,
	getOsWorkspaceByName,
	getPersonalOsWorkspace,
	listPersonalOsWorkspaces,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { mapWorkspace } from "./workspace-mappers";
import { resolveOsWorkspaceOwnerCandidate } from "../../services/os-workspace-visibility";
import { resolveKernelConversationAccess } from "../../kernel/conversation-access";
import {
	DEFAULT_OS_WORKSPACE_NAME,
	ensureDefaultOsWorkspace,
	getChatsOsWorkspace,
} from "../../services/os-default-workspace";
import {
	authorOs,
	creator,
	queryDb,
	requirePrivateOwner,
	rethrowNameConflict,
} from "./workspace-library-guards";
import { requirePersonalUser } from "./workspace-library-preferences";

/**
 * The calling member's own private workspace. Chats with a picked tedi run
 * in it, so the chat page asks for it before it opens the connection.
 */
export const personal = authorOs.workspaces.personal.handler(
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

export const choosePersonal = authorOs.workspaces.choosePersonal.handler(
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
export const createFromConversation =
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
