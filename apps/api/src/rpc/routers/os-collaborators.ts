import { implement } from "@orpc/server";
import { osCollaboratorsContract } from "@tedix/api-contract/contracts/os-collaborators";
import { createCoreStore } from "@tedix/db/core-store/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { searchOrganizationPeople } from "@tedix/db/queries/os-collaborators/people";
import { dismissOsSharedWorkspace } from "@tedix/db/queries/os-collaborators/shared-workspaces";
import {
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
} from "@tedix/db/queries/os-workspace-events";
import { readWorkspaceSessionRole } from "@tedix/db/queries/os-workspace-access/roles";
import { sleep } from "@tedix/worker-kit/sleep";
import {
	subscribeToChangeSignal,
	type WorkChangeSubscription,
} from "../../services/work-change-signal";

import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import {
	setWorkspaceCollaboratorRole,
	updateWorkspaceShareLink,
} from "../../services/os-workspace-collaborators";
import {
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
} from "../../services/workspace-collaborator-access";
import {
	getWorkspacePresenceIdentity,
	openWorkspaceAsCollaborator,
} from "../../services/workspace-collaborator-open";
import {
	answerAccessRequest,
	askForAccess,
	listMyAccessRequests,
} from "../../services/access-requests";
import {
	addWorkspaceCollaborator,
	copyWorkspaceShareLink,
	createWorkspaceShareLink,
	leaveWorkspace,
	listSharedWorkspaces,
	listWorkspaceSharing,
	previewWorkspaceRemoval,
	removeWorkspaceAccess,
	workspaceLeaveStatus,
} from "../../services/workspace-sharing";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";

const os = implement(osCollaboratorsContract).$context<BaseContext>();

/**
 * Collaborators act across organizations as themselves, so authority is the
 * workspace's permission graph, checked inside each handler, not the caller's
 * organization role. Machine principals are refused by
 * `requireCollaboratorIdentity`.
 */
const collaborator = os.use(withAuth);
const access = collaborator.access
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in human and rechecks their workspace permission graph.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const access = await requireWorkspaceCollaboratorAccess(
			context,
			input.workspaceId,
			"metadata.read",
		);
		return { role: access.role!, leave: workspaceLeaveStatus(access) };
	});
/** Recheck even if the signal is lost or the writer has no signal binding. */
const EVENT_RECHECK_MS = 10_000;
const EVENT_PAGE_LIMIT = 50;

const events = collaborator.events
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in human and rechecks their workspace permission graph on wake, so revoked access ends the stream.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context, signal }) => {
		const db = coreQueryDb(context.env);
		const full = () =>
			requireWorkspaceCollaboratorAccess(
				context,
				input.workspaceId,
				"metadata.read",
			);
		const { callerId, workspace } = await full();
		// External collaborators read the owner's hints, not their own org's.
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: input.workspaceId,
		};
		// A revoke advances the role fence. Recheck it before reading on wake.
		const check = async () => {
			if (context.authType !== "user") return void (await full());
			const role = await readWorkspaceSessionRole(
				db,
				input.workspaceId,
				callerId,
			);
			if (!operationAllowed(role, "metadata.read"))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"You don't have access to this workspace",
				);
		};
		if (input.after === undefined) {
			return {
				cursor: await getLatestOsWorkspaceEventCursor(db, scope),
				kinds: [],
			};
		}
		const { after, workspaceId } = input;
		const waitMs = input.waitMs ?? 20_000;
		const deadline = Date.now() + waitMs;
		let subscription = waitMs
			? await subscribeToChangeSignal(context.env, { workspaceId })
			: null;
		try {
			for (;;) {
				signal?.throwIfAborted();
				const found = await listOsWorkspaceEventsAfter(db, {
					...scope,
					after,
					limit: EVENT_PAGE_LIMIT,
				});
				const last = found.at(-1);
				if (last) {
					return {
						cursor: last.cursor,
						kinds: [...new Set(found.map((event) => event.kind))],
					};
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) return { cursor: after, kinds: [] };

				const delay = Math.min(remaining, EVENT_RECHECK_MS);
				if (subscription) {
					if ((await subscription.next(delay, signal)) === "closed") {
						subscription.close();
						subscription = null;
					}
				} else {
					await sleep(delay, signal);
				}
				await check();
			}
		} finally {
			subscription?.close();
		}
	});

/** How often an open stream sends a sign of life and rechecks a quiet workspace. */
const STREAM_HEARTBEAT_MS = 25_000;
/** A screen resumes from its cursor when a stream ends, so none has to stay forever. */
const STREAM_LIFETIME_MS = 60 * 60_000;

/**
 * The same hints as `events`, pushed over one open response. The first item
 * says the stream is live. Each heartbeat also rechecks access and reads for
 * hints whose signal was lost, so the screen itself never has to ask.
 */
