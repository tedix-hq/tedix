import { loadAppRuntimeRevision } from "../../services/os-app-runtime-code";
import { mergeBlueprintApp } from "../../services/os-blueprint-upgrade";
import { requireSavableText } from "../../lib/savable-text";
import { validateAppSource } from "../../services/os-app-validation";
import {
	appDraftCatchUpHooks,
	closeAppDraft,
} from "../../services/os-app-draft-lifecycle";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { resolveOsWorkspacePrincipal } from "../../services/os-workspace-visibility";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { parseStoredOsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsOutputContentInputSchema } from "@tedix/api-contract/schemas/os-output-content";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import {
	getOsBlueprint,
	getOsBlueprintRevision,
} from "@tedix/db/queries/os-workspaces/blueprints";
import { hasAppConflictMarkers } from "@tedix/api-contract/utils/app-draft-merge";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import { listAnalyticsOrganizationMembers } from "@tedix/db/queries/analytics-hydration";
import { listExternalAgentPrincipalsByIds } from "@tedix/db/queries/external-agent-identity/principals";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import {
	catchUpOsAppDrafts,
	mergeOsCollaborationProposal as mergeGadgetProposal,
} from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import {
	createOsCollaborationProposal,
	getOsCollaborationProposal,
	listOsCollaborationProposals,
	updateOsCollaborationProposalPreview,
} from "@tedix/db/queries/os-workspaces/collaboration";
import { decideOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration-decision";
import {
	mergeOsCollaborationProposal,
	getOsOutputRevision,
} from "../../services/os-workspace-outputs";
import {
	getOsGadgetRevision,
	listOsGadgetRevisions,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsOutputRevisions } from "../../services/workspace-output-storage";
import type {
	OsCollaborationProposalRow,
	OsGadgetRevisionRow,
} from "@tedix/db/schema/os-workspaces";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import {
	mapOsOutputRevisionRow,
	mapOsOutputRow,
} from "../../services/os-output-library";
import { requireOrgId } from "../org-scope";
import { AUTHZ, hasRequiredScope } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	mapCollaborationProposal,
	mapGadgetRevision,
} from "./workspace-mappers";
import {
	queryDb,
	resolveCollaborationSource,
	resolveCreator,
} from "./workspace-request-context";
import {
	requireGadget,
	requireOutput,
	requireWorkspace,
} from "./workspace-guards";
import { revisionConflict } from "./workspace-errors";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

async function requireCollaborationProposal(
	context: BaseContext,
	proposalId: string,
): Promise<OsCollaborationProposalRow> {
	const organizationId = requireOrgId(context);
	const proposal = await getOsCollaborationProposal(queryDb(context), {
		organizationId,
		proposalId,
	});
	if (!proposal) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"OS collaboration proposal not found",
		);
	}
	// A proposal in a private workspace is as private as the workspace.
	await requireWorkspace(context, proposal.workspaceId);
	return proposal;
}

