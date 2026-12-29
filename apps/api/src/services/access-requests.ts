import type { OsAccessRequest } from "@tedix/api-contract/schemas/os-collaborators";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import type { OsShareFileRole } from "@tedix/api-contract/schemas/os-share-links";
import {
	type AccessRequestRow,
	listAccessRequestsToDecide,
	moveAccessRequest,
	openAccessRequest,
} from "@tedix/db/queries/access-requests";
import {
	listOsWorkspaceOrganizationMemberRoles,
	listTedixPeople,
} from "@tedix/db/queries/os-collaborators/people";
import { isOsShareLinkInvitee } from "@tedix/db/queries/os-share-guests";
import { getOsShareLinkByPublicId } from "@tedix/db/queries/os-shares";
import { loadWorkspaceAccess } from "@tedix/db/queries/os-workspace-access/load-access";
import { osWorkspaceDisplayName } from "@tedix/db/queries/os-workspaces/display-name";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { announceShareRecipient } from "@tedix/db/queries/shares-received";
import type { OsCollaboratorRole } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	shareAccessDecider,
	workspaceAccessDecider,
} from "../lib/access-decider";
import { isActive, sharedFileRole } from "../lib/os-share-guest-access";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { requireOrgId } from "../rpc/org-scope";
import { resolveOsWorkspaceOwnerCandidate } from "./os-workspace-visibility";
import { shareLinkPath } from "./share-senders";
import { notifyAccessRequested } from "./workspace-share-push";
import { addWorkspaceCollaborator } from "./workspace-sharing";

const REQUEST_LIMIT = 50;

/** The person asking or answering, also when their own agent does it for them. */
async function requirePerson(context: BaseContext): Promise<string> {
	const userId = await resolveOsWorkspaceOwnerCandidate(context);
	if (!userId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a person signed in to Tedix can ask for or give access",
		);
	return userId;
}

const nobodyDecides = () =>
	createError(
		ErrorCodes.BAD_REQUEST,
		"Nobody can answer this here. Ask an owner or admin of your organization.",
	);

export async function askForAccess(
	context: BaseContext,
	input: {
		workspaceId?: string;
		role: OsCollaboratorRole;
		publicId?: string;
		fileRole: OsShareFileRole;
	},
): Promise<{ askedAt: string; isNew: boolean }> {
	const requesterUserId = await requirePerson(context);
	const organizationId = requireOrgId(context);
	const db = context.db;
	const [member] = await listOsWorkspaceOrganizationMemberRoles(db, {
		organizationId,
		userIds: [requesterUserId],
	});
	if (!member)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only members of this organization can ask for access",
		);
	const target = input.publicId
		? await shareTarget(
				context,
				organizationId,
				{ publicId: input.publicId, fileRole: input.fileRole },
				requesterUserId,
			)
		: await workspaceTarget(context, organizationId, input, requesterUserId);
	const { title, ...request } = target;
	const opened = await openAccessRequest(db, {
		...request,
		organizationId,
		requesterUserId,
	});
	if (opened.isNew) {
		await announceShareRecipient(db, organizationId, {
			subject: request.deciderUserId,
			email: null,
		});
		const [requester] = await listTedixPeople(db, [requesterUserId]);
		// Best effort: the request waits in the Inbox either way.
		await notifyAccessRequested(context, db, {
			organizationId,
			deciderUserId: request.deciderUserId,
			requesterName: requester?.name ?? requester?.email ?? null,
			title,
			tag: `${request.resourceType}:${request.resourceId}`,
		}).catch((error: unknown) =>
			console.warn("os_access_request_push_failed", {
				exception: safeExceptionTopology(error),
			}),
		);
	}
	return opened;
}

async function workspaceTarget(
	context: BaseContext,
	organizationId: string,
	input: { workspaceId?: string; role: OsCollaboratorRole },
	requesterUserId: string,
) {
	const workspace = await getOsWorkspace(context.db, {
		organizationId,
		workspaceId: input.workspaceId!,
	});
	if (!workspace)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"You can ask only inside your own organization. Contact the person who gave you this address.",
		);
	const { role } = await loadWorkspaceAccess(
		context.db,
		workspace,
		requesterUserId,
	);
	if (role === "build" || role === input.role)
		throw createError(ErrorCodes.BAD_REQUEST, "You already have this access");
	const deciderUserId = workspaceAccessDecider(workspace);
	if (!deciderUserId) throw nobodyDecides();
	return {
		resourceType: "workspace" as const,
		resourceId: workspace.id,
		role: input.role,
		deciderUserId,
		title: osWorkspaceDisplayName(workspace.name),
	};
}

