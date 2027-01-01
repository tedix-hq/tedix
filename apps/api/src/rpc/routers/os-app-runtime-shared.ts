import { implement } from "@orpc/server";
import { osAppRuntimeContract } from "@tedix/api-contract/contracts/os-app-runtime";
import {
	verifyWorkspaceAppSession,
	type WorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import {
	loadAppRuntimeRevision,
	loadAppRuntimeDraft,
} from "../../services/os-app-runtime-code";
import { withAuth } from "../orpc-forwarded-identity";
import { withServiceAuth } from "../service-auth";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization, hasRequiredScope } from "../orpc-authorization";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";

export const os = implement(osAppRuntimeContract).$context<BaseContext>();
const authed = os.use(withAuth);
export const read = authed.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The collaborator graph resolves app interaction authority on every call; machines are scoped to an organization workspace.",
		},
		"apps:read",
	),
);
export const author = authed.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Preview requires the collaborator graph build role, rechecked by the handler.",
		},
		"apps:write",
	),
);
export const operate = authed.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The opened app session and collaborator graph are rechecked before executing a declared operation.",
		},
		"apps:write",
	),
);

/**
 * `organizationId`, when the caller already knows it from a signed session,
 * lets the app row load while access is checked; a wrong guess finds no app.
 */
export async function resolve(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string },
	organizationId?: string,
) {
	const early = organizationId
		? getOsGadget(queryDb(context), {
				organizationId,
				gadgetId: input.gadgetId,
			})
		: undefined;
	void early?.catch(() => {});
	const access =
		context.authType === "user" ||
		((context.authType === "tedi" || context.authType === "service-binding") &&
			context.tediId)
			? await requireWorkspaceCollaboratorAccess(
					context,
					input.workspaceId,
					"app.connect",
				)
			: null;
	const workspace =
		access?.workspace ?? (await requireWorkspace(context, input.workspaceId));
	const gadget =
		early && organizationId === workspace.organizationId
			? await early
			: await getOsGadget(queryDb(context), {
					organizationId: workspace.organizationId,
					gadgetId: input.gadgetId,
				});
	if (
		workspace.status !== "active" ||
		!gadget ||
		gadget.workspaceId !== workspace.id ||
		gadget.status !== "active" ||
		!gadget.currentRevisionId
	)
		throw createError(ErrorCodes.NOT_FOUND, "Workspace app unavailable");
	const creator = resolveCreator(context);
	const principal = { kind: creator.kind, id: creator.id };
	const role: WorkspaceAppSession["role"] = access?.role ?? "use";
	return {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
		gadgetId: gadget.id,
		revisionId: gadget.currentRevisionId,
		principal,
		role,
		// Organization owners and admins, or a private workspace's owner.
		workspaceAdmin: access?.canAdminister ?? false,
		actorUserId: context.user?.sub,
		actorPermissions: context.user?.permissions,
	};
}

export function load(
	context: BaseContext,
	scope: Awaited<ReturnType<typeof resolve>>,
	revisionId = scope.revisionId,
) {
	return loadAppRuntimeRevision(queryDb(context), scope, revisionId);
}

export const internal = os.use(withServiceAuth);

export async function openedSession(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string; session: string },
) {
	const { scope, session } = await verifiedSession(context, input);
	const code = session.proposalId
		? await loadAppRuntimeDraft(queryDb(context), scope, session.proposalId)
		: await load(context, scope, session.revisionId);
	if (
		code.digest !== session.codeDigest ||
		("sequence" in code && code.sequence !== session.proposalSequence)
	)
		throw createError(ErrorCodes.CONFLICT, "App code changed");
	return { scope, session, code };
}
/** The caller's current access checked against a signed session, without reading code. */
export async function verifiedSession(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string; session: string },
) {
	let session;
	try {
		session = await verifyWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			input.session,
		);
	} catch {
		throw createError(ErrorCodes.FORBIDDEN, "Invalid app session");
	}
	const scope = await resolve(context, input, session.organizationId);
	if (
		context.authType !== "user" &&
		(session.role === "build" || session.role === "owner") &&
		hasRequiredScope(context, "apps:write")
	)
		scope.role = "build";
	if (
		session.organizationId !== scope.organizationId ||
		session.workspaceId !== scope.workspaceId ||
		session.gadgetId !== scope.gadgetId ||
		session.principal.kind !== scope.principal.kind ||
		session.principal.id !== scope.principal.id ||
		session.actorUserId !== scope.actorUserId ||
		session.role !== scope.role ||
		(session.workspaceAdmin && !scope.workspaceAdmin) ||
		(!session.previewId && session.revisionId !== scope.revisionId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App session no longer matches caller access or revision",
		);
	return { scope, session };
}
