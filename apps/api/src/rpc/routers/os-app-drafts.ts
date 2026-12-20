import { validateAppSource } from "../../services/os-app-validation";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { call as callProcedure, ORPCError } from "@orpc/server";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetRevisionSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import {
	rebaseOsAppDraft,
	createOsCollaborationProposal,
} from "@tedix/db/queries/os-workspaces/collaboration";
import {
	OsAppDraftConflictError,
	OsAppEditMatchError,
	proposeOsAppFileEdits,
} from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import { env } from "cloudflare:workers";
import { mapCollaborationProposal } from "./workspace-mappers";
import {
	mergeAppFiles,
	mergeAppText,
	hasAppConflictMarkers,
} from "@tedix/api-contract/utils/app-draft-merge";
import { loadAppRuntimeDraft } from "../../services/os-app-runtime-code";
import { createError, ErrorCodes } from "../orpc";
import {
	accessDraftRoom,
	requireBuilder,
	requireDraft,
} from "./os-app-draft-access";
import {
	queryDb,
	resolveCollaborationSource,
	resolveProducer,
	callerHomeTurn,
} from "./workspace-request-context";
import { author, load } from "./os-app-runtime-shared";

export { requireBuilder } from "./os-app-draft-access";

export const draft = author.draft.handler(async ({ context, input }) => {
	const scope = await requireBuilder(context, input);
	const code = await loadAppRuntimeDraft(
		queryDb(context),
		{
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			gadgetId: scope.gadgetId,
		},
		input.proposalId,
	);
	const session = await mintWorkspaceAppSession(
		context.env.SECRETS_MASTER_KEY,
		{
			...scope,
			revisionId: code.revisionId,
			previewId: input.proposalId,
			proposalId: input.proposalId,
			proposalSequence: code.sequence,
			revision: code.revision,
			config: code.config,
			compatibilityDate: code.compatibilityDate,
			grants: code.grants,
			codeDigest: code.digest,
		},
	);
	return {
		session: session.token,
		expiresAt: session.expiresAt,
		role: scope.role,
		revisionId: code.revisionId,
	};
});
export const readDraftRoom = author.readDraftRoom.handler(
	async ({ context, input }) =>
		(await accessDraftRoom(context, input)).snapshot,
);
export const submitDraftChange = author.submitDraftChange.handler(
	async ({ context, input }) => {
		const result = await accessDraftRoom(context, input);
		if (!result.result)
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Shared edit result unavailable",
			);
		return { result: result.result, snapshot: result.snapshot };
	},
);
export const mergeDraft = author.mergeDraft.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const proposal = await requireDraft(
			context,
			scope,
			input.proposalId,
			input.expectedSequence,
		);
		const base = await load(context, scope, proposal.baseRevisionId);
		const main = await load(context, scope);
		const draft = OsAppDraftContentSchema.parse(JSON.parse(proposal.content));
		const merged = mergeAppFiles(base.files, draft.files, main.files);
		const manifest = mergeAppText(
			JSON.stringify(base.manifest, null, 2),
			JSON.stringify(draft.manifest, null, 2),
			JSON.stringify(main.manifest, null, 2),
		);
		return {
			...merged,
			manifest: manifest.text!,
			revisionId: scope.revisionId,
			conflicts: [
				...merged.conflicts,
				...(manifest.conflict ? ["manifest.json"] : []),
			],
		};
	},
);
export const saveDraft = author.saveDraft.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		if (scope.revisionId !== input.expectedRevisionId)
			throw createError(
				ErrorCodes.CONFLICT,
				"App revision changed; update to latest again",
			);
		const code = await load(context, scope);
		if (Object.values(input.content.files).some(hasAppConflictMarkers))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Resolve conflict markers before saving",
			);
		if (input.content.manifest.entry !== "tedix:runtime/v1")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"App drafts require a runtime manifest",
			);
		await validateAppSource(
			context.env,
			input.content.files,
			input.content.manifest.config?.compatibilityDate,
		);
		// A saved edit never sets the blueprint release pin; a rebased
		// blueprint draft keeps the one the server recorded.
		const {
			sourceBlueprintRevisionId: _clientPin,
			conflictingPaths: _clientConflicts,
			...draft
		} = input.content;
		const content = JSON.stringify(draft);
		if (input.proposalId) {
			await requireDraft(
				context,
				scope,
				input.proposalId,
				input.expectedSequence,
			);
			const proposal = await rebaseOsAppDraft(queryDb(context), {
				organizationId: scope.organizationId,
				proposalId: input.proposalId,
				expectedSequence: input.expectedSequence!,
				baseRevisionId: scope.revisionId,
				baseRevision: code.revision,
				content,
			});
			if (!proposal)
				throw createError(ErrorCodes.CONFLICT, "Draft changed or is closed");
			return { proposal: mapCollaborationProposal(proposal) };
		}
		const proposal = await createOsCollaborationProposal(queryDb(context), {
			id: crypto.randomUUID(),
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			documentType: "gadget",
			documentId: scope.gadgetId,
			baseRevisionId: scope.revisionId,
			baseRevision: code.revision,
			status: "open",
			...(context.authType === "user" &&
			!context.externalAgentSessionId &&
			!context.ownerHostSessionId
				? { sourceKind: "user" as const, sourceId: scope.principal.id }
				: resolveCollaborationSource(context)),
			sourceAttestationVersion: 1,
			content,
			sequence: 0,
			createdByKind: scope.principal.kind,
			createdById: scope.principal.id,
		});
		return { proposal: mapCollaborationProposal(proposal) };
	},
);
export const proposeEdit = author.proposeEdit.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		let source: {
			sourceKind: "chat" | "run" | "agent_session";
			sourceId: string;
		};
		if (
			context.authType === "user" &&
			!context.externalAgentSessionId &&
			!context.ownerHostSessionId
		) {
			// Workspace chats live in the workspace's own store.
			const runtime = (
				env as unknown as {
					WORKSPACE_RUNTIME?: {
						hasConversation(
							scope: { organizationId: string; workspaceId: string },
							conversationId: string,
						): Promise<boolean>;
					};
				}
			).WORKSPACE_RUNTIME;
			if (!runtime)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace runtime unavailable",
				);
			if (
				!input.conversationId ||
				!(await runtime.hasConversation(
					{
						organizationId: scope.organizationId,
						workspaceId: scope.workspaceId,
					},
					input.conversationId,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"App edits require a chat in this workspace",
				);
			source = { sourceKind: "chat", sourceId: input.conversationId };
		} else if (context.tediId && !resolveProducer(context).skillRunId) {
			// A tedi proposes only from a Home turn (or one Home delegated to it).
			// The app names its own workspace; a chat opened inside another
			// workspace stays there. The draft still waits for review.
			const turn = await callerHomeTurn(context);
			if (
				!turn ||
				(turn.workspaceId !== null && turn.workspaceId !== scope.workspaceId)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A tedi proposes app edits only from a Home chat",
				);
			source = { sourceKind: "chat", sourceId: turn.conversationId };
		} else {
			source = resolveCollaborationSource(context);
		}

		if (scope.revisionId !== input.expectedRevisionId)
			throw createError(ErrorCodes.CONFLICT, "App revision changed");
		const code = await load(context, scope);

		let proposal;
		try {
			proposal = await proposeOsAppFileEdits(
				queryDb(context),
				{
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					gadgetId: scope.gadgetId,
					...source,
					proposalId: input.proposalId,
					expectedSequence: input.expectedSequence,
					baseRevisionId: input.expectedRevisionId,
					baseRevision: code.revision,
					content: { manifest: code.manifest, files: code.files },
					edits: input.edits,
					createdByKind: scope.principal.kind,
					createdById: scope.principal.id,
				},
				(content) =>
					validateAppSource(
						context.env,
						content.files,
						content.manifest.config?.compatibilityDate,
					),
			);
		} catch (error) {
			if (error instanceof ORPCError) throw error;
			if (error instanceof OsAppEditMatchError)
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			if (error instanceof OsAppDraftConflictError)
				throw createError(ErrorCodes.CONFLICT, error.message);
			throw error;
		}

		const organization = await getOrganizationProfile(
			queryDb(context),
			scope.organizationId,
		);
		const previewUrl = new URL(
			`/workspace/${scope.workspaceId}`,
			buildSurfaceUrl("os", organization?.slug, {
				platformDomain: platformDomain(context.env),
			}) ?? context.env.OS_URL,
		);
		previewUrl.searchParams.set("workpiece", `gadget:${scope.gadgetId}`);
		previewUrl.searchParams.set("view", "edit");
		return {
			proposal: mapCollaborationProposal(proposal),
			previewUrl: previewUrl.toString(),
		};
	},
);
export const acceptEdit = author.acceptEdit.handler(
	async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const proposal = await requireDraft(
			context,
			scope,
			input.proposalId,
			input.expectedSequence,
			true,
		);
		if (
			proposal.status !== "merged" &&
			proposal.baseRevisionId !== scope.revisionId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"App revision changed; rebase the draft",
			);
		const { osCollaborationProcedures } =
			await import("./os-workspace-collaboration");
		const decision = {
			proposalId: proposal.id,
			expectedSequence: proposal.sequence,
			rationale: input.rationale,
			evidenceRefs: context.workspaceAgentTurnId
				? [`workspace-turn:${context.workspaceAgentTurnId}`]
				: [],
		};
		const accepted =
			proposal.status !== "open"
				? proposal
				: (
						await callProcedure(osCollaborationProcedures.accept, decision, {
							context,
						})
					).proposal;
		const result = await callProcedure(
			osCollaborationProcedures.merge,
			{ ...decision, expectedSequence: accepted.sequence },
			{ context },
		);
		return { revision: OsGadgetRevisionSchema.parse(result.revision) };
	},
);