const watchEvents = collaborator.watchEvents
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in human and rechecks their workspace permission graph on every wake and heartbeat, so revoked access ends the stream.",
			},
			"apps:read",
		),
	)
	.handler(async function* ({ input, context, signal }) {
		if (context.authType !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Live updates are for signed-in people",
			);
		const { workspaceId } = input;
		const expiresAt = context.user?.exp;
		let subscription: WorkChangeSubscription | null = null;
		// The request's store closes after response headers, and this body runs
		// once the response is read, so every read here uses the stream's own.
		const store = await createCoreStore(context.env);
		try {
			const access = await requireWorkspaceCollaboratorAccess(
				{ ...context, db: store.db },
				workspaceId,
				"metadata.read",
			);
			// External collaborators read the owner's hints, not their own org's.
			const scope = {
				organizationId: access.workspace.organizationId,
				workspaceId,
			};
			let { role } = access;
			subscription = await subscribeToChangeSignal(context.env, {
				workspaceId,
			});
			let cursor =
				input.after ?? (await getLatestOsWorkspaceEventCursor(store.db, scope));
			yield { cursor, kinds: [] };
			const deadline = Date.now() + STREAM_LIFETIME_MS;
			while (Date.now() < deadline) {
				if (expiresAt && expiresAt * 1000 <= Date.now()) return;
				const found = await listOsWorkspaceEventsAfter(store.db, {
					...scope,
					after: cursor,
					limit: EVENT_PAGE_LIMIT,
				});
				const current = await readWorkspaceSessionRole(
					store.db,
					workspaceId,
					access.callerId,
				);
				if (!operationAllowed(current, "metadata.read"))
					throw createError(
						ErrorCodes.FORBIDDEN,
						"You don't have access to this workspace",
					);
				const kinds = new Set(found.map((event) => event.kind));
				// Leaving an organization changes a role without a workspace event.
				if (current !== role) kinds.add("access");
				role = current;
				cursor = found.at(-1)?.cursor ?? cursor;
				if (kinds.size) yield { cursor, kinds: [...kinds] };
				if (found.length === EVENT_PAGE_LIMIT) continue;
				let wake: "changed" | "closed" | "timeout" = "timeout";
				if (subscription)
					wake = await subscription.next(STREAM_HEARTBEAT_MS, signal);
				else await sleep(EVENT_RECHECK_MS, signal);
				if (wake === "closed") return;
				if (wake === "timeout") yield { cursor, kinds: [] };
			}
		} finally {
			subscription?.close();
			await store.close();
		}
	});

const open = collaborator.open
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human and computes their role from stored edges before reading.",
			},
			"apps:read",
		),
	)
	.handler(({ input, context }) => openWorkspaceAsCollaborator(context, input));

const presence = collaborator.presence
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires presence.read and returns only an allowlisted roster identity.",
			},
			"apps:read",
		),
	)
	.handler(({ input, context }) =>
		getWorkspacePresenceIdentity(context, input.workspaceId),
	);

const list = collaborator.list
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human and computes their role from stored edges before reading.",
			},
			"apps:read",
		),
	)
	.handler(({ input, context }) =>
		listWorkspaceSharing(context, input.workspaceId),
	);

/**
 * Suggestions for inviting by name. It reads the caller's own organization
 * only, which the request cannot name, and needs the permission the Team page
 * needs to list the same people.
 */
const suggestPeople = collaborator.suggestPeople
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		const userId = requireCollaboratorIdentity(context);
		return {
			people: await searchOrganizationPeople(coreQueryDb(context.env), {
				organizationId: requireOrgId(context, "people suggestions"),
				query: input.query,
				excludeUserId: userId,
				limit: input.limit,
			}),
		};
	});

const add = collaborator.add
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human with the build role (or the owner) and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => ({
		collaborator: await addWorkspaceCollaborator(context, input),
	}));

const createLink = collaborator.createLink
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human with the build role (or the owner) and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(({ input, context }) => createWorkspaceShareLink(context, input));

const setRole = collaborator.setRole
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human who is the workspace owner or an owner or admin of its organization, and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => ({
		affected: await setWorkspaceCollaboratorRole(context, input),
	}));

const updateLink = collaborator.updateLink
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human who is the workspace owner or an owner or admin of its organization, and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(({ input, context }) => updateWorkspaceShareLink(context, input));

const copyLink = collaborator.copyLink
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human with the build role (or the owner) and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(({ input, context }) => copyWorkspaceShareLink(context, input));

const previewRemove = collaborator.previewRemove
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human and computes their role from stored edges before reading.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => ({
		affected: await previewWorkspaceRemoval(context, input),
	}));

const remove = collaborator.remove
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human with the build role (or the owner) and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => ({
		affected: await removeWorkspaceAccess(context, input),
	}));

const leave = collaborator.leave
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human who can open the workspace and removes only that person's own access.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => {
		await leaveWorkspace(context, input);
		return { left: true as const };
	});

const listShared = collaborator.listShared
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human and computes their role from stored edges before reading.",
			},
			"apps:read",
		),
	)
	.handler(({ context }) => listSharedWorkspaces(context));

const dismissShared = collaborator.dismissShared
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Access is the workspace permission graph: the handler requires a signed-in human with the build role (or the owner) and never grants above the caller's role.",
			},
			"apps:write",
		),
	)
	.handler(async ({ input, context }) => {
		const userId = requireCollaboratorIdentity(context);
		await dismissOsSharedWorkspace(coreQueryDb(context.env), {
			workspaceId: input.workspaceId,
			userId,
			now: new Date().toISOString(),
		});
		return { dismissed: true as const };
	});

const askAccess = collaborator.askAccess
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires an active member of the organization and only sends a request; it gives no access.",
			},
			"apps:write",
		),
	)
	.handler(({ input, context }) => askForAccess(context, input));

const accessRequests = collaborator.accessRequests
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler lists only requests the signed-in person decides.",
			},
			"apps:read",
		),
	)
	.handler(async ({ context }) => ({
		items: await listMyAccessRequests(context),
	}));

const answerAccess = collaborator.answerAccess
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler finds a request only for the person who decides it, and giving access runs the same checked operation as Share.",
			},
			"apps:write",
		),
	)
	.handler(({ input, context }) => answerAccessRequest(context, input));

export const osCollaboratorsContractRouter = os.router({
	askAccess,
	accessRequests,
	answerAccess,
	access,
	events,
	watchEvents,
	open,
	presence,
	list,
	suggestPeople,
	add,
	createLink,
	setRole,
	updateLink,
	copyLink,
	previewRemove,
	remove,
	leave,
	listShared,
	dismissShared,
});
