import type {
	AppDraftRoomScopeSchema,
	AppDraftRoomSubmissionSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import type { z } from "zod";
import { requestAppDraftRoom } from "../../services/os-app-draft-room";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope } from "../orpc-authorization";
import { resolve } from "./os-app-runtime-shared";
import { queryDb, resolveCreator } from "./workspace-request-context";

export async function requireBuilder(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string },
) {
	const scope = await resolve(context, input);
	if (
		((context.authType === "user" || context.tediId) &&
			scope.role !== "build") ||
		!hasRequiredScope(context, "apps:write")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App edits require a workspace builder",
		);
	// Only author procedures call this helper, after the machine write-scope gate.
	scope.role = "build";
	return scope;
}

export async function requireDraft(
	context: BaseContext,
	scope: Awaited<ReturnType<typeof resolve>>,
	proposalId: string,
	expectedSequence?: number,
	allowMerged = false,
) {
	const proposal = await getOsCollaborationProposal(queryDb(context), {
		organizationId: scope.organizationId,
		proposalId,
	});
	if (
		!proposal ||
		proposal.workspaceId !== scope.workspaceId ||
		proposal.documentId !== scope.gadgetId ||
		proposal.documentType !== "gadget"
	)
		throw createError(ErrorCodes.NOT_FOUND, "App draft not found");
	if (
		proposal.sequence !== expectedSequence ||
		!["open", "accepted", ...(allowMerged ? ["merged"] : [])].includes(
			proposal.status,
		)
	)
		throw createError(ErrorCodes.CONFLICT, "Draft changed or is closed");
	try {
		const content = OsAppDraftContentSchema.parse(JSON.parse(proposal.content));
		return { ...proposal, content };
	} catch {
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"This saved app draft is incompatible with the current format. Create a new draft from the latest app revision.",
		);
	}
}

export async function accessDraftRoom(
	context: BaseContext,
	input: z.infer<typeof AppDraftRoomScopeSchema> & {
		submission?: z.infer<typeof AppDraftRoomSubmissionSchema>;
	},
) {
	const scope = await requireBuilder(context, input);
	const proposal = await requireDraft(
		context,
		scope,
		input.proposalId,
		input.expectedSequence,
	);
	if (
		proposal.status !== "open" ||
		proposal.baseRevisionId !== input.expectedRevisionId
	)
		throw createError(ErrorCodes.CONFLICT, "Draft changed or is closed");
	const organization = await getOrganizationProfile(
		queryDb(context),
		scope.organizationId,
	);
	if (!organization?.slug)
		throw createError(ErrorCodes.NOT_FOUND, "Organization unavailable");
	return requestAppDraftRoom({
		rooms: context.env.APP_DRAFT_ROOM,
		env: context.env,
		organizationId: scope.organizationId,
		tenantSlug: organization.slug,
		workspaceId: scope.workspaceId,
		gadgetId: scope.gadgetId,
		proposalId: proposal.id,
		baseRevisionId: proposal.baseRevisionId,
		sequence: proposal.sequence,
		content: proposal.content,
		actor: context.ownerHostSessionId
			? { kind: "external_agent", id: context.ownerHostSessionId }
			: resolveCreator(context),
		...(input.submission ? { submission: input.submission } : {}),
	});
}
