import { call } from "@orpc/server";
import {
	APP_DRAFT_WAITS_FOR_CARD,
	type WorkspaceDiscardAppDraft,
	WorkspaceDiscardAppDraftSchema,
	WorkspacePublishAppDraftSchema,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import { workspaceHighestApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { getOsGadget } from "@tedix/db/queries/os-workspaces/gadgets";
import { workspaceSenderContext } from "./workspace-sender";

/** A trusted, live-checked sender assertion, not a token or browser click. */
async function senderContext(
	env: CloudflareEnv,
	request: WorkspaceDiscardAppDraft,
	options: { needsAuto: boolean },
) {
	const { context, workspace } = await workspaceSenderContext(
		env,
		request,
		"workspace-app-draft",
	);
	const [proposal, app] = await Promise.all([
		getOsCollaborationProposal(context.db, request),
		getOsGadget(context.db, {
			organizationId: request.organizationId,
			gadgetId: request.appId,
		}),
	]);
	if (options.needsAuto && workspaceHighestApprovalMode(workspace) !== "auto")
		throw new Error(
			`This workspace's agent access does not allow publishing app changes without asking. ${APP_DRAFT_WAITS_FOR_CARD}`,
		);
	if (
		!proposal ||
		proposal.workspaceId !== request.workspaceId ||
		proposal.documentId !== request.appId ||
		proposal.sourceKind !== "chat" ||
		proposal.sourceId !== request.conversationId ||
		proposal.sourceAttestationVersion !== 1 ||
		proposal.sequence !== request.expectedSequence
	)
		throw new Error("Draft changed or was not staged by this conversation");
	if (!app) throw new Error("App not found in this workspace");
	// The existing author procedures still derive and enforce build access.
	return { context, app };
}

/** Dedicated service capability: sender/turn assertions come only from the store. */
export async function publishWorkspaceAppDraft(
	env: CloudflareEnv,
	input: unknown,
) {
	const request = WorkspacePublishAppDraftSchema.parse(input);
	const { context, app } = await senderContext(env, request, {
		needsAuto: true,
	});
	const { createOsAppRuntimeRouter } =
		await import("../rpc/routers/os-app-runtime");
	const result = await call(
		createOsAppRuntimeRouter().acceptEdit,
		{
			workspaceId: request.workspaceId,
			gadgetId: request.appId,
			proposalId: request.proposalId,
			expectedSequence: request.expectedSequence,
			rationale: request.rationale,
		},
		{ context },
	);
	return {
		id: app.id,
		name: app.name,
		revision: result.revision.revision,
		revisionId: result.revision.id,
	};
}

/** Discards the sender's own conversation draft through the card's procedure. */
export async function discardWorkspaceAppDraft(
	env: CloudflareEnv,
	input: unknown,
) {
	const request = WorkspaceDiscardAppDraftSchema.parse(input);
	const { context } = await senderContext(env, request, { needsAuto: false });
	const { osCollaborationProcedures } =
		await import("../rpc/routers/os-workspace-collaboration");
	await call(
		osCollaborationProcedures.reject,
		{
			proposalId: request.proposalId,
			expectedSequence: request.expectedSequence,
			rationale: "Discarded in the chat at the person's request",
		},
		{ context },
	);
}
