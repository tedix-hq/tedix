import { requireSavableText } from "../../lib/savable-text";
import { validateAppSource } from "../../services/os-app-validation";
import { requestAppDraftRoom } from "../../services/os-app-draft-room";
import { getOrganizationProfile } from "@tedix/db/queries/organizations";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import type {
	AppDraftRoomScopeSchema,
	AppDraftRoomSubmissionSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	AppRuntimeConfigSchema,
	appTriggerDefinition,
	appTriggerEnabled,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { implement, call as callProcedure, ORPCError } from "@orpc/server";
import { z } from "zod";
import { RunWorkspaceSkillNowInputSchema } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { osAppRuntimeContract } from "@tedix/api-contract/contracts/os-app-runtime";
import {
	OsAppDraftContentSchema,
	OsGadgetRevisionSchema,
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	OsOutputPatchSchema,
	OsGadgetManifestSchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
	verifyAppCallGrant,
	mintAppCallGrant,
	type WorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import {
	getOsGadgetRevision,
	listOsGadgetRevisions,
	getOsGadget,
	setOsAppTriggerEnabled,
	lastOsAppTriggerRuns,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	getOsCollaborationProposal,
	rebaseOsAppDraft,
	proposeOsAppFileEdits,
	createOsCollaborationProposal,
} from "@tedix/db/queries/os-workspaces/collaboration";
import { env } from "cloudflare:workers";
import { mapCollaborationProposal } from "./os-workspaces-shared";
import {
	mergeAppFiles,
	mergeAppText,
	hasAppConflictMarkers,
} from "@tedix/api-contract/utils/app-draft-merge";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getOsOutput } from "../../services/workspace-output-storage";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import {
	getOsOutputRevision,
	getOsOutputWithCurrentRevision,
	readStoredOutputRevision,
	createOsOutputRevision,
} from "../../services/os-workspace-outputs";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
	listOsAppClientErrorRevisions,
	OS_APP_CLIENT_ERROR_RECEIPT_ACTOR,
	OS_APP_CLIENT_ERROR_RECEIPTS_PER_REVISION,
	recordOsAppClientErrorReceipt,
} from "@tedix/db/queries/os-workspaces/executions";
import { getRequestOrganizationMembership } from "../org-membership";
import {
	parseDerivedAccessEnvelope,
	authorizeDerivedOutputSources,
} from "../../services/os-derived-resource-access";
import {
	openWorkspaceAsCollaborator,
	requireWorkspaceCollaboratorAccess,
} from "../../services/os-workspace-collaborators";
import {
	loadAppRuntimeRevision,
	loadAppRuntimeDraft,
	runAppRuntimeCall,
	listAppServerStorage,
	deleteAppServerStorage,
} from "../../services/os-app-runtime-code";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	readGuestAppSlot,
	resolveGuestAppCapabilityScope,
	SHARE_SESSION_PRINCIPAL_KIND,
} from "../../lib/os-share-app-runtime";
import { withServiceAuth, withAuth } from "../orpc-forwarded-identity";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization, hasRequiredScope } from "../orpc-authorization";
import {
	queryDb,
	requireWorkspace,
	resolveCreator,
	resolveCollaborationSource,
	resolveProducer,
	callerHomeTurn,
	mapGadgetRevision,
} from "./os-workspaces-shared";

