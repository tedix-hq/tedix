import { validateAppSource } from "../../services/os-app-validation";
import { requestAppDraftRoom } from "../../services/os-app-draft-room";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import type {
	AppDraftRoomScopeSchema,
	AppDraftRoomSubmissionSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { call as callProcedure, ORPCError } from "@orpc/server";
import { z } from "zod";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetRevisionSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import {
	getOsCollaborationProposal,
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
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { hasRequiredScope } from "../orpc-authorization";
import {
	queryDb,
	resolveCreator,
	resolveCollaborationSource,
	resolveProducer,
	callerHomeTurn,
} from "./workspace-request-context";
import { author, load, resolve } from "./os-app-runtime-shared";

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
async function requireDraft(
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
	OsAppDraftContentSchema.parse(JSON.parse(proposal.content));
	return proposal;
}
async function accessDraftRoom(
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
		content: OsAppDraftContentSchema.parse(JSON.parse(proposal.content)),
		actor: context.ownerHostSessionId
			? { kind: "external_agent", id: context.ownerHostSessionId }
			: resolveCreator(context),
		...(input.submission ? { submission: input.submission } : {}),
	});
}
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
