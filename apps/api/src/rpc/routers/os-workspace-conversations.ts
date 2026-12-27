import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { chatMoveVisibility } from "../../services/workspace-chat-destinations";
import { recordChatPlacementLesson } from "../../services/chat-placement-memory";
import { listWritableWorkspaceChatDestinations } from "@tedix/db/queries/os-workspace-access/batch-reads";
import { env } from "cloudflare:workers";
import {
	creditPeriodIsOpen,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import { sumRunCredits } from "@tedix/db/queries/billing/spending";
import {
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
} from "../../services/workspace-collaborator-access";
import { getRequestOrganizationMembership } from "../org-membership";
import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { queryDb } from "./workspace-request-context";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

type ChatAddress = { workspaceId: string; conversationId: string };
type ChatScope = { organizationId: string; workspaceId: string };

function conversationRuntime(context: BaseContext) {
	const runtime = (
		context.env as unknown as {
			WORKSPACE_RUNTIME?: {
				conversationRedirect(
					scope: ChatScope,
					id: string,
				): Promise<ChatAddress | null>;
				moveConversation(
					scope: ChatScope,
					id: string,
					targetWorkspaceId: string,
				): Promise<
					| { ok: true; destination: ChatAddress }
					| {
							ok: false;
							reason:
								| "missing"
								| "busy"
								| "different_destination"
								| "interrupted";
					  }
				>;
			};
		}
	).WORKSPACE_RUNTIME;
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable",
		);
	return runtime;
}

async function requireChatWorkspace(context: BaseContext, workspaceId: string) {
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
		{ collaborators: false },
	);
	if (workspace.organizationId !== requireOrgId(context))
		throw createError(ErrorCodes.NOT_FOUND, "Workspace not found");
	return workspace;
}

export const conversationMoveTargets = readOs.conversations.moveTargets.handler(
	async ({ context, input }) => {
		const source = await requireChatWorkspace(context, input.workspaceId);
		const workspaces = await listWritableWorkspaceChatDestinations(
			queryDb(context),
			source.organizationId,
			requireCollaboratorIdentity(context),
			context.authType === "user" ? "user" : "tedi",
		);
		return {
			items: workspaces
				.filter(({ id }) => id !== source.id)
				.map(({ id, name, description, updatedAt, visibility }) => ({
					id,
					name,
					description,
					updatedAt,
					visibilityNotice: chatMoveVisibility(source.visibility, visibility),
				}))
				.sort(
					(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
				),
		};
	},
);

export const conversationMove = authorOs.conversations.move.handler(
	async ({ context, input }) => {
		const [source, target] = await Promise.all([
			requireChatWorkspace(context, input.workspaceId),
			requireChatWorkspace(context, input.targetWorkspaceId),
		]);
		const visibilityNotice = chatMoveVisibility(
			source.visibility,
			target.visibility,
		);
		if (visibilityNotice && !input.confirmVisibility)
			throw createError(ErrorCodes.BAD_REQUEST, visibilityNotice);
		let result;
		try {
			result = await conversationRuntime(context).moveConversation(
				{ organizationId: source.organizationId, workspaceId: source.id },
				input.conversationId,
				target.id,
			);
		} catch (error) {
			console.error("Workspace chat move did not finish", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The move could not finish. Retry with the same destination.",
			);
		}
		if (result.ok) {
			if (context.authType === "user")
				await recordChatPlacementLesson(context, {
					organizationId: source.organizationId,
					userId: requireCollaboratorIdentity(context),
					outcome: input.proposal ? "accepted" : "manual",
					fromName: source.name,
					toName: target.name,
					reason: input.proposal?.reason,
				});
			return { destination: result.destination, visibilityNotice };
		}
		if (result.reason === "interrupted")
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The move could not finish. Retry with the same destination.",
			);
		if (result.reason === "missing")
			throw createError(ErrorCodes.NOT_FOUND, "Conversation not found");
		throw createError(
			ErrorCodes.CONFLICT,
			result.reason === "busy"
				? "Finish the reply, queued messages and pending decisions before moving this chat."
				: "This conversation is already moving or has moved to another workspace.",
		);
	},
);

export const conversationDeclineMove =
	authorOs.conversations.declineMove.handler(async ({ context, input }) => {
		if (context.authType !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person who was asked can decline a proposal",
			);
		const [source, target] = await Promise.all([
			requireChatWorkspace(context, input.workspaceId),
			requireChatWorkspace(context, input.targetWorkspaceId),
		]);
		return {
			recorded: await recordChatPlacementLesson(context, {
				organizationId: source.organizationId,
				userId: requireCollaboratorIdentity(context),
				outcome: "declined",
				fromName: source.name,
				toName: target.name,
				reason: input.reason,
			}),
		};
	});

export const conversationRedirect = readOs.conversations.redirect.handler(
	async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		requireCollaboratorIdentity(context);
		const initialWorkspace = await getOsWorkspace(queryDb(context), {
			organizationId,
			workspaceId: input.workspaceId,
		});
		if (!initialWorkspace) return { destination: null };
		const runtime = conversationRuntime(context);
		let destination = await runtime.conversationRedirect(
			{ organizationId, workspaceId: input.workspaceId },
			input.conversationId,
		);
		const seen = new Set<string>();
		while (destination) {
			const { workspaceId, conversationId } = destination;
			const key = `${workspaceId}:${conversationId}`;
			if (seen.has(key)) return { destination: null };
			seen.add(key);
			const next = await runtime.conversationRedirect(
				{ organizationId, workspaceId },
				conversationId,
			);
			if (next) {
				destination = next;
				continue;
			}
			try {
				const { workspace } = await requireWorkspaceCollaboratorAccess(
					context,
					workspaceId,
					"metadata.read",
					{ collaborators: false },
				);
				return {
					destination:
						workspace.organizationId === organizationId ? destination : null,
				};
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === ErrorCodes.FORBIDDEN ||
						error.code === ErrorCodes.NOT_FOUND)
				)
					return { destination: null };
				throw error;
			}
		}
		return { destination: null };
	},
);

export const workspaceConversationCharges =
	authed.workspaces.conversationCharges
		.use(AUTHZ.billingRead)
		.handler(async ({ context, input }) => {
			const organizationId = requireOrgId(context);
			const { workspace, callerId } = await requireWorkspaceCollaboratorAccess(
				context,
				input.workspaceId,
				"app.chat",
			);
			const membership =
				context.authType === "user" &&
				workspace.organizationId === organizationId
					? await getRequestOrganizationMembership(
							context,
							organizationId,
							callerId,
						)
					: null;
			if (membership?.status !== "active")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Active workspace membership required",
				);

			const now = new Date().toISOString();
			const pool = await getCreditPoolSnapshot(context.db, {
				organizationId,
				now,
			});
			if (!pool || !creditPeriodIsOpen(pool, now))
				return { periodStart: null, credits: 0, chargeCount: 0 };

			const runtime = (
				env as unknown as {
					WORKSPACE_RUNTIME?: {
						listConversationTurnIds(
							scope: { organizationId: string; workspaceId: string },
							conversationId: string,
						): Promise<string[]>;
					};
				}
			).WORKSPACE_RUNTIME;
			if (!runtime)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace runtime unavailable",
				);
			const runIds = await runtime.listConversationTurnIds(
				{ organizationId, workspaceId: workspace.id },
				input.conversationId,
			);
			const charges = await sumRunCredits(context.db, {
				organizationId,
				runIds,
				workspaceChat: {
					workspaceId: workspace.id,
					periodStart: pool.periodStart,
				},
			});
			return { periodStart: pool.periodStart, ...charges };
		});