async function validateProposalContent(
	context: BaseContext,
	proposal: Pick<
		OsCollaborationProposalRow,
		"documentType" | "documentId" | "workspaceId"
	>,
	content: JsonValue,
): Promise<unknown> {
	requireSavableText({ content });
	if (proposal.documentType === "gadget") {
		await requireGadget(context, proposal.workspaceId, proposal.documentId);
		// A runtime app's draft carries its files beside the manifest; every
		// other app proposes a bare manifest. The two shapes never mix.
		const isDraft =
			typeof content === "object" &&
			content !== null &&
			!Array.isArray(content) &&
			"manifest" in content &&
			"files" in content;
		const draft = isDraft
			? OsAppDraftContentSchema.parse(content)
			: { manifest: OsGadgetManifestSchema.parse(content), files: undefined };
		// The blueprint release pin is set only by createBlueprintAppUpdate,
		// never taken from client content.
		if ("sourceBlueprintRevisionId" in draft)
			delete draft.sourceBlueprintRevisionId;
		if ("conflictingPaths" in draft) delete draft.conflictingPaths;
		if (isAppRuntimeManifest(draft.manifest) !== Boolean(draft.files)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				draft.files
					? "Only a runtime app (entry tedix:runtime/v1) proposes files"
					: "A runtime app proposal carries its files beside the manifest",
			);
		}
		if (draft.files)
			await validateAppSource(
				context.env,
				draft.files,
				draft.manifest.config?.compatibilityDate,
			);
		return draft.files ? draft : draft.manifest;
	}
	const output = await requireOutput(context, proposal.documentId);
	if (output.workspaceId !== proposal.workspaceId) {
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found in workspace");
	}
	// Proposal bodies are drafts; they take the stored shape when a proposal
	// is accepted into a revision.
	const parsed = OsOutputContentInputSchema.parse(content);
	if (parsed.kind !== output.kind) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Proposal body is ${parsed.kind} but the output is ${output.kind}`,
		);
	}
	return canonicalizeOutputContent(parsed);
}

const collaborationList = readOs.collaboration.list.handler(
	async ({ input, context }) => {
		await requireWorkspace(context, input.workspaceId);
		const organizationId = requireOrgId(context);
		const rows = await listOsCollaborationProposals(
			queryDb(context),
			organizationId,
			{
				workspaceId: input.workspaceId,
				documentType: input.documentType,
				documentId: input.documentId,
				statuses: input.statuses,
				sourceKind: input.sourceKind,
				sourceId: input.sourceId,
				limit: input.limit + 1,
				offset: input.offset,
			},
		);
		const page = rows.slice(0, input.limit);
		const truncated = rows.length > input.limit;
		const idsFor = (kind: OsCollaborationProposalRow["createdByKind"]) => [
			...new Set(
				page
					.filter((row) => row.createdByKind === kind)
					.map((row) => row.createdById),
			),
		];
		const agentIds = idsFor("external_agent");
		const agentReads = [];
		// The external-agent lookup reads at most 50 IDs at a time.
		for (let offset = 0; offset < agentIds.length; offset += 50) {
			agentReads.push(
				listExternalAgentPrincipalsByIds(context.db, {
					organizationId,
					principalIds: agentIds.slice(offset, offset + 50),
				}),
			);
		}
		const [members, tedis, agentPages] = await Promise.all([
			listAnalyticsOrganizationMembers(context.db, {
				organizationId,
				userIds: idsFor("user"),
			}),
			listTediDisplayNamesByIds(queryDb(context), {
				organizationId,
				ids: idsFor("tedi"),
			}),
			Promise.all(agentReads),
		]);
		const names = {
			user: new Map(
				members.map((member) => [member.descopeUserId, member.name]),
			),
			tedi: new Map(
				tedis.map((tedi) => [tedi.id, tedi.displayName?.trim() || tedi.name]),
			),
			external_agent: new Map(
				agentPages.flat().map((agent) => [agent.id, agent.displayName]),
			),
			service: new Map<string, string>(),
		};
		return {
			items: page.map((row) => ({
				...mapCollaborationProposal(row),
				createdByName:
					names[row.createdByKind].get(row.createdById)?.trim() || null,
			})),
			truncated,
			nextOffset: truncated ? (input.offset ?? 0) + input.limit : null,
		};
	},
);

const collaborationGet = readOs.collaboration.get.handler(
	async ({ input, context }) => ({
		proposal: mapCollaborationProposal(
			await requireCollaborationProposal(context, input.proposalId),
		),
	}),
);

const collaborationCreate = authorOs.collaboration.create.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		await requireWorkspace(context, input.workspaceId);
		const content = await validateProposalContent(
			context,
			input,
			input.content,
		);
		let baseRevision: OsGadgetRevisionRow | OsOutputRevisionRow | undefined;
		if (input.documentType === "gadget") {
			const gadget = await requireGadget(
				context,
				input.workspaceId,
				input.documentId,
			);
			if (gadget.currentRevisionId) {
				baseRevision = await getOsGadgetRevision(queryDb(context), {
					organizationId: gadget.organizationId,
					revisionId: gadget.currentRevisionId,
				});
			}
		} else {
			const output = await requireOutput(context, input.documentId);
			if (output.workspaceId !== input.workspaceId) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					"OS output not found in workspace",
				);
			}
			baseRevision = await getOsOutputRevision(queryDb(context), {
				organizationId: output.organizationId,
				revisionId: mapOsOutputRow(output).currentRevisionId,
			});
		}
		if (!baseRevision) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A collaboration proposal requires an existing immutable base revision",
			);
		}
		const creator = resolveCreator(context);
		const source = resolveCollaborationSource(context);
		if (
			input.sourceKind !== source.sourceKind ||
			input.sourceId !== source.sourceId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Collaboration source must match the authenticated producer",
			);
		}
		const now = new Date().toISOString();
		const proposal = await createOsCollaborationProposal(queryDb(context), {
			id: crypto.randomUUID(),
			organizationId: baseRevision.organizationId,
			workspaceId: input.workspaceId,
			documentType: input.documentType,
			documentId: input.documentId,
			baseRevisionId: baseRevision.id,
			baseRevision: baseRevision.revision,
			status: "open",
			...source,
			sourceAttestationVersion: 1,
			content: JSON.stringify(content),
			sequence: 0,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: now,
			updatedAt: now,
		});
		return { proposal: mapCollaborationProposal(proposal) };
	},
);

const collaborationUpdatePreview = authorOs.collaboration.updatePreview.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const proposal = await requireCollaborationProposal(
			context,
			input.proposalId,
		);
		const content = await validateProposalContent(
			context,
			proposal,
			input.content,
		);
		const source = resolveCollaborationSource(context);
		if (
			proposal.sourceAttestationVersion !== 1 ||
			proposal.sourceKind !== source.sourceKind ||
			proposal.sourceId !== source.sourceId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the attested proposal producer may update its preview",
			);
		}
		const updated = await updateOsCollaborationProposalPreview(
			queryDb(context),
			{
				organizationId: proposal.organizationId,
				proposalId: proposal.id,
				expectedSequence: input.expectedSequence,
				sourceKind: source.sourceKind,
				sourceId: source.sourceId,
				content: JSON.stringify(content),
			},
		);
		if (!updated) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Proposal preview changed or is no longer open",
			);
		}
		return { proposal: mapCollaborationProposal(updated) };
	},
);

async function appDraftRole(context: BaseContext, workspaceId: string) {
	if (context.authType === "user") {
		const access = await requireWorkspaceCollaboratorAccess(
			context,
			workspaceId,
			"app.connect",
		);
		return access.role;
	}
	const principal = await resolveOsWorkspacePrincipal(context);
	return principal
		? readWorkspaceRuntimeRole(
				queryDb(context),
				{ organizationId: requireOrgId(context), workspaceId },
				principal,
			)
		: null;
}

async function requireAppDraftBuilder(
	context: BaseContext,
	proposal: OsCollaborationProposalRow,
) {
	if (
		proposal.documentType !== "gadget" ||
		!OsAppDraftContentSchema.safeParse(JSON.parse(proposal.content)).success
	)
		return;
	if ((await appDraftRole(context, proposal.workspaceId)) !== "build")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App draft decisions require build access",
		);
}

type CollaborationDecisionInput = Parameters<
	Parameters<typeof authorOs.collaboration.accept.handler>[0]
>[0]["input"];

async function collaborationDecision(
	context: BaseContext,
	input: CollaborationDecisionInput,
	decision: "accepted" | "rejected",
) {
	const proposal = await requireCollaborationProposal(
		context,
		input.proposalId,
	);
	await requireAppDraftBuilder(context, proposal);
	if (
		decision === "rejected" &&
		proposal.status === "rejected" &&
		proposal.sequence === input.expectedSequence
	) {
		await closeAppDraft(context.env, proposal, false);
		return { proposal: mapCollaborationProposal(proposal) };
	}
	const creator = resolveCreator(context);
	const updated = await decideOsCollaborationProposal(queryDb(context), {
		organizationId: proposal.organizationId,
		proposalId: proposal.id,
		expectedSequence: input.expectedSequence,
		decision,
		rationale: input.rationale,
		evidenceRefs: JSON.stringify(input.evidenceRefs),
		decidedByKind: creator.kind,
		decidedById: creator.id,
	});
	if (!updated) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Proposal decision lost against a sequence or status change",
		);
	}
	if ("reason" in updated) {
		throw createErrorWithData(
			ErrorCodes.CONFLICT,
			"This change can't be published as it is: the app moved on and changed files this change also edits. Ask an agent to combine them, or combine by hand.",
			{ reason: updated.reason },
		);
	}
	if (decision === "rejected") await closeAppDraft(context.env, updated, false);
	return { proposal: mapCollaborationProposal(updated) };
}

const collaborationAccept = authorOs.collaboration.accept.handler(
	({ context, input }) => collaborationDecision(context, input, "accepted"),
);
const collaborationReject = authorOs.collaboration.reject.handler(
	({ context, input }) => collaborationDecision(context, input, "rejected"),
);

const collaborationMerge = authorOs.collaboration.merge.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const proposal = await requireCollaborationProposal(
			context,
			input.proposalId,
		);
		await validateProposalContent(
			context,
			proposal,
			JSON.parse(proposal.content),
		);
		await requireAppDraftBuilder(context, proposal);
		const draft = OsAppDraftContentSchema.safeParse(
			JSON.parse(proposal.content),
		);
		if (
			draft.success &&
			Object.values(draft.data.files).some(hasAppConflictMarkers)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Resolve draft conflict markers before merging",
			);
		if (
			proposal.status === "merged" &&
			proposal.sequence === input.expectedSequence &&
			proposal.documentType === "gadget" &&
			proposal.resultRevisionId
		) {
			await closeAppDraft(context.env, proposal, true);
			await catchUpOsAppDrafts(
				queryDb(context),
				{
					organizationId: proposal.organizationId,
					workspaceId: proposal.workspaceId,
					gadgetId: proposal.documentId,
				},
				appDraftCatchUpHooks(context.env),
			);
			const revision = await getOsGadgetRevision(queryDb(context), {
				organizationId: proposal.organizationId,
				revisionId: proposal.resultRevisionId,
			});
			if (!revision)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Merged app revision unavailable",
				);
			return {
				proposal: mapCollaborationProposal(proposal),
				revision: mapGadgetRevision(revision),
			};
		}
		const creator = resolveCreator(context);
		const params = {
			organizationId: proposal.organizationId,
			proposalId: proposal.id,
			expectedSequence: input.expectedSequence,
			revisionId: crypto.randomUUID(),
			rationale: input.rationale,
			evidenceRefs: JSON.stringify(input.evidenceRefs),
			mergedByKind: creator.kind,
			mergedById: creator.id,
		};
		const db = queryDb(context);
		const result =
			proposal.documentType === "gadget"
				? await mergeGadgetProposal(
						db,
						params,
						undefined,
						appDraftCatchUpHooks(context.env),
					)
				: await mergeOsCollaborationProposal(db, params);
		if (!result.ok) {
			if (result.reason === "proposal_conflict") {
				throw createError(
					ErrorCodes.CONFLICT,
					"Proposal is not accepted at the expected sequence",
				);
			}
			const currentRevision =
				proposal.documentType === "gadget"
					? ((
							await listOsGadgetRevisions(
								queryDb(context),
								{
									organizationId: proposal.organizationId,
									gadgetId: proposal.documentId,
								},
								{ limit: 1 },
							)
						)[0]?.revision ?? null)
					: ((
							await listOsOutputRevisions(
								queryDb(context),
								{
									organizationId: proposal.organizationId,
									outputId: proposal.documentId,
								},
								{ limit: 1 },
							)
						)[0]?.revision ?? null);
			throw revisionConflict(
				proposal.documentType === "gadget" ? "Gadget" : "Output",
				proposal.baseRevision,
				currentRevision,
			);
		}
		await closeAppDraft(context.env, result.proposal, true);
		return {
			proposal: mapCollaborationProposal(result.proposal),
			revision:
				proposal.documentType === "gadget"
					? mapGadgetRevision(result.revision as OsGadgetRevisionRow)
					: mapOsOutputRevisionRow(result.revision as OsOutputRevisionRow),
		};
	},
);

async function resolveBlueprintAppUpdate(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string },
) {
	if (!hasRequiredScope(context, "apps:write")) return null;
	const [workspace, gadget] = await Promise.all([
		requireWorkspace(context, input.workspaceId),
		requireGadget(context, input.workspaceId, input.gadgetId),
	]);
	if (
		!workspace.sourceBlueprintId ||
		!gadget.sourceBlueprintRevisionId ||
		!gadget.currentRevisionId ||
		gadget.status !== "active"
	)
		return null;
	if ((await appDraftRole(context, workspace.id)) !== "build") return null;

	const organizationId = workspace.organizationId;
	const db = queryDb(context);
	const blueprint = await getOsBlueprint(db, {
		organizationId,
		blueprintId: workspace.sourceBlueprintId,
	});
	if (!blueprint?.currentRevisionId || blueprint.status !== "published")
		return null;
	const [installed, release] = await Promise.all([
		getOsBlueprintRevision(db, {
			organizationId,
			revisionId: gadget.sourceBlueprintRevisionId,
		}),
		getOsBlueprintRevision(db, {
			organizationId,
			revisionId: blueprint.currentRevisionId,
		}),
	]);
	if (
		!release?.publishedAt ||
		release.blueprintId !== blueprint.id ||
		release.id === gadget.sourceBlueprintRevisionId ||
		(installed && installed.blueprintId !== blueprint.id) ||
		release.revision <=
			(installed?.revision ?? workspace.sourceBlueprintRevisionNumber ?? 0)
	)
		return null;

	const next = parseStoredOsBlueprintDefinition(
		release.definition,
	).gadgets.find((app) => app.name === gadget.name);
	if (!next?.files) return null;
	const current = await loadAppRuntimeRevision(
		db,
		{ organizationId, gadgetId: gadget.id },
		gadget.currentRevisionId,
	);
	const base =
		installed &&
		parseStoredOsBlueprintDefinition(installed.definition).gadgets.find(
			(app) => app.name === gadget.name,
		);
	const target = {
		releaseId: release.id,
		appRevisionId: gadget.currentRevisionId,
	};
	const replacement = { manifest: next.manifest, files: next.files };
	if (!base?.files) return { target, replacement, merge: null, organizationId };
	const merge = mergeBlueprintApp(
		{ manifest: base.manifest, files: base.files },
		current,
		replacement,
	);
	return merge.changed ? { target, replacement, merge, organizationId } : null;
}

const previewBlueprintAppUpdate =
	authorOs.collaboration.previewBlueprintAppUpdate.handler(
		async ({ context, input }) => {
			const update = await resolveBlueprintAppUpdate(context, input);
			if (!update) return { status: "no_change" as const };
			return {
				...update.target,
				status: update.merge ? ("ready" as const) : ("base_missing" as const),
				conflicts: update.merge?.conflicts ?? [],
			};
		},
	);

const createBlueprintAppUpdate =
	authorOs.collaboration.createBlueprintAppUpdate.handler(
		async ({ context, input }) => {
			const update = await resolveBlueprintAppUpdate(context, input);
			if (
				!update ||
				update.target.releaseId !== input.releaseId ||
				update.target.appRevisionId !== input.appRevisionId
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"The app or its blueprint changed. Open the update again.",
				);

			const { merge } = update;
			let content = update.replacement;
			if (merge) {
				if (input.mode !== "merge")
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"This update can be combined with your edits.",
					);
				if (!merge.conflicts.length) content = merge.content;
				else if (input.resolution) content = input.resolution;
				else
					return {
						status: "conflicts" as const,
						conflicts: merge.conflicts,
						manifest: merge.manifestText,
						files: merge.content.files,
					};
			} else if (input.mode !== "replace") {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose whether to replace this app with the new release.",
				);
			}
			if (Object.values(content.files).some(hasAppConflictMarkers))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Resolve the conflicting edits before creating a draft.",
				);
			const validated = await validateProposalContent(
				context,
				{
					workspaceId: input.workspaceId,
					documentId: input.gadgetId,
					documentType: "gadget",
				},
				content,
			);
			const db = queryDb(context);
			const base = await getOsGadgetRevision(db, {
				organizationId: update.organizationId,
				revisionId: input.appRevisionId,
			});
			if (!base || base.gadgetId !== input.gadgetId)
				throw createError(
					ErrorCodes.CONFLICT,
					"The app changed. Open the update again.",
				);

			const creator = resolveCreator(context);
			const proposal = await createOsCollaborationProposal(db, {
				id: crypto.randomUUID(),
				organizationId: update.organizationId,
				workspaceId: input.workspaceId,
				documentType: "gadget",
				documentId: input.gadgetId,
				baseRevisionId: base.id,
				baseRevision: base.revision,
				status: "open",
				...(context.authType === "user" &&
				!context.externalAgentSessionId &&
				!context.ownerHostSessionId
					? { sourceKind: "user" as const, sourceId: creator.id }
					: resolveCollaborationSource(context)),
				sourceAttestationVersion: 1,
				content: JSON.stringify({
					...OsAppDraftContentSchema.parse(validated),
					sourceBlueprintRevisionId: input.releaseId,
				}),
				sequence: 0,
				createdByKind: creator.kind,
				createdById: creator.id,
			});
			return {
				status: "created" as const,
				proposal: mapCollaborationProposal(proposal),
			};
		},
	);

export const osCollaborationProcedures = {
	previewBlueprintAppUpdate,
	createBlueprintAppUpdate,
	list: collaborationList,
	get: collaborationGet,
	create: collaborationCreate,
	updatePreview: collaborationUpdatePreview,
	accept: collaborationAccept,
	reject: collaborationReject,
	merge: collaborationMerge,
};