async function shareTarget(
	context: BaseContext,
	organizationId: string,
	{ publicId, fileRole }: { publicId: string; fileRole: OsShareFileRole },
	requesterUserId: string,
) {
	const link = await getOsShareLinkByPublicId(context.db, publicId);
	if (
		!link ||
		link.organizationId !== organizationId ||
		!isActive(link, new Date().toISOString())
	)
		throw createError(ErrorCodes.NOT_FOUND, "This link does not open anything");
	const [requester] = await listTedixPeople(context.db, [requesterUserId]);
	const invited = await isOsShareLinkInvitee(context.db, {
		link,
		userId: requesterUserId,
		email: requester?.email ?? null,
	});
	const role =
		fileRole === "view" || link.resourceType !== "output" ? null : fileRole;
	const has = invited
		? await sharedFileRole(context.db, {
				organizationId,
				outputId: link.resourceId,
				userId: requesterUserId,
			})
		: null;
	if (
		link.access !== "invited" ||
		(invited && (role === null || has === "edit" || has === role))
	)
		throw createError(ErrorCodes.BAD_REQUEST, "You already have this access");
	const deciderUserId = await shareAccessDecider(context.db, link);
	if (!deciderUserId) throw nobodyDecides();
	return {
		resourceType: "share" as const,
		resourceId: link.id,
		role,
		deciderUserId,
		title: "a shared file",
	};
}

/** What a request or its answer is about, as its reader may see it. */
export function accessRequestTarget(row: AccessRequestRow) {
	if (row.resourceType === "workspace")
		return {
			kind: "workspace" as const,
			title: osWorkspaceDisplayName(row.workspaceName ?? ""),
			path: `/workspace/${row.resourceId}`,
		};
	const title =
		row.outputTitle ?? row.gadgetName ?? outputFolderName(row.folderPath);
	return {
		kind: row.gadgetName ? ("app" as const) : ("file" as const),
		title,
		path: shareLinkPath(row.publicId ?? "", title),
	};
}

export async function listAccessRequests(
	context: BaseContext,
	person: { organizationId: string; readerIds: readonly string[] },
): Promise<OsAccessRequest[]> {
	const rows = await listAccessRequestsToDecide(context.db, person, {
		limit: REQUEST_LIMIT,
	});
	const people = new Map(
		(
			await listTedixPeople(
				context.db,
				rows.map((row) => row.requesterUserId),
			)
		).map((row) => [row.userId, row]),
	);
	return rows.map((row) => {
		const from = people.get(row.requesterUserId);
		return {
			id: row.id,
			from: { name: from?.name ?? null, email: from?.email ?? null },
			...accessRequestTarget(row),
			role: row.role,
			askedAt: row.askedAt,
		};
	});
}

export async function listMyAccessRequests(context: BaseContext) {
	return listAccessRequests(context, {
		organizationId: requireOrgId(context),
		readerIds: [await requirePerson(context)],
	});
}

/**
 * Only the person a request went to finds it here. Giving access runs the
 * same operation as Share, so its own checks decide once more.
 */
export async function answerAccessRequest(
	context: BaseContext,
	input: { requestId: string; give: boolean },
): Promise<{ status: "given" | "declined" }> {
	const deciderUserId = await requirePerson(context);
	const organizationId = requireOrgId(context);
	const db = context.db;
	const [request] = await listAccessRequestsToDecide(
		db,
		{ organizationId, readerIds: [deciderUserId] },
		{ limit: 1, id: input.requestId },
	);
	const status = input.give ? ("given" as const) : ("declined" as const);
	const gone = () =>
		createError(
			ErrorCodes.NOT_FOUND,
			"This request is no longer open. It was answered, or what it asks for is gone.",
		);
	if (!request) throw gone();
	const move = (
		from: "open" | "given" | "declined",
		to: "open" | "given" | "declined",
		tell: boolean,
	) =>
		moveAccessRequest(db, {
			organizationId,
			id: request.id,
			from,
			to,
			tell,
		});
	// New access comes with its own "shared with you" notice; more access to a
	// workspace the person has does not.
	if (
		!(await move(
			"open",
			status,
			!input.give || !["use", null].includes(request.role),
		))
	)
		throw gone();
	if (input.give) {
		try {
			const [requester] = await listTedixPeople(db, [request.requesterUserId]);
			const [member] = await listOsWorkspaceOrganizationMemberRoles(db, {
				organizationId,
				userIds: [request.requesterUserId],
			});
			if (!requester?.email || !member)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This person is no longer in your organization",
				);
			if (request.resourceType === "workspace")
				await addWorkspaceCollaborator(context, {
					workspaceId: request.resourceId,
					email: requester.email,
					role: request.role === "build" ? "build" : "use",
				});
			else {
				const { inviteToShareLink } =
					await import("../rpc/routers/share-invitees");
				await inviteToShareLink(context, {
					shareId: request.resourceId,
					email: requester.email,
					...(request.role === "comment" || request.role === "edit"
						? { fileRole: request.role }
						: {}),
				});
			}
		} catch (error) {
			await move(status, "open", false);
			throw error;
		}
	}
	for (const subject of [request.requesterUserId, deciderUserId])
		await announceShareRecipient(db, organizationId, { subject, email: null });
	return { status };
}
