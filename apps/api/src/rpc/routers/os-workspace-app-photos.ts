import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { WORKSPACE_PHOTO_UPLOAD_CAPABILITY } from "@tedix/api-contract/schemas/workspace-files";
import { readWorkspaceFileManifest } from "../../lib/workspace-file-manifest";
import { loadAppRuntimeManifest } from "../../services/os-app-runtime-code";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { getRequestOrganizationMembership } from "../org-membership";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { verifiedSession } from "./os-app-runtime-shared";
import { publishWorkspaceFile } from "./os-workspace-file-publish";
import {
	createWorkspaceFileUpload,
	missingWorkspaceFile,
} from "./os-workspace-file-upload";
import { queryDb } from "./workspace-request-context";

const photo = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT))
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an active member with a matching published app session and photo capability can upload.",
			},
			"apps:write",
		),
	).resources;

async function requireAppPhotoAccess(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string; session: string },
) {
	const userId = context.user?.sub;
	const denied = () =>
		createError(ErrorCodes.FORBIDDEN, "App photo upload is unavailable");
	if (context.authType !== "user" || !userId) throw denied();
	const { scope, session } = await verifiedSession(context, input);
	if (
		scope.organizationId !== context.organizationId ||
		scope.principal.kind !== "user" ||
		scope.principal.id !== userId ||
		session.previewId ||
		session.proposalId ||
		!["owner", "build", "use"].includes(scope.role)
	)
		throw denied();
	const [member, { manifest }] = await Promise.all([
		getRequestOrganizationMembership(context, scope.organizationId, userId),
		loadAppRuntimeManifest(queryDb(context), scope, scope.revisionId),
	]);
	if (
		member?.status !== "active" ||
		!manifest.capabilities.includes(WORKSPACE_PHOTO_UPLOAD_CAPABILITY)
	)
		throw denied();
	return { ...scope, userId };
}

export const requestAppPhotoUpload = photo.requestAppPhotoUpload.handler(
	async ({ input, context }) => {
		const scope = await requireAppPhotoAccess(context, input);
		return createWorkspaceFileUpload(
			context,
			{ organizationId: scope.organizationId, id: scope.workspaceId },
			{
				workspaceId: scope.workspaceId,
				filename: input.filename,
				mimeType: input.mimeType,
				size: input.size,
				appPhoto: { gadgetId: scope.gadgetId, revisionId: scope.revisionId },
			},
		);
	},
);

export const confirmAppPhotoUpload = photo.confirmAppPhotoUpload.handler(
	async ({ input, context }) => {
		const scope = await requireAppPhotoAccess(context, input);
		const manifest = await readWorkspaceFileManifest(
			context.env,
			scope.organizationId,
			scope.workspaceId,
			input.resourceId,
		);
		if (
			!manifest ||
			manifest.appPhoto?.gadgetId !== scope.gadgetId ||
			manifest.appPhoto.revisionId !== scope.revisionId ||
			manifest.createdByKind !== "user" ||
			manifest.createdById !== scope.userId
		)
			missingWorkspaceFile();
		await publishWorkspaceFile(context, manifest, true, input.parts);
		return { outputId: manifest.resourceId };
	},
);