export function createOsAppRuntimeRouter() {
	const os = implement(osAppRuntimeContract).$context<BaseContext>();
	const authed = os.use(withAuth);
	const read = authed.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The collaborator graph resolves app interaction authority on every call; machines are scoped to an organization workspace.",
			},
			"apps:read",
		),
	);
	const author = authed.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Preview requires the collaborator graph build role, rechecked by the handler.",
			},
			"apps:write",
		),
	);
	const operate = authed.use(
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
	async function resolve(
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
			((context.authType === "tedi" ||
				context.authType === "service-binding") &&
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
			actorUserId: context.user?.sub,
			actorPermissions: context.user?.permissions,
		};
	}

	function load(
		context: BaseContext,
		scope: Awaited<ReturnType<typeof resolve>>,
		revisionId = scope.revisionId,
	) {
		return loadAppRuntimeRevision(queryDb(context), scope, revisionId);
	}

	const open = read.open.handler(async ({ context, input }) => {
		const scope = await resolve(context, input);
		if (context.authType === "user") {
			const opened = await openWorkspaceAsCollaborator(context, {
				workspaceId: input.workspaceId,
				appId: input.gadgetId,
			});
			scope.role = opened.capability.role;
		}
		const code = await load(context, scope);
		const session = await mintWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			{
				...scope,
				revision: code.revision,
				grants: code.grants,
				codeDigest: code.digest,
				config: code.config,
				compatibilityDate: code.compatibilityDate,
			},
		);
		return {
			session: session.token,
			expiresAt: session.expiresAt,
			role: scope.role,
			revisionId: scope.revisionId,
		};
	});
	const draft = author.draft.handler(async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const code = await loadAppRuntimeDraft(
			queryDb(context),
			scope,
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
	async function requireBuilder(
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
	const readDraftRoom = author.readDraftRoom.handler(
		async ({ context, input }) =>
			(await accessDraftRoom(context, input)).snapshot,
	);
	const submitDraftChange = author.submitDraftChange.handler(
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
	const mergeDraft = author.mergeDraft.handler(async ({ context, input }) => {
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
	});
	const saveDraft = author.saveDraft.handler(async ({ context, input }) => {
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
		const { sourceBlueprintRevisionId: _clientPin, ...draft } = input.content;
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
	});
	const proposeEdit = author.proposeEdit.handler(async ({ context, input }) => {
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
			throw createError(
				ErrorCodes.CONFLICT,
				error instanceof Error ? error.message : "App draft changed",
			);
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
	});
	const acceptEdit = author.acceptEdit.handler(async ({ context, input }) => {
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
	});
	/**
	 * A session for the storage view of the published app. Only a signed-in
	 * person who can build in this workspace (or owns it) gets one: never a
	 * tedi, a machine, a share guest or a `use` member.
	 */
	async function storageSession(
		context: BaseContext,
		input: { workspaceId: string; gadgetId: string },
	) {
		if (context.authType !== "user" || !context.user?.sub || context.tediId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in person can see app storage here",
			);
		await requireWorkspaceCollaboratorAccess(
			context,
			input.workspaceId,
			"app.edit",
		);
		const scope = await resolve(context, input);
		const code = await load(context, scope);
		const session = await mintWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			{
				...scope,
				role: "build",
				revision: code.revision,
				grants: code.grants,
				codeDigest: code.digest,
				config: code.config,
				compatibilityDate: code.compatibilityDate,
			},
		);
		return { scope, session: session.token };
	}
	const listStorage = read.listStorage.handler(async ({ context, input }) => {
		const { session } = await storageSession(context, input);
		return listAppServerStorage(context.env, {
			session,
			limit: input.limit,
			...(input.prefix ? { prefix: input.prefix } : {}),
			...(input.after ? { after: input.after } : {}),
		});
	});
	const deleteStorage = author.deleteStorage.handler(
		async ({ context, input }) => {
			const { scope, session } = await storageSession(context, input);
			const result = await deleteAppServerStorage(context.env, {
				session,
				key: input.key,
			});
			if (result.deleted) {
				const actor = auditActor(context);
				try {
					await emitAuditEvent(context.db, {
						organizationId: scope.organizationId,
						actorId: actor.actorId,
						actorType: actor.actorType,
						action: "os.app_storage.deleted",
						resourceType: "os_gadget",
						resourceId: scope.gadgetId,
						metadata: {
							workspaceId: scope.workspaceId,
							revisionId: scope.revisionId,
							key: input.key,
							...actor.actorMetadata,
						},
						ipAddress: context.headers.get("CF-Connecting-IP"),
						userAgent: context.headers.get("User-Agent"),
					});
				} catch (error) {
					// The deletion already happened; never report it as failed.
					console.error("os_app_storage_delete_audit_failed", {
						gadgetId: scope.gadgetId,
						exception: safeExceptionTopology(error),
					});
				}
			}
			return result;
		},
	);
	const revisions = read.revisions.handler(async ({ context, input }) => {
		const scope = await resolve(context, input);
		const rows = await listOsGadgetRevisions(queryDb(context), scope, {
			limit: input.limit,
		});
		return { revisions: rows.map(mapGadgetRevision) };
	});
	const restoreRevision = author.restoreRevision.handler(
		async ({ context, input }) => {
			const scope = await requireBuilder(context, input);
			if (scope.revisionId !== input.expectedRevisionId)
				throw createError(ErrorCodes.CONFLICT, "App revision changed");
			const [old, current] = await Promise.all([
				load(context, scope, input.revisionId),
				load(context, scope),
			]);
			const { osWorkspacesContractRouter } = await import("./os-workspaces");
			const result = await callProcedure(
				osWorkspacesContractRouter.gadgets.revise,
				{
					workspaceId: scope.workspaceId,
					gadgetId: scope.gadgetId,
					manifest: old.manifest,
					files: old.files,
					expectedRevision: current.revision,
				},
				{ context },
			);
			return { revision: result.revision };
		},
	);

	const preview = author.preview.handler(async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const code = await load(context, scope, input.revisionId);
		const session = await mintWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			{
				...scope,
				revisionId: input.revisionId,
				previewId: input.previewId,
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
			revisionId: input.revisionId,
		};
	});
	async function openedSession(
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
	async function verifiedSession(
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
			(!session.previewId && session.revisionId !== scope.revisionId)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"App session no longer matches caller access or revision",
			);
		return { scope, session };
	}
	const client = read.client.handler(async ({ context, input }) => {
		const opened = await callProcedure(open, input, { context });
		const { code } = await openedSession(context, {
			...input,
			session: opened.session,
		});
		return {
			...opened,
			client: code.files["client.js"]!,
			revision: code.revision,
			settings: code.config.settings ?? {},
			grants: code.grants,
		};
	});
	const listTriggers = read.listTriggers.handler(async ({ context, input }) => {
		const scope = await requireBuilder(context, input);
		const [code, gadget, runs] = await Promise.all([
			load(context, scope),
			getOsGadget(queryDb(context), scope),
			lastOsAppTriggerRuns(queryDb(context), scope),
		]);
		return {
			items: (code.config.triggers ?? []).map((trigger) => ({
				trigger,
				enabled: appTriggerEnabled(trigger, gadget!.triggerEnabled),
				lastRunAt:
					runs.find((run) => run.triggerId === trigger.id)?.lastRunAt ?? null,
			})),
		};
	});
	const setTriggerEnabled = author.setTriggerEnabled.handler(
		async ({ context, input }) => {
			const scope = await requireBuilder(context, input);
			if (context.authType !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a person can switch automatic runs on or off",
				);
			const code = await load(context, scope);
			const trigger = code.config.triggers?.find(
				(candidate) => candidate.id === input.triggerId,
			);
			if (!trigger)
				throw createError(ErrorCodes.NOT_FOUND, "Automatic run not found");
			const updated = await setOsAppTriggerEnabled(queryDb(context), {
				...scope,
				triggerId: input.triggerId,
				enabled: input.enabled,
				definition: appTriggerDefinition(trigger),
				cron: trigger.kind === "schedule" ? trigger.cron : undefined,
			});
			if (!updated)
				throw createError(
					ErrorCodes.CONFLICT,
					"The app changed. Refresh and try again.",
				);
			return { enabled: input.enabled };
		},
	);
	const triggerWebhook = author.triggerWebhook.handler(
		async ({ context, input }) => {
			const scope = await requireBuilder(context, input);
			const code = await load(context, scope);
			if (
				!code.config.triggers?.some(
					(trigger) =>
						trigger.kind === "webhook" && trigger.id === input.triggerId,
				)
			)
				throw createError(ErrorCodes.NOT_FOUND, "Webhook trigger not found");
			const { appTriggerWebhookPath, appTriggerWebhookSecret } =
				await import("../../services/os-app-triggers");
			const target = {
				organizationId: scope.organizationId,
				gadgetId: scope.gadgetId,
				triggerId: input.triggerId,
			};
			return {
				url: new URL(
					appTriggerWebhookPath(target),
					context.env.API_URL,
				).toString(),
				secret: await appTriggerWebhookSecret(
					context.env.SECRETS_MASTER_KEY,
					target,
				),
			};
		},
	);
	const readOutput = read.readOutput.handler(async ({ context, input }) => {
		const { scope, session, code } = await openedSession(context, input);
		if (
			session.previewId ||
			!appRuntimePermission({
				role: scope.role,
				grants: code.grants,
				operation: "outputs.read",
				slot: input.slot,
			}).allowed ||
			!appRuntimePermission({
				role: session.role,
				grants: session.grants,
				operation: "outputs.read",
				slot: input.slot,
			}).allowed
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		const db = queryDb(context);
		const resources = await listOsWorkspaceResources(db, {
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			status: "active",
			limit: 200,
		});
		const resource = resources.find((row) => row.slot === input.slot);
		if (
			!resource ||
			resource.providerId !== "tedix" ||
			resource.resourceType !== "output"
		)
			throw createError(ErrorCodes.FORBIDDEN, "Slot is not an Output");
		const output = await getOsOutput(db, {
			organizationId: scope.organizationId,
			outputId: resource.providerResourceId,
		});
		if (
			!output ||
			output.workspaceId !== scope.workspaceId ||
			output.status !== "active" ||
			!output.currentRevisionId
		)
			throw createError(ErrorCodes.NOT_FOUND, "Granted Output unavailable");
		const revision = await getOsOutputRevision(db, {
			organizationId: scope.organizationId,
			revisionId: output.currentRevisionId,
		});
		const envelope = parseDerivedAccessEnvelope(
			revision?.accessEnvelope ?? null,
		);
		const member =
			context.authType === "user" && scope.actorUserId
				? await getRequestOrganizationMembership(
						context,
						scope.organizationId,
						scope.actorUserId,
					)
				: null;
		const crossOrg =
			context.organizationId !== scope.organizationId ||
			(context.authType === "user" && member?.status !== "active");
		if (
			!revision ||
			revision.outputId !== output.id ||
			!envelope ||
			(crossOrg
				? envelope.sources.length !== 0
				: !(await authorizeDerivedOutputSources(context, {
						organizationId: scope.organizationId,
						accessEnvelope: envelope,
					})))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Output source access unavailable",
			);
		// A shared app has no image call to answer a reference with.
		return OsOutputContentSchema.parse(
			await parseOutputContentWithImages(revision),
		);
	});
	const listOperations = read.listOperations.handler(
		async ({ context, input }) => {
			const scope = await resolve(context, input);
			const revision = await getOsGadgetRevision(queryDb(context), {
				organizationId: scope.organizationId,
				revisionId: scope.revisionId,
			});
			if (!revision || revision.gadgetId !== scope.gadgetId)
				throw createError(ErrorCodes.NOT_FOUND, "App revision unavailable");
			const manifest = OsGadgetManifestSchema.parse(
				JSON.parse(revision.manifest),
			);
			if (manifest.entry !== "tedix:runtime/v1")
				throw createError(ErrorCodes.BAD_REQUEST, "App has no server runtime");
			return {
				revisionId: scope.revisionId,
				operations: manifest.operations ?? [],
			};
		},
	);
	const invokeOperation = operate.invokeOperation.handler(
		async ({ context, input }) => {
			const { code } = await openedSession(context, input);
			const operation = code.manifest.operations?.find(
				(operation) => operation.name === input.name,
			);
			if (!operation)
				throw createError(ErrorCodes.NOT_FOUND, "App operation unavailable");
			const parsed = z
				.fromJSONSchema(
					operation.input as Parameters<typeof z.fromJSONSchema>[0],
				)
				.safeParse(input.input);
			if (!parsed.success)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"App operation input does not match its schema",
				);
			return callProcedure(
				call,
				{
					workspaceId: input.workspaceId,
					gadgetId: input.gadgetId,
					session: input.session,
					method: operation.name,
					args: [input.input],
				},
				{ context },
			);
		},
	);
	const call = read.call.handler(async ({ context, input }) => {
		const started = Date.now();
		const { scope, session } = await verifiedSession(context, input);
		// A gateway's authorization for another tool does not delegate Work reads.
		const scopedCaller = { ...context, serviceBindingAuthorization: undefined };
		const machineWorkRead =
			context.authType !== "user" &&
			!session.actorUserId &&
			!session.previewId &&
			hasRequiredScope(scopedCaller, "apps:read") &&
			hasRequiredScope(scopedCaller, "mcp:work.read");
		// A published revision never changes, so the signed session already
		// carries its grants and settings and the host reads its code itself.
		// A draft can change under its id and is re-read with its files.
		const code = session.proposalId
			? await (async () => {
					const draft = await loadAppRuntimeDraft(
						queryDb(context),
						scope,
						session.proposalId!,
					);
					if (
						draft.digest !== session.codeDigest ||
						draft.sequence !== session.proposalSequence
					)
						throw createError(ErrorCodes.CONFLICT, "App code changed");
					return draft;
				})()
			: {
					revision: session.revision,
					grants: session.grants,
					config: AppRuntimeConfigSchema.parse(
						session.config ?? { version: 1 },
					),
				};
		context.serverTiming?.push(`resolve;dur=${Date.now() - started}`);
		const run = session.previewId
			? runAppRuntimeCall
			: (await import("../../services/os-app-triggers")).runInteractiveAppCall;
		const result = await run(
			context.env,
			queryDb(context),
			{
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				gadgetId: scope.gadgetId,
				revisionId: session.revisionId,
				code,
				role: scope.role,
				session: input.session,
				method: input.method,
				args: input.args,
				createdBy: scope.principal,
				timing: context.serverTiming,
				callGrant: session.proposalId
					? undefined
					: await mintAppCallGrant(context.env.SECRETS_MASTER_KEY, {
							sessionId: session.sessionId,
							role: scope.role,
							revisionId: scope.revisionId,
							machineWorkRead: machineWorkRead ? true : undefined,
						}),
			},
			context.waitUntil,
		);
		return { result };
	});
	/**
	 * A share-link guest's app asked for a resource. The guest holds no
	 * connected accounts and no membership, so the only capability is reading
	 * a granted Output whose access envelope names no sources; the share
	 * session and its link must still be live, and the link must be the one
	 * the app session was minted for.
	 */
	async function guestCapability(
		context: BaseContext,
		session: Awaited<ReturnType<typeof verifyWorkspaceAppSession>>,
		input: { operation: string; slot: string; args?: unknown },
	) {
		const db = queryDb(context);
		const scope = await resolveGuestAppCapabilityScope(db, session);
		if (!scope)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		// Scope resolution checked the live revision; its signed grants are immutable.
		const grants = session.grants;
		if (input.operation === "skills.read") {
			const { approvedGuestSkillRead } =
				await import("../../services/os-share-skill-read-grants");
			const approved = await approvedGuestSkillRead(db, scope, input.slot);
			if (
				!approved ||
				!appRuntimePermission({
					role: "use",
					grants,
					operation: "skills.read",
					slot: input.slot,
				}).allowed
			)
				throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
			const { ROLE_PERMISSION_GRANTS } = await import("@tedix/auth/rbac");
			const { readWorkspaceAppSkill } =
				await import("../../services/os-app-skill-read");
			const acting: BaseContext = {
				...context,
				organizationId: scope.organizationId,
				authType: "user",
				userRole: approved.member.role,
				userId: approved.grant.approvedByUserId,
				oidcScopes: undefined,
				headers: new Headers(),
				externalAgentPrincipalId: undefined,
				user: {
					sub: approved.member.descopeUserId,
					permissions: [
						...ROLE_PERMISSION_GRANTS[
							approved.member.role as "owner" | "admin"
						],
					],
					roles: [],
					iss: "tedix:share-slot-approval",
					exp: session.expiresAt,
				},
			};
			return readWorkspaceAppSkill(acting, approved.resource, input.args);
		}
		if (input.operation !== "outputs.read")
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		const read = await readGuestAppSlot(db, scope, grants, input.slot);
		if (!read) throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		return JsonValueSchema.parse(read);
	}

	const internal = os.use(withServiceAuth);
	const capability = internal.capability.handler(async ({ context, input }) => {
		const session = await verifyWorkspaceAppSession(
			context.env.SECRETS_MASTER_KEY,
			input.session,
		);
		if (session.principal.kind === SHARE_SESSION_PRINCIPAL_KIND)
			return guestCapability(context, session, input);
		// The call's signed grant records the access recheck for this app session.
		const checkedRead =
			input.callGrant && !session.proposalId
				? verifyAppCallGrant(
						context.env.SECRETS_MASTER_KEY,
						input.callGrant,
						session.sessionId,
					)
				: null;
		const actorUserId = session.actorUserId;
		const checkedMachine = actorUserId ? null : await checkedRead;
		if (
			!actorUserId &&
			(!checkedMachine?.machineWorkRead ||
				session.previewId ||
				input.operation !== "work.read")
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		// The member row, the caller's current access and the slot list are
		// independent reads; one round of waiting instead of three.
		const memberRead = actorUserId
			? getRequestOrganizationMembership(
					context,
					session.organizationId,
					actorUserId,
				)
			: null;
		const resourcesRead = listOsWorkspaceResources(queryDb(context), {
			organizationId: session.organizationId,
			workspaceId: session.workspaceId,
			status: "active",
			limit: 200,
		});
		// Settle both even when one fails, so neither rejects unobserved.
		void memberRead?.catch(() => {});
		void resourcesRead.catch(() => {});
		const member = await memberRead;
		const acting: BaseContext = actorUserId
			? {
					...context,
					authType: "user",
					organizationId: session.organizationId,
					headers: new Headers(),
					userRole: member?.status === "active" ? member.role : undefined,
					user: {
						sub: actorUserId,
						permissions: session.actorPermissions ?? [],
						roles: [],
						iss: "tedix:workspace-app",
						exp: session.expiresAt,
					},
					externalAgentPrincipalId:
						session.principal.kind === "external_agent"
							? session.principal.id
							: undefined,
				}
			: {
					env: context.env,
					db: context.db,
					headers: new Headers({ "X-Service-Binding": "true" }),
					url: context.url,
					rateLimiter: context.rateLimiter,
					authType: "service-binding",
					organizationId: session.organizationId,
					tediScopes: ["mcp:work.read"],
					tediId:
						session.principal.kind === "tedi"
							? session.principal.id
							: undefined,
					externalAgentPrincipalId:
						session.principal.kind === "external_agent"
							? session.principal.id
							: undefined,
				};
		const checked = await checkedRead;
		const scope = checked
			? {
					organizationId: session.organizationId,
					workspaceId: session.workspaceId,
					gadgetId: session.gadgetId,
					revisionId: checked.revisionId,
					role: checked.role,
				}
			: await resolve(acting, session);
		if (
			scope.organizationId !== session.organizationId ||
			(!session.previewId && scope.revisionId !== session.revisionId)
		)
			throw createError(ErrorCodes.FORBIDDEN, "App session is stale");
		// A draft can change under its id, so it is re-read and digested; a
		// published revision is immutable and the signed session carries its grants.
		let grants = session.grants;
		if (session.proposalId) {
			const draft = await loadAppRuntimeDraft(
				queryDb(acting),
				scope,
				session.proposalId,
			);
			if (
				draft.digest !== session.codeDigest ||
				draft.sequence !== session.proposalSequence
			)
				throw createError(ErrorCodes.CONFLICT, "App code changed");
			grants = draft.grants;
		}
		if (
			!appRuntimePermission({
				...session,
				operation: input.operation,
				slot: input.slot,
			}).allowed ||
			!appRuntimePermission({
				role: scope.role,
				grants,
				operation: input.operation,
				slot: input.slot,
			}).allowed
		)
			throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
		if (
			session.previewId &&
			input.operation !== "outputs.read" &&
			input.operation !== "skills.read" &&
			input.operation !== "work.read"
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Preview resources are read-only",
			);
		const resources = await resourcesRead;
		const resource = resources.find((row) => row.slot === input.slot);
		if (!resource)
			throw createError(ErrorCodes.NOT_FOUND, "App resource slot unavailable");
		if (
			input.operation === "outputs.read" ||
			input.operation === "outputs.patch" ||
			input.operation === "outputs.write"
		) {
			if (resource.providerId !== "tedix" || resource.resourceType !== "output")
				throw createError(ErrorCodes.FORBIDDEN, "Slot is not an Output");
			const outputScope = {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				outputId: resource.providerResourceId,
			};
			const current =
				input.operation === "outputs.read"
					? await getOsOutputWithCurrentRevision(queryDb(acting), outputScope)
					: undefined;
			const output =
				input.operation === "outputs.read"
					? current?.output
					: await getOsOutput(queryDb(acting), outputScope);
			if (
				!output ||
				output.workspaceId !== scope.workspaceId ||
				output.status !== "active" ||
				!output.currentRevisionId
			)
				throw createError(ErrorCodes.NOT_FOUND, "Granted Output unavailable");
			const revision =
				current?.revision ??
				(await (
					input.operation === "outputs.read" || output.kind !== "sheet"
						? getOsOutputRevision
						: readStoredOutputRevision
				)(queryDb(acting), {
					organizationId: scope.organizationId,
					revisionId: output.currentRevisionId,
					workspaceId: scope.workspaceId,
				}));
			const envelope = parseDerivedAccessEnvelope(
				revision?.accessEnvelope ?? null,
			);
			if (
				!revision ||
				revision.outputId !== output.id ||
				!envelope ||
				(member?.status !== "active" && envelope.sources.length !== 0) ||
				!(await authorizeDerivedOutputSources(acting, {
					organizationId: scope.organizationId,
					accessEnvelope: envelope,
				}))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Output source access unavailable",
				);
			if (input.operation === "outputs.read")
				return JsonValueSchema.parse({
					output,
					revision: { ...revision, content: JSON.parse(revision.content) },
				});
			requireSavableText(input.args);
			if (input.operation === "outputs.patch") {
				const patch = OsOutputPatchSchema.parse(input.args);
				if (patch.kind !== output.kind)
					throw createError(ErrorCodes.BAD_REQUEST, "Output kind mismatch");
				const { osOutputProcedures } = await import("./os-workspace-outputs");
				const base = {
					outputId: output.id,
					expectedRevision: patch.expectedRevision,
				};
				const patched =
					patch.kind === "document"
						? await callProcedure(
								osOutputProcedures.patchDocument,
								{ ...base, ops: patch.ops },
								{ context: acting },
							)
						: patch.kind === "presentation"
							? await callProcedure(
									osOutputProcedures.patchSlides,
									{ ...base, ops: patch.ops },
									{ context: acting },
								)
							: await callProcedure(
									osOutputProcedures.setSheetRange,
									{
										...base,
										startRow: patch.startRow,
										startColumn: patch.startColumn,
										cells: patch.cells,
									},
									{ context: acting },
								);
				return JsonValueSchema.parse(patched);
			}
			const args = z
				.object({
					content: OsOutputContentInputSchema,
					expectedRevision: z.number().int().positive(),
				})
				.strict()
				.parse(input.args);
			if (args.content.kind !== output.kind)
				throw createError(ErrorCodes.BAD_REQUEST, "Output kind mismatch");
			const result = await createOsOutputRevision(
				queryDb(acting),
				{
					id: crypto.randomUUID(),
					organizationId: scope.organizationId,
					outputId: output.id,
					content: JSON.stringify(canonicalizeOutputContent(args.content)),
					expectedRevision: args.expectedRevision,
					createdByKind:
						session.principal.kind === "external_agent"
							? "external_agent"
							: "user",
					// A trigger acts for the person who saved the app revision.
					createdById:
						session.principal.kind === "external_agent"
							? session.principal.id
							: (session.actorUserId ?? session.principal.id),
					accessEnvelope: revision.accessEnvelope,
				},
				undefined,
				revision,
				context.waitUntil
					? { lap: () => {}, waitUntil: context.waitUntil }
					: undefined,
			);
			if (!result.ok)
				throw createError(ErrorCodes.CONFLICT, "Output revision changed");
			return JsonValueSchema.parse(result);
		}
		if (input.operation === "skills.read") {
			const { readWorkspaceAppSkill } =
				await import("../../services/os-app-skill-read");
			return readWorkspaceAppSkill(acting, resource, input.args);
		}
		if (input.operation === "work.read") {
			const { readWorkspaceAppWork } =
				await import("../../services/os-app-work-read");
			return readWorkspaceAppWork(acting, session, resource, input.args);
		}
		if (input.operation === "skills.run") {
			if (resource.providerId !== "tedix" || resource.resourceType !== "skill")
				throw createError(ErrorCodes.FORBIDDEN, "Slot is not a skill");
			const { osWorkspaceScheduleProcedures } =
				await import("./os-workspace-schedules");
			const args = z.record(z.string(), z.unknown()).parse(input.args);
			const skillInput = RunWorkspaceSkillNowInputSchema.parse({
				...args,
				workspaceId: scope.workspaceId,
				skillId: resource.providerResourceId,
			});
			return JsonValueSchema.parse(
				await callProcedure(osWorkspaceScheduleProcedures.runNow, skillInput, {
					context: acting,
				}),
			);
		}
		const { callWorkspaceAppConnection } =
			await import("../../services/os-app-connection");
		return callWorkspaceAppConnection(acting, session, resource, input.args);
	});
	/** A stable uuid-shaped id, so one error on one revision is one receipt. */
	async function clientErrorReceiptId(parts: (string | number)[]) {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(parts.join("|")),
		);
		const hex = [...new Uint8Array(digest)]
			.slice(0, 16)
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	}
	const reportClientErrors = read.reportClientErrors.handler(
		async ({ context, input }) => {
			const { scope, session } = await verifiedSession(context, input);
			// The use role at least; a preview or draft page is not the live app.
			if ((scope.role as string) === "viewer")
				throw createError(ErrorCodes.FORBIDDEN, "App capability denied");
			if (session.previewId || session.proposalId) return { saved: 0 };
			const limited = await context.rateLimiter.limit({
				key: `app-client-errors:${scope.principal.kind}:${scope.principal.id}:${scope.gadgetId}`,
			});
			if (!limited.success)
				throw createError(
					ErrorCodes.TOO_MANY_REQUESTS,
					"Too many app error reports",
				);
			const db = queryDb(context);
			const revision = await getOsGadgetRevision(db, {
				organizationId: scope.organizationId,
				revisionId: scope.revisionId,
			});
			if (!revision || revision.gadgetId !== scope.gadgetId)
				throw createError(ErrorCodes.NOT_FOUND, "App revision unavailable");
			// One count per distinct kind and line; the message is never stored.
			const distinct = new Map<
				string,
				{ kind: string; line: number | null; count: number }
			>();
			for (const error of input.errors) {
				const key = `${error.kind}:${error.line ?? 0}`;
				const seen = distinct.get(key);
				if (seen) seen.count++;
				else
					distinct.set(key, {
						kind: error.kind,
						line: error.line ?? null,
						count: 1,
					});
			}
			const known = await listOsAppClientErrorRevisions(db, {
				organizationId: scope.organizationId,
				gadgetId: scope.gadgetId,
				revisionId: scope.revisionId,
			});
			let receipts = known.reduce((total, row) => total + row.receipts, 0);
			let saved = 0;
			for (const error of distinct.values()) {
				const id = await clientErrorReceiptId([
					scope.gadgetId,
					scope.revisionId,
					error.kind,
					error.line ?? 0,
				]);
				const exists = await getOsGadgetExecution(db, {
					organizationId: scope.organizationId,
					executionId: id,
				});
				if (!exists && receipts >= OS_APP_CLIENT_ERROR_RECEIPTS_PER_REVISION)
					continue;
				const now = new Date().toISOString();
				const result = await recordOsAppClientErrorReceipt(
					db,
					{
						id,
						organizationId: scope.organizationId,
						workspaceId: scope.workspaceId,
						gadgetId: scope.gadgetId,
						revisionId: scope.revisionId,
						revision: revision.revision,
						status: "failed",
						error: `Browser ${error.kind} in revision ${revision.revision}${error.line ? ` at line ${error.line}` : ""}`,
						grantedCapabilities: "[]",
						policyDecision: JSON.stringify({
							allowed: true,
							reasons: ["client_error_report"],
						}),
						output: JSON.stringify({
							source: "browser",
							kind: error.kind,
							line: error.line,
							revision: revision.revision,
							count: error.count,
							firstSeenAt: now,
							lastSeenAt: now,
						}),
						createdByKind: "service",
						createdById: OS_APP_CLIENT_ERROR_RECEIPT_ACTOR,
						runtimeEnvironment: context.env.ENVIRONMENT,
						completedAt: now,
					},
					error.count,
				);
				if (result === "created") receipts++;
				saved++;
			}
			return { saved };
		},
	);
	const clientErrorStatus = read.clientErrorStatus.handler(
		async ({ context, input }) => {
			const scope = await resolve(context, input);
			const db = queryDb(context);
			const revision = await getOsGadgetRevision(db, {
				organizationId: scope.organizationId,
				revisionId: scope.revisionId,
			});
			if (!revision) return { revision: null, failingSinceRevision: null };
			const failing = new Set(
				(
					await listOsAppClientErrorRevisions(db, {
						organizationId: scope.organizationId,
						gadgetId: scope.gadgetId,
					})
				).map((row) => row.revision),
			);
			// Failing only while the current revision has errors; it began at the
			// oldest revision of the unbroken run of failing revisions before it.
			if (!failing.has(revision.revision))
				return { revision: revision.revision, failingSinceRevision: null };
			let since = revision.revision;
			while (failing.has(since - 1)) since--;
			return { revision: revision.revision, failingSinceRevision: since };
		},
	);
	const recordTail = internal.recordTail.handler(async ({ context, input }) => {
		const existing = await getOsGadgetExecution(queryDb(context), {
			organizationId: input.organizationId,
			executionId: input.tailId,
		});
		if (existing) return { recorded: true };
		const revision = await getOsGadgetRevision(queryDb(context), {
			organizationId: input.organizationId,
			revisionId: input.revisionId,
		});
		const gadget = await getOsGadget(queryDb(context), {
			organizationId: input.organizationId,
			gadgetId: input.gadgetId,
		});
		// The host deletes a trace once this answers, so a trace whose app or
		// revision is gone (or never matched) is dropped instead of retried forever.
		if (
			!revision ||
			revision.gadgetId !== input.gadgetId ||
			gadget?.workspaceId !== input.workspaceId
		)
			return { recorded: false };
		let callId = input.callId;
		if (callId) {
			const call = await getOsGadgetExecution(queryDb(context), {
				organizationId: input.organizationId,
				executionId: callId,
			});
			// Keep the logs but not a link this app's own call cannot vouch for.
			if (
				!call ||
				call.workspaceId !== input.workspaceId ||
				call.gadgetId !== input.gadgetId ||
				call.revisionId !== input.revisionId ||
				!JSON.parse(call.grantedCapabilities).includes("app.call")
			)
				callId = undefined;
		}
		const failed = input.events.some(
			(event) =>
				event !== null &&
				typeof event === "object" &&
				"outcome" in event &&
				event.outcome !== "ok",
		);
		await createOsGadgetExecution(queryDb(context), {
			id: input.tailId,
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			gadgetId: input.gadgetId,
			revisionId: input.revisionId,
			revision: revision.revision,
			status: failed ? "failed" : "completed",
			error: failed ? "App trace reported failure" : null,
			grantedCapabilities: "[]",
			policyDecision: JSON.stringify({
				allowed: true,
				reasons: ["runtime_trace"],
			}),
			output: JSON.stringify({ callId, events: input.events }),
			createdByKind: "service",
			createdById: "workspace-app-host",
			runtimeEnvironment: context.env.ENVIRONMENT,
			completedAt: new Date().toISOString(),
		});
		return { recorded: true };
	});
	return os.router({
		listTriggers,
		setTriggerEnabled,
		open,
		client,
		readOutput,
		reportClientErrors,
		clientErrorStatus,
		call,
		listOperations,
		invokeOperation,
		preview,
		triggerWebhook,
		draft,
		proposeEdit,
		acceptEdit,
		revisions,
		restoreRevision,
		listStorage,
		deleteStorage,
		saveDraft,
		readDraftRoom,
		submitDraftChange,
		mergeDraft,
		capability,
		recordTail,
	});
}

export const osAppRuntimeContractRouter = createOsAppRuntimeRouter();
