import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import { osAgentBrowserChatProcedures } from "./os-agent-browser-chat";
import { osWorkspaceChatTurnProcedures } from "./os-workspace-chat-turn";
import { readWorkApps } from "../../services/work-apps";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { chatMoveVisibility } from "../../services/workspace-chat-destinations";
import { recordChatPlacementLesson } from "../../services/chat-placement-memory";
import { listWritableWorkspaceChatDestinations } from "@tedix/db/queries/os-workspace-access";
import { singleAppStarter } from "@tedix/api-contract/utils/os-app-starter";
import { verifiedExternalAgent } from "./work-items-principal";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { readGadgetExecutionBody } from "../../services/os-gadget-execution-body-store";
import { env } from "cloudflare:workers";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { sumRunCredits } from "@tedix/db/queries/billing/spending";
import {
	requireCollaboratorIdentity,
	requireWorkspaceCollaboratorAccess,
} from "../../services/os-workspace-collaborators";
import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { getRequestOrganizationMembership } from "../org-membership";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { installDocument, installOutputEditor } from "./os-editor-blueprints";
import { upgradeStaleOutputEditor } from "../../services/os-output-editor";
import { validateAppSource } from "../../services/os-app-validation";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { saveWorkspaceBlueprint } from "./os-blueprint-save";
import { osBlueprintApplyProcedures } from "./os-blueprint-apply";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { installDefaultWorkApps } from "../../services/default-work-apps";
import { getPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import {
	personalDelegationSource,
	validatePersonalRunSources,
} from "../../services/personal-resource-delegation-authority";
import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsBlueprintDefinition,
	type OsDerivedResourceAccess,
	type OsBlueprintPreflight,
	type OsBlueprintResourceBinding,
	type OsBlueprintUpgradeReport,
	type OsWorkspaceBlueprintDecision,
	parseStoredOsBlueprintDefinition,
	OsDerivedAccessEnvelopeSchema,
	OsGadgetManifestSchema,
} from "@tedix/api-contract/schemas/os-workspaces";
import type { WorkItemExecutionPreflight } from "@tedix/api-contract/schemas/work-items";
import { createApprovalRequest } from "@tedix/db/queries/approvals";
import {
	CATALOG_PREVIEW_APP_LIMIT,
	createOsBlueprint,
	createOsBlueprintRevision,
	getCatalogOsBlueprint,
	getOsBlueprint,
	getOsBlueprintRevision,
	importOsBlueprint,
	listCatalogOsBlueprints,
	setCatalogOsBlueprintFeatured,
	listOsBlueprintRevisions,
	listOsBlueprints,
	publishOsBlueprintRevision,
	setOsBlueprintVisibility,
} from "@tedix/db/queries/os-workspaces/blueprints";
import {
	applyOsBlueprintUpgrade,
	type OsBlueprintUpgradeGadgetInsert,
	type OsBlueprintUpgradeGadgetSync,
	recordOsWorkspaceBlueprintDecision,
} from "@tedix/db/queries/os-workspaces/upgrade";
import { getOrganizationDisplayName } from "@tedix/db/queries/organizations";
import { getRunArtifact } from "@tedix/db/queries/skill-run-artifacts";
import {
	createOsGadgetExecution,
	cutOverOsGadgetExecutionOutput,
	getOsGadgetExecution,
	listOsGadgetExecutions,
	settleOsGadgetExecutionFromRun,
} from "@tedix/db/queries/os-workspaces/executions";
import {
	getSkillRun,
	type SkillRunRuntimeEnvironment,
} from "@tedix/db/queries/skill-runs";
import { getTediOrganizationId } from "@tedix/db/queries/tedis";
import { getWorkItemById } from "@tedix/db/queries/work-items/crud";
import {
	createOsGadget,
	createOsGadgetRevision,
	getOsGadget,
	getOsGadgetCode,
	getOsGadgetCodeHash,
	getOsGadgetRevision,
	listOsGadgetRevisions,
	listOsGadgets,
	listOsWorkApps,
	restoreOsGadget,
	searchOsWorkspaceApps,
	updateOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { osGadgetCodeSha256 } from "@tedix/db/queries/os-workspaces/gadget-code";
import { AppRuntimeFilesSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { instantiateOsBlueprint } from "../../services/os-workspace-outputs";
import { buildBlueprintOutputRows } from "../../services/blueprint-outputs";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type {
	NewOsGadgetExecutionRow,
	OsBlueprintRevisionRow,
	OsBlueprintRow,
	OsGadgetExecutionRow,
	OsWorkspaceRow,
} from "@tedix/db/schema/os-workspaces";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import { extractMediaBytes, signMediaUrl } from "../../lib/skill-media-url";
import { untrustedContentBaseUrl } from "../../lib/untrusted-origin";
import {
	chosenStewardTediId,
	resolveOsBlueprintPreflight,
} from "../../services/os-blueprint-preflight";
import {
	installBlueprintPortableAssets,
	linkBlueprintPortableAssets,
} from "../../services/os-blueprint-portable-assets";
import {
	buildForkLineage,
	buildOsBlueprintExport,
	parseBlueprintLineage,
	verifyOsBlueprintExport,
} from "../../services/os-blueprint-portability";
import {
	resolveOsBlueprintUpgradeReport,
	summarizeOsBlueprintUpgradeReport,
} from "../../services/os-blueprint-upgrade";
import {
	authorizeGadgetInference,
	dispatchGovernedGadgetExecution,
	dispatchedReceiptStatus,
	gadgetPreflightSubject,
	resolveGadgetExecutable,
} from "../../services/os-gadget-approval-settlement";
import { resolveWorkItemExecutionPreflight } from "../../services/work-item-execution-preflight";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import * as collaborationProcedures from "./os-workspace-collaboration";
import * as workspaceLibrary from "./os-workspace-library";
import * as workspaceActivity from "./os-workspace-activity";
import * as workspaceInspections from "./os-workspace-inspections";
import * as workspaceResources from "./os-workspace-resources";
import * as workspaceFiles from "./os-workspace-files";
import * as workspaceSchedules from "./os-workspace-schedules";
import * as workspaceWork from "./os-workspace-work";
import * as outputProcedures from "./os-workspace-outputs";
import * as resourceLifecycle from "./os-resource-lifecycle";
import {
	mapBlueprint,
	mapBlueprintRevision,
	mapGadget,
	mapGadgetExecution,
	mapGadgetRevision,
	mapWorkspace,
	parseInstantiationPreflight,
	queryDb,
	rethrowNameConflict,
	requireBlueprint,
	requireGadget,
	requireWorkspace,
	isUniqueConstraintError,
	uniqueConstraintTable,
	revisionConflict,
	resolveCreator,
} from "./os-workspaces-shared";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import {
	AUTHZ,
	type BaseContext,
	createError,
	ErrorCodes,
	withAuth,
	withAuthorization,
} from "../orpc";
import { OS_WORKSPACES_AUDIT, osAudit } from "../os-audit";
import { readGalleryBlueprintPage } from "../../lib/blueprint-landing";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
// The OS workspace domain is tenant infrastructure, guarded per verb on
// the least-privilege os:* taxonomy (settings:manage remains sufficient for
// every verb) plus the apps:read / apps:write machine scopes.
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);
const runOs = authed.use(AUTHZ.osRun);
const publishOs = authed.use(AUTHZ.osPublish);

type ChatAddress = { workspaceId: string; conversationId: string };
type ChatScope = { organizationId: string; workspaceId: string };

function conversationRuntime(context: BaseContext) {
	const runtime = (
		context.env as unknown as {
			WORKSPACE_RUNTIME?: {
				conversationRedirect(
					scope: ChatScope,
					id: string,
				): Promise<ChatAddress | null>;
				moveConversation(
					scope: ChatScope,
					id: string,
					targetWorkspaceId: string,
				): Promise<
					| { ok: true; destination: ChatAddress }
					| {
							ok: false;
							reason:
								| "missing"
								| "busy"
								| "different_destination"
								| "interrupted";
					  }
				>;
			};
		}
	).WORKSPACE_RUNTIME;
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable",
		);
	return runtime;
}

async function requireChatWorkspace(context: BaseContext, workspaceId: string) {
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
		{ collaborators: false },
	);
	if (workspace.organizationId !== requireOrgId(context))
		throw createError(ErrorCodes.NOT_FOUND, "Workspace not found");
	return workspace;
}

const conversationMoveTargets = readOs.conversations.moveTargets.handler(
	async ({ context, input }) => {
		const source = await requireChatWorkspace(context, input.workspaceId);
		const workspaces = await listWritableWorkspaceChatDestinations(
			queryDb(context),
			source.organizationId,
			requireCollaboratorIdentity(context),
			context.authType === "user" ? "user" : "tedi",
		);
		return {
			items: workspaces
				.filter(({ id }) => id !== source.id)
				.map(({ id, name, description, updatedAt, visibility }) => ({
					id,
					name,
					description,
					updatedAt,
					visibilityNotice: chatMoveVisibility(source.visibility, visibility),
				}))
				.sort(
					(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
				),
		};
	},
);

const conversationMove = authorOs.conversations.move.handler(
	async ({ context, input }) => {
		const [source, target] = await Promise.all([
			requireChatWorkspace(context, input.workspaceId),
			requireChatWorkspace(context, input.targetWorkspaceId),
		]);
		const visibilityNotice = chatMoveVisibility(
			source.visibility,
			target.visibility,
		);
		if (visibilityNotice && !input.confirmVisibility)
			throw createError(ErrorCodes.BAD_REQUEST, visibilityNotice);
		let result;
		try {
			result = await conversationRuntime(context).moveConversation(
				{ organizationId: source.organizationId, workspaceId: source.id },
				input.conversationId,
				target.id,
			);
		} catch (error) {
			console.error("Workspace chat move did not finish", error);
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The move could not finish. Retry with the same destination.",
			);
		}
		if (result.ok) {
			if (context.authType === "user")
				await recordChatPlacementLesson(context, {
					organizationId: source.organizationId,
					userId: requireCollaboratorIdentity(context),
					outcome: input.proposal ? "accepted" : "manual",
					fromName: source.name,
					toName: target.name,
					reason: input.proposal?.reason,
				});
			return { destination: result.destination, visibilityNotice };
		}
		if (result.reason === "interrupted")
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The move could not finish. Retry with the same destination.",
			);
		if (result.reason === "missing")
			throw createError(ErrorCodes.NOT_FOUND, "Conversation not found");
		throw createError(
			ErrorCodes.CONFLICT,
			result.reason === "busy"
				? "Finish the reply, queued messages and pending decisions before moving this chat."
				: "This conversation is already moving or has moved to another workspace.",
		);
	},
);

const conversationDeclineMove = authorOs.conversations.declineMove.handler(
	async ({ context, input }) => {
		if (context.authType !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person who was asked can decline a proposal",
			);
		const [source, target] = await Promise.all([
			requireChatWorkspace(context, input.workspaceId),
			requireChatWorkspace(context, input.targetWorkspaceId),
		]);
		return {
			recorded: await recordChatPlacementLesson(context, {
				organizationId: source.organizationId,
				userId: requireCollaboratorIdentity(context),
				outcome: "declined",
				fromName: source.name,
				toName: target.name,
				reason: input.reason,
			}),
		};
	},
);

const conversationRedirect = readOs.conversations.redirect.handler(
	async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		requireCollaboratorIdentity(context);
		const initialWorkspace = await getOsWorkspace(queryDb(context), {
			organizationId,
			workspaceId: input.workspaceId,
		});
		if (!initialWorkspace) return { destination: null };
		const runtime = conversationRuntime(context);
		let destination = await runtime.conversationRedirect(
			{ organizationId, workspaceId: input.workspaceId },
			input.conversationId,
		);
		const seen = new Set<string>();
		while (destination) {
			const { workspaceId, conversationId } = destination;
			const key = `${workspaceId}:${conversationId}`;
			if (seen.has(key)) return { destination: null };
			seen.add(key);
			const next = await runtime.conversationRedirect(
				{ organizationId, workspaceId },
				conversationId,
			);
			if (next) {
				destination = next;
				continue;
			}
			try {
				const { workspace } = await requireWorkspaceCollaboratorAccess(
					context,
					workspaceId,
					"metadata.read",
					{ collaborators: false },
				);
				return {
					destination:
						workspace.organizationId === organizationId ? destination : null,
				};
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === ErrorCodes.FORBIDDEN ||
						error.code === ErrorCodes.NOT_FOUND)
				)
					return { destination: null };
				throw error;
			}
		}
		return { destination: null };
	},
);

const workspaceConversationCharges = authed.workspaces.conversationCharges
	.use(AUTHZ.billingRead)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const { workspace, callerId } = await requireWorkspaceCollaboratorAccess(
			context,
			input.workspaceId,
			"app.chat",
		);
		const membership =
			context.authType === "user" && workspace.organizationId === organizationId
				? await getRequestOrganizationMembership(
						context,
						organizationId,
						callerId,
					)
				: null;
		if (membership?.status !== "active")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Active workspace membership required",
			);

		const now = new Date().toISOString();
		const pool = await getCreditPoolSnapshot(context.db, {
			organizationId,
			now,
		});
		if (!pool || now < pool.periodStart || now >= pool.periodEnd)
			return { periodStart: null, credits: 0, chargeCount: 0 };

		const runtime = (
			env as unknown as {
				WORKSPACE_RUNTIME?: {
					listConversationTurnIds(
						scope: { organizationId: string; workspaceId: string },
						conversationId: string,
					): Promise<string[]>;
				};
			}
		).WORKSPACE_RUNTIME;
		if (!runtime)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Workspace runtime unavailable",
			);
		const runIds = await runtime.listConversationTurnIds(
			{ organizationId, workspaceId: workspace.id },
			input.conversationId,
		);
		const charges = await sumRunCredits(context.db, {
			organizationId,
			runIds,
			workspaceChat: {
				workspaceId: workspace.id,
				periodStart: pool.periodStart,
			},
		});
		return { periodStart: pool.periodStart, ...charges };
	});

const workspacesChangeRecords = readOs.workspaces.changeRecords.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const subject =
			context.authType === "user" ? context.user?.sub : context.descopeUserId;
		const membership = subject
			? await getRequestOrganizationMembership(
					context,
					workspace.organizationId,
					subject,
				)
			: null;
		if (membership?.status !== "active")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Active workspace membership required",
			);
		const runtime = (
			env as unknown as {
				WORKSPACE_RUNTIME?: {
					exportChangeRecords(
						scope: { organizationId: string; workspaceId: string },
						query: OsWorkspaceChangeRecordsQuery,
					): Promise<OsWorkspaceChangeRecordsExport>;
				};
			}
		).WORKSPACE_RUNTIME;
		if (!runtime)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Workspace runtime unavailable",
			);
		return runtime.exportChangeRecords(
			{ organizationId: workspace.organizationId, workspaceId: workspace.id },
			input,
		);
	},
);

const workspacesExportMemory = authed
	.use(AUTHZ.osAdmin)
	.workspaces.exportMemory.handler(async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const runtime = (
			env as unknown as {
				WORKSPACE_RUNTIME?: {
					exportMemory(scope: {
						organizationId: string;
						workspaceId: string;
					}): Promise<{ bundle: string; keys: number; revisions: number }>;
				};
			}
		).WORKSPACE_RUNTIME;
		if (!runtime)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Workspace runtime unavailable",
			);
		return runtime.exportMemory({
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});
	});

const undoFileAction = authorOs.workspaces.undoFileAction.handler(
	async ({ input, context }) => {
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		if (!userId || context.browserAgentSeat || context.externalAgentPrincipalId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a person can undo a chat file action",
			);
		const workspace = await requireWorkspace(context, input.workspaceId);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		await requireWorkspaceCollaboratorAccess(
			context,
			workspace.id,
			"files.write",
		);
		const runtime = (
			env as unknown as {
				WORKSPACE_RUNTIME?: {
					readFileActionUndo(
						scope: { organizationId: string; workspaceId: string },
						approvalId: string,
					): Promise<WorkspaceFileUndo | undefined>;
				};
			}
		).WORKSPACE_RUNTIME;
		if (!runtime)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Workspace runtime unavailable",
			);
		const undo = await runtime.readFileActionUndo(scope, input.approvalId);
		if (!undo)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This action has no change to undo",
			);
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		await workspaceFileAction(context.env, {
			...scope,
			userId,
			phase: "undo",
			undo,
		});
		return { undone: true as const };
	},
);

const installWorkDefaults = authorOs.gadgets.installWorkDefaults.handler(
	async ({ context }) =>
		installDefaultWorkApps(
			queryDb(context),
			requireOrgId(context),
			resolveCreator(context),
		),
);

const workApps = readOs.gadgets.workApps.handler(async ({ input, context }) => {
	const { resolveOsWorkspaceViewer } =
		await import("../../services/os-workspace-visibility");
	const viewer = await resolveOsWorkspaceViewer(context);
	const rows =
		input.sidebar || input.entry || input.projectDashboardsInWorkspace
			? await listOsWorkApps(
					queryDb(context),
					requireOrgId(context),
					viewer,
					input.limit + 1,
					{
						sidebar: input.sidebar,
						entry: input.entry,
						workspaceId: input.projectDashboardsInWorkspace,
						projectDashboards: !!input.projectDashboardsInWorkspace,
					},
				)
			: await readWorkApps(
					queryDb(context),
					requireOrgId(context),
					viewer,
					input.limit + 1,
				);
	return {
		items: rows.slice(0, input.limit).map((row) => ({
			gadget: mapGadget(row.gadget),
			currentRevision: mapGadgetRevision(row.revision),
		})),
		truncated: rows.length > input.limit,
	};
});

const gadgetsSearch = readOs.gadgets.search.handler(
	async ({ input, context }) => {
		const { resolveOsWorkspaceViewer } =
			await import("../../services/os-workspace-visibility");
		return {
			items: await searchOsWorkspaceApps(
				queryDb(context),
				requireOrgId(context),
				await resolveOsWorkspaceViewer(context),
				input,
			),
		};
	},
);

const gadgetsList = readOs.gadgets.list.handler(async ({ input, context }) => {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const rows = await listOsGadgets(queryDb(context), workspace.organizationId, {
		workspaceId: workspace.id,
		status: input.status,
		limit: input.limit + 1,
		offset: input.offset,
	});
	return {
		items: rows.slice(0, input.limit).map(mapGadget),
		truncated: rows.length > input.limit,
		nextOffset:
			rows.length > input.limit ? (input.offset ?? 0) + input.limit : null,
	};
});

const gadgetsCreate = authorOs.gadgets.create.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsGadget(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				name: input.name,
				description: input.description ?? null,
				status: "active",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { gadget: mapGadget(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"An app with this name already exists in the workspace",
			);
		}
	},
);

const gadgetsGet = readOs.gadgets.get.handler(async ({ input, context }) => {
	let gadget = await requireGadget(context, input.workspaceId, input.gadgetId);
	let currentRevision = gadget.currentRevisionId
		? await getOsGadgetRevision(queryDb(context), {
				organizationId: gadget.organizationId,
				revisionId: gadget.currentRevisionId,
			})
		: undefined;
	// A stale Doc, Sheet or Slides editor is brought current before it is
	// served, wherever the gadget was opened from; anything else answers
	// with the revision it found.
	if (currentRevision) {
		const upgraded = await upgradeStaleOutputEditor(
			context,
			gadget,
			currentRevision,
		);
		if (upgraded) {
			gadget = upgraded.gadget;
			currentRevision = upgraded.revision;
		}
	}
	return {
		gadget: mapGadget(gadget),
		currentRevision: currentRevision
			? mapGadgetRevision(currentRevision)
			: null,
	};
});

const gadgetsRevise = authorOs.gadgets.revise.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const revisionId = crypto.randomUUID();
		// A runtime app is its code: the files and the manifest land together or
		// not at all, and no other kind of app may smuggle code in.
		const runtimeApp = isAppRuntimeManifest(input.manifest);
		if (runtimeApp && !input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A runtime app revision needs its files (server.js and client.js)",
			);
		if (!runtimeApp && input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a tedix:runtime/v1 app carries source files",
			);
		if (runtimeApp && input.files)
			await validateAppSource(
				context.env,
				input.files,
				input.manifest.config?.compatibilityDate,
			);
		const result = await createOsGadgetRevision(db, {
			id: revisionId,
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
			manifest: JSON.stringify(input.manifest),
			sourceArtifactRef: input.sourceArtifactRef ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
			code: input.files
				? {
						files: JSON.stringify(input.files),
						codeLength: appRuntimeCodeLength(input.files),
					}
				: undefined,
		});
		if (!result.ok) {
			if (result.reason === "gadget_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
			}
			const [latest] = await listOsGadgetRevisions(
				db,
				{ organizationId: gadget.organizationId, gadgetId: gadget.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Gadget",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		const advanced = await getOsGadget(db, {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		return {
			gadget: mapGadget(advanced ?? gadget),
			revision: mapGadgetRevision(result.revision),
		};
	},
);

const gadgetsGetCode = readOs.gadgets.getCode.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const db = queryDb(context);
		const revisionId = input.revisionId ?? gadget.currentRevisionId;
		if (!revisionId) return { code: null };
		const revision = await getOsGadgetRevision(db, {
			organizationId: gadget.organizationId,
			revisionId,
		});
		if (!revision || revision.gadgetId !== gadget.id)
			throw createError(ErrorCodes.NOT_FOUND, "OS app revision not found");
		const scope = {
			organizationId: gadget.organizationId,
			revisionId: revision.id,
		};
		// A caller that already holds these files gets the hash alone; the
		// files themselves are not read from the database.
		if (input.knownFilesSha256?.length) {
			const known = await getOsGadgetCodeHash(db, scope);
			if (!known) return { code: null };
			if (
				known.filesSha256 &&
				input.knownFilesSha256.includes(known.filesSha256)
			)
				return {
					code: {
						revisionId: revision.id,
						revision: revision.revision,
						filesSha256: known.filesSha256,
						codeLength: known.codeLength,
						createdAt: known.createdAt,
					},
				};
		}
		const row = await getOsGadgetCode(db, scope);
		if (!row) return { code: null };
		return {
			code: {
				revisionId: revision.id,
				revision: revision.revision,
				filesSha256: row.filesSha256 ?? (await osGadgetCodeSha256(row.files)),
				files: AppRuntimeFilesSchema.parse(JSON.parse(row.files)),
				codeLength: row.codeLength,
				createdAt: row.createdAt,
			},
		};
	},
);

const gadgetsArchive = authorOs.gadgets.archive.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		await assertRowDependentsClear(
			context,
			{
				kind: "gadget",
				workspaceId: gadget.workspaceId,
				id: gadget.id,
				orgId: gadget.organizationId,
				noun: "app",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsGadget(
			queryDb(context),
			{ organizationId: gadget.organizationId, gadgetId: gadget.id },
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

const gadgetsRestore = authorOs.gadgets.restore.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const row = await restoreOsGadget(queryDb(context), {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

const gadgetsRename = authorOs.gadgets.rename.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const row = await updateOsGadget(
			queryDb(context),
			{ organizationId: gadget.organizationId, gadgetId: gadget.id },
			{ name: input.name },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

// =============================================================================
// GOVERNED GADGET EXECUTION — dispatch through skill-runtime
// =============================================================================

/**
 * Deterministic execution id for a caller idempotency key, mirroring
 * skill-runtime's `deriveIdempotentRunId` (SHA-256 → UUID-shaped, version 8):
 * the execution id IS the dispatched run id, so a duplicate key derives the
 * same receipt identity here and the same run identity in the runtime.
 */
async function deriveGadgetExecutionId(input: {
	orgId: string;
	gadgetId: string;
	runtimeEnvironment: string;
	approvalMode: "policy" | "required";
	idempotencyKey: string;
}): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				"os-gadget-execution",
				input.orgId,
				input.gadgetId,
				`runtime-environment:${input.runtimeEnvironment}`,
				`approval-mode:${input.approvalMode}`,
				input.idempotencyKey,
			].join("\0"),
		),
	);
	const bytes = new Uint8Array(digest).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The template's owned-tedi guard: the tedi must live in the caller's organization. */
async function requireOwnedTedi(
	context: BaseContext,
	tediId: string,
	organizationId: string,
): Promise<void> {
	const tediOrganizationId = await getTediOrganizationId(context.db, tediId);
	if (tediOrganizationId !== organizationId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
}

/**
 * Park a governed run for human approval as a REAL approval card.
 *
 * The shared approval Workflow is the durable continuation owner. A resolver
 * only flips the D1 approval latch and signals that Workflow; the Workflow
 * rechecks policy and budget, claims this exact receipt, and resumes it without
 * a second browser or API action.
 */
async function parkGadgetApproval(
	context: BaseContext,
	params: {
		executionId: string;
		orgId: string;
		tediId: string;
		gadgetId: string;
		gadgetName: string;
		skillSlug: string;
	},
): Promise<string> {
	const id = crypto.randomUUID();
	const now = new Date();
	const ttlHours = 72;
	const workflowId = `approval-${id}`;
	await createApprovalRequest(context.db, {
		id,
		tediId: params.tediId,
		orgId: params.orgId,
		actionType: "os_gadget_execution",
		description: `Gadget "${params.gadgetName}" requests dispatch of skill ${params.skillSlug} (execution ${params.executionId})`,
		payload: {
			executionId: params.executionId,
			gadgetId: params.gadgetId,
			skillSlug: params.skillSlug,
		},
		createdAt: now.toISOString(),
		expiresAt: new Date(
			now.getTime() + ttlHours * 60 * 60 * 1000,
		).toISOString(),
		workflowId,
	});
	try {
		await context.env.APPROVAL_WORKFLOW?.create({
			id: workflowId,
			params: {
				approvalRequestId: id,
				tediId: params.tediId,
				orgId: params.orgId,
				ttlHours,
			},
		});
	} catch (error) {
		console.error("Failed to start gadget approval workflow", {
			exception: safeExceptionTopology(error),
		});
	}
	return id;
}

const gadgetsRun = runOs.gadgets.run.handler(async ({ input, context }) => {
	const gadget = await requireGadget(
		context,
		input.workspaceId,
		input.gadgetId,
	);
	const workspace = await requireWorkspace(context, input.workspaceId);
	const creator = resolveCreator(context);
	const db = queryDb(context);
	const orgId = gadget.organizationId;

	// Deterministic receipt identity: a caller idempotencyKey derives the
	// execution id, so a duplicate admission returns the recorded receipt
	// instead of admitting (and paying for) the run twice.
	const executionId = input.idempotencyKey
		? await deriveGadgetExecutionId({
				orgId,
				gadgetId: gadget.id,
				runtimeEnvironment: context.env.ENVIRONMENT,
				approvalMode: input.approvalMode,
				idempotencyKey: input.idempotencyKey,
			})
		: crypto.randomUUID();
	if (input.idempotencyKey) {
		const existing = await getOsGadgetExecution(db, {
			organizationId: orgId,
			executionId,
		});
		if (existing && existing.gadgetId === gadget.id) {
			return {
				execution: mapGadgetExecution(
					await readWorkspaceExecutionOutput(context, existing),
				),
			};
		}
	}

	const reasons: string[] = [];
	if (gadget.status !== "active") {
		reasons.push("app is archived");
	}
	const revision = gadget.currentRevisionId
		? await getOsGadgetRevision(db, {
				organizationId: orgId,
				revisionId: gadget.currentRevisionId,
			})
		: undefined;
	if (!revision) {
		reasons.push("app has no revision to run");
	}
	const manifest = revision
		? OsGadgetManifestSchema.parse(JSON.parse(revision.manifest))
		: null;
	const declared = manifest?.capabilities ?? [];
	const requested = input.capabilities ?? declared;
	for (const capability of new Set(requested)) {
		if (!declared.includes(capability)) {
			reasons.push(`undeclared capability: ${capability}`);
		}
	}
	const declaredResourceGrants = manifest?.resourceGrants ?? [];
	const executable = manifest
		? await resolveGadgetExecutable(context, orgId, manifest)
		: "App has no executable revision";
	const grantedResources: Array<
		OsDerivedResourceAccess & { slot: string; name: string }
	> = [];
	if (declaredResourceGrants.length > 0) {
		const resources = await listOsWorkspaceResources(db, {
			organizationId: orgId,
			workspaceId: gadget.workspaceId,
			status: "active",
			limit: 200,
		});
		const resourcesBySlot = new Map(
			resources
				.filter((resource) => resource.slot)
				.map((resource) => [resource.slot, resource]),
		);
		for (const grant of declaredResourceGrants) {
			const resource = resourcesBySlot.get(grant.slot);
			if (!resource) {
				reasons.push(`resource slot ${grant.slot} has no active selection`);
				continue;
			}
			if (resource.connectionScope === "user") {
				try {
					if (typeof executable === "string")
						throw baseErrorConstructors.BAD_REQUEST({ message: executable });
					const rows = await Promise.all(
						input.resourceDelegationIds.map((id) =>
							getPersonalResourceDelegation(context.db, {
								organizationId: orgId,
								id,
							}),
						),
					);
					const matching = rows.filter(
						(row) =>
							row?.resourceId === resource.id &&
							row.workspaceId === resource.workspaceId &&
							row.tediId === input.tediId &&
							row.skillId === executable.skill.id,
					);
					if (
						matching.length !== 1 ||
						!matching[0] ||
						grant.operations.some(
							(operation) => !matching[0]!.operations.includes(operation),
						)
					)
						throw baseErrorConstructors.BAD_REQUEST({
							message:
								"Select exactly one valid personal resource consent covering this app grant",
						});
					const source = {
						...personalDelegationSource(matching[0]),
						operations: grant.operations,
					};
					await validatePersonalRunSources(context, {
						tediId: input.tediId,
						skillId: executable.skill.id,
						resourceAccessEnvelope: { version: 1, sources: [source] },
					});
					grantedResources.push({
						...source,
						slot: grant.slot,
						name: resource.name,
					});
				} catch (error) {
					reasons.push(
						`resource slot ${grant.slot}: ${error instanceof Error ? error.message : "personal consent denied"}`,
					);
				}
				continue;
			}
			const availability = await resolveWorkspaceResourceAvailability(context, {
				...resource,
				requiredScopes: JSON.parse(resource.requiredScopes) as string[],
			});
			if (availability.status !== "available") {
				reasons.push(
					`resource slot ${grant.slot} is unavailable: ${availability.status}`,
				);
				continue;
			}
			grantedResources.push({
				workspaceResourceId: resource.id,
				workspaceId: resource.workspaceId,
				slot: grant.slot,
				providerId: resource.providerId,
				connectionScope: "tenant",
				requiredScopes: JSON.parse(resource.requiredScopes) as string[],
				resourceType: resource.resourceType,
				providerResourceId: resource.providerResourceId,
				name: resource.name,
				operations: grant.operations,
			});
		}
	}

	const baseReceipt = {
		id: executionId,
		organizationId: orgId,
		workspaceId: gadget.workspaceId,
		gadgetId: gadget.id,
		revisionId: revision?.id ?? null,
		revision: revision?.revision ?? null,
		input: input.input === undefined ? null : JSON.stringify(input.input),
		tediId: input.tediId,
		workItemId: input.workItemId ?? null,
		runtimeEnvironment: context.env.ENVIRONMENT ?? null,
		agentSessionId: context.externalAgentSessionId ?? null,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: new Date().toISOString(),
		resourceAccessEnvelope: JSON.stringify({
			version: 1,
			sources: grantedResources.map(
				({ slot: _slot, name: _name, ...source }) => source,
			),
		}),
	};

	/** Insert the receipt; a concurrent duplicate of the same idempotent id resolves to the first admission's receipt. */
	const persistReceipt = async (
		receipt: NewOsGadgetExecutionRow,
	): Promise<OsGadgetExecutionRow> => {
		try {
			return await createOsGadgetExecution(db, receipt);
		} catch (error) {
			if (isUniqueConstraintError(error)) {
				const existing = await getOsGadgetExecution(db, {
					organizationId: orgId,
					executionId,
				});
				if (existing && existing.gadgetId === gadget.id) return existing;
			}
			throw error;
		}
	};

	const denyReceipt = async (
		denialReasons: string[],
		decisions?: WorkItemExecutionPreflight["decisions"],
	) => {
		const row = await persistReceipt({
			...baseReceipt,
			status: "denied",
			grantedCapabilities: JSON.stringify([]),
			policyDecision: JSON.stringify({
				allowed: false,
				reasons: denialReasons,
				...(decisions ? { decisions } : {}),
			}),
		});
		return { execution: mapGadgetExecution(row) };
	};

	// Fast local denial — manifest-level failures deny before governed
	// capability, policy, and budget resolution.
	if (reasons.length > 0 || !manifest) {
		return denyReceipt(
			reasons.length > 0 ? reasons : ["app has no revision to run"],
		);
	}
	if (!revision) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Runnable app revision disappeared after admission",
		);
	}

	// ---- Governed dispatch: the gadget run IS a skill-runtime run ----
	await requireOwnedTedi(context, input.tediId, orgId);
	if (input.workItemId) {
		const workItem = await getWorkItemById(context.db, input.workItemId);
		if (!workItem || workItem.orgId !== orgId) {
			throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
		}
	}

	if (typeof executable === "string") {
		return denyReceipt([executable]);
	}

	// Capability/policy/approval preflight via the shared work-item execution
	// machinery, on a synthetic subject derived from the gadget manifest.
	const preflight = await resolveWorkItemExecutionPreflight({
		db: context.db,
		env: context.env,
		workItem: gadgetPreflightSubject({
			subjectId: input.workItemId ?? executionId,
			orgId,
			tediId: input.tediId,
			requestedCapabilities: requested,
		}),
	});
	if (preflight.status === "blocked" || preflight.status === "not_configured") {
		return denyReceipt(
			preflight.blockingReasons.length > 0
				? preflight.blockingReasons
				: ["capability preflight blocked the dispatch"],
			preflight.decisions,
		);
	}
	if (
		preflight.status === "needs_approval" ||
		input.approvalMode === "required"
	) {
		const approvalRequestId = await parkGadgetApproval(context, {
			executionId,
			orgId,
			tediId: input.tediId,
			gadgetId: gadget.id,
			gadgetName: gadget.name,
			skillSlug: executable.slug,
		});
		const row = await persistReceipt({
			...baseReceipt,
			status: "awaiting_approval",
			approvalRequestId,
			grantedCapabilities: JSON.stringify(requested),
			policyDecision: JSON.stringify({
				allowed: false,
				reasons: [
					input.approvalMode === "required"
						? "the caller requires explicit human approval before dispatch"
						: "the active policy requires human approval before autonomous dispatch",
				],
				decisions: preflight.decisions,
			}),
		});
		return { execution: mapGadgetExecution(row) };
	}

	// Inference-budget admission; a denial is a receipt, not an exception.
	const budget = await authorizeGadgetInference(context, {
		orgId,
		tediId: input.tediId,
		runtimeProfileId: preflight.runtimeProfile?.id ?? null,
		executionId,
	});
	if (!budget.allowed) {
		return denyReceipt([`billing_denied: ${budget.code}`], preflight.decisions);
	}
	// The run is admitted, so this tedi works in the Workspace from now on. A
	// parked run records no role, not even when its approval resumes it.
	await ensureWorkspaceTediRole(context, {
		organizationId: orgId,
		workspaceId: workspace.id,
		tediId: input.tediId,
		note: "App run executor",
	});

	// Dispatch through skill-runtime — the receipt id IS the run id, so the
	// runtime's own admission dedupes an idempotent retry onto the same run.
	const dispatched = await dispatchGovernedGadgetExecution(context, {
		executionId,
		orgId,
		tediId: input.tediId,
		workItemId: input.workItemId ?? null,
		executable,
		input: input.input,
		idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
		resourceAccessEnvelope: OsDerivedAccessEnvelopeSchema.parse(
			JSON.parse(baseReceipt.resourceAccessEnvelope),
		),
		contextEnvelope: {
			version: 1,
			organizationId: orgId,
			workspace: { id: workspace.id, name: workspace.name },
			gadget: {
				id: gadget.id,
				name: gadget.name,
				revisionId: revision.id,
				revision: revision.revision,
			},
			resources: grantedResources.map(
				({
					slot,
					providerId,
					resourceType,
					providerResourceId,
					name,
					operations,
				}) => ({
					slot,
					providerId,
					resourceType,
					providerResourceId,
					name,
					operations,
				}),
			),
		},
	});
	const row = await persistReceipt({
		...baseReceipt,
		status: dispatchedReceiptStatus(dispatched.status),
		grantedCapabilities: JSON.stringify(requested),
		policyDecision: JSON.stringify({
			allowed: true,
			reasons: [],
			decisions: preflight.decisions,
		}),
		runId: dispatched.runId,
		workflowInstanceId: dispatched.workflowInstanceId ?? null,
		executionEpoch: dispatched.executionEpoch ?? 0,
		billingReservationId: budget.reservationId,
	});
	return { execution: mapGadgetExecution(row) };
});

/**
 * Fetch a receipt org-scoped and pin it to the gadget/workspace named in the
 * path. Receipts are audit evidence that survives gadget deletion, so this
 * deliberately verifies against the receipt row instead of requiring the
 * gadget to still exist.
 */
async function requireExecution(
	context: BaseContext,
	input: { workspaceId: string; gadgetId: string; executionId: string },
): Promise<OsGadgetExecutionRow> {
	const organizationId = requireOrgId(context);
	const execution = await getOsGadgetExecution(queryDb(context), {
		organizationId,
		executionId: input.executionId,
	});
	if (
		!execution ||
		execution.gadgetId !== input.gadgetId ||
		execution.workspaceId !== input.workspaceId
	) {
		throw createError(ErrorCodes.NOT_FOUND, "OS app execution not found");
	}
	await requireWorkspace(context, input.workspaceId);
	return execution;
}

const RUN_SETTLEABLE_RECEIPT_STATUSES = new Set([
	"queued",
	"running",
	"paused",
]);

const SKILL_RUN_ENVIRONMENTS: ReadonlySet<string> = new Set([
	"development",
	"staging",
	"production",
]);

/**
 * Settle a dispatched receipt from run evidence at read time. The runtime owns
 * the run; the receipt is its audit projection, and the edge stays stateless —
 * no callback or reconciler holds the pair in sync, so every read of a
 * non-terminal run-linked receipt resolves the run and folds terminal evidence
 * (output, error, costs, epoch) into the receipt exactly once. Terminal
 * receipts are immutable and skip the run read entirely.
 */
async function settleExecutionFromRunEvidence(
	context: BaseContext,
	row: OsGadgetExecutionRow,
): Promise<OsGadgetExecutionRow> {
	if (!row.runId || !RUN_SETTLEABLE_RECEIPT_STATUSES.has(row.status)) {
		return row;
	}
	const environment = row.runtimeEnvironment ?? context.env.ENVIRONMENT;
	if (!environment || !SKILL_RUN_ENVIRONMENTS.has(environment)) return row;
	const run = await getSkillRun(
		context.db,
		row.runId,
		row.organizationId,
		environment as SkillRunRuntimeEnvironment,
	);
	if (!run || run.status === "queued" || run.status === row.status) return row;
	const terminal =
		run.status === "completed" ||
		run.status === "failed" ||
		run.status === "canceled";
	const settled = await settleOsGadgetExecutionFromRun(queryDb(context), {
		runId: row.runId,
		status: run.status,
		...(terminal
			? {
					output:
						run.result === null || run.result === undefined
							? null
							: JSON.stringify(run.result),
					error: run.error ?? null,
					costs:
						run.costSummary == null ? null : JSON.stringify(run.costSummary),
				}
			: {}),
		executionEpoch: run.executionEpoch,
	});
	return settled.find((candidate) => candidate.id === row.id) ?? row;
}

type ExecutionWorkspaceScope = Pick<
	OsGadgetExecutionRow,
	"organizationId" | "workspaceId"
>;

function executionWorkspaceRuntime(context: BaseContext) {
	const { WORKSPACE_RUNTIME: runtime } = context.env as unknown as {
		WORKSPACE_RUNTIME?: {
			archiveDetachedGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string | null,
				sha256: string,
			): Promise<string>;
			copyGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				output: string,
			): Promise<{ executionId: string; sha256: string; bytes: number }>;
			readGadgetExecutionOutput(
				scope: ExecutionWorkspaceScope,
				executionId: string,
				sha256: string,
			): Promise<string>;
		};
	};
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace storage is unavailable",
		);
	return runtime;
}

async function readWorkspaceExecutionOutput(
	context: BaseContext,
	row: OsGadgetExecutionRow,
) {
	row = await readGadgetExecutionBody(row, env.R2_BUCKET);
	if (!row.workspaceOutputSha256) return row;
	const output = await executionWorkspaceRuntime(
		context,
	).readGadgetExecutionOutput(
		{
			organizationId: row.organizationId,
			workspaceId: row.workspaceId,
		},
		row.id,
		row.workspaceOutputSha256,
	);
	return { ...row, output };
}

const executionsList = readOs.executions.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		await requireWorkspace(context, input.workspaceId);
		const rows = await listOsGadgetExecutions(
			queryDb(context),
			{ organizationId, gadgetId: input.gadgetId },
			{
				status: input.status,
				callId: input.callId,
				includeTraces: input.includeTraces,
				limit: input.limit + 1,
			},
		);
		// A gadget's receipts all pin the same workspace; a mismatched path
		// yields an empty page rather than leaking another workspace's rows.
		const scoped = rows.filter((row) => row.workspaceId === input.workspaceId);
		const settledPage = await Promise.all(
			scoped
				.slice(0, input.limit)
				.map(async (row) =>
					readWorkspaceExecutionOutput(
						context,
						await settleExecutionFromRunEvidence(context, row),
					),
				),
		);
		return {
			items: settledPage.map(mapGadgetExecution),
			truncated: rows.length > input.limit,
		};
	},
);

const executionsCopyOutput = authorOs.executions.copyOutput.handler(
	async ({ input, context }) => {
		const execution = await readGadgetExecutionBody(
			await requireExecution(context, input),
			env.R2_BUCKET,
		);
		const agent = await verifiedExternalAgent(
			context,
			execution.organizationId,
		);
		if (!agent || agent.ownerBound) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A machine agent session is required",
			);
		}
		if (
			execution.status !== "completed" ||
			execution.runId !== null ||
			execution.workflowInstanceId !== null ||
			execution.runtimeEnvironment !== context.env.ENVIRONMENT ||
			execution.createdById === "workspace-app-host" ||
			!execution.completedAt ||
			(!execution.output && !execution.workspaceOutputSha256) ||
			!JSON.parse(execution.grantedCapabilities).includes("app.call")
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only settled direct app call outputs are eligible",
			);
		}

		const scope = {
			organizationId: execution.organizationId,
			workspaceId: execution.workspaceId,
		};
		const runtime = executionWorkspaceRuntime(context);
		if (
			input.cutover?.phase === "clear" &&
			!execution.bodyR2Key &&
			execution.workspaceOutputSha256 !== input.cutover.sha256
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Publish the verified workspace copy before clearing the shared output",
			);
		}
		if (
			execution.workspaceOutputSha256 &&
			(input.cutover === undefined ||
				execution.workspaceOutputSha256 === input.cutover.sha256)
		) {
			if (execution.output === null || input.cutover?.phase !== "clear") {
				const output = await runtime.readGadgetExecutionOutput(
					scope,
					execution.id,
					execution.workspaceOutputSha256,
				);
				return {
					executionId: execution.id,
					sha256: execution.workspaceOutputSha256,
					bytes: new TextEncoder().encode(output).byteLength,
				};
			}
		}
		if (execution.output === null)
			throw createError(ErrorCodes.CONFLICT, "Workspace output digest changed");
		const sha256 = await sha256Hex(execution.output);
		if (input.cutover && input.cutover.sha256 !== sha256) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Source output digest no longer matches",
			);
		}
		const readExistingCopy = async () => {
			const archived = await runtime.readGadgetExecutionOutput(
				scope,
				execution.id,
				sha256,
			);
			if (archived !== execution.output) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Workspace copy differs from the shared output",
				);
			}
			return {
				executionId: execution.id,
				sha256,
				bytes: new TextEncoder().encode(archived).byteLength,
			};
		};
		const copy = input.cutover
			? await readExistingCopy()
			: await runtime.copyGadgetExecutionOutput(
					scope,
					execution.id,
					execution.output,
				);
		if (
			copy.executionId !== execution.id ||
			copy.bytes !== new TextEncoder().encode(execution.output).byteLength ||
			copy.sha256 !== sha256
		) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Workspace output copy did not match the execution",
			);
		}
		// R2 already owns this immutable body; there is no inline output to clear.
		if (execution.bodyR2Key) return copy;
		if (input.cutover) {
			const updated = await cutOverOsGadgetExecutionOutput(
				queryDb(context),
				{
					...execution,
					output: execution.output,
					completedAt: execution.completedAt,
				},
				sha256,
				input.cutover.phase,
			);
			if (!updated)
				throw createError(
					ErrorCodes.CONFLICT,
					"Source changed while its workspace copy was verified",
				);
			return copy;
		}

		const current = await getOsGadgetExecution(queryDb(context), {
			organizationId: execution.organizationId,
			executionId: execution.id,
		});
		if (
			current?.status !== "completed" ||
			current.completedAt !== execution.completedAt ||
			current.output !== execution.output
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Source changed while its workspace copy was verified",
			);
		}
		return copy;
	},
);

const archiveDetachedOutputs = authed.executions.archiveDetachedOutputs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Storage maintenance requires a verified machine agent",
			},
			"mcp:apps.admin",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const agent = await verifiedExternalAgent(context, organizationId);
		// The unified MCP surface prefixes the registered tool with its app namespace.
		if (
			!agent ||
			agent.ownerBound ||
			context.serviceBindingAuthorization?.toolId.split("__").at(-1) !==
				"archive_detached_os_gadget_execution_outputs"
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Detached output archiving requires a machine app-admin tool call",
			);
		}
		const db = queryDb(context);
		try {
			await getAuthoritativeWorkItemAttempt(db, {
				orgId: organizationId,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
				executor: agent.executor,
				sessionId: agent.executor.sessionId,
				externalSessionKey: agent.externalSessionKey,
			});
		} catch (error) {
			if (
				!(error instanceof WorkFactoryError) ||
				error.code !== "STALE_ATTEMPT"
			)
				throw error;
			throw createError(
				ErrorCodes.CONFLICT,
				"Detached output archiving requires a current Work attempt",
			);
		}
		const runtime = executionWorkspaceRuntime(context);
		const verifiedExecutionIds: string[] = [];
		for (const executionId of new Set(input.executionIds)) {
			let row = await getOsGadgetExecution(db, {
				organizationId,
				executionId,
			});
			if (!row)
				throw createError(ErrorCodes.NOT_FOUND, "OS app execution not found");
			if (
				!row.completedAt ||
				row.status !== "completed" ||
				row.runId !== null ||
				row.workflowInstanceId !== null ||
				row.createdById === "workspace-app-host" ||
				row.runtimeEnvironment !== context.env.ENVIRONMENT ||
				!JSON.parse(row.grantedCapabilities).includes("app.call")
			) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Only settled direct app calls in this environment are eligible",
				);
			}
			const scope = { organizationId, workspaceId: row.workspaceId };
			const workspace = await getOsWorkspace(db, scope);
			if (
				workspace &&
				(workspace.status !== "archived" || workspace.visibility !== "private")
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Execution still has an ordinary workspace destination",
				);
			}
			const completedAt = row.completedAt;
			row = await readGadgetExecutionBody(row, env.R2_BUCKET);
			const digest =
				row.output === null
					? row.workspaceOutputSha256
					: await sha256Hex(row.output);
			if (
				!digest ||
				row.output === "" ||
				(row.workspaceOutputSha256 && row.workspaceOutputSha256 !== digest)
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Execution has no verifiable output version",
				);
			}
			if (
				(await runtime.archiveDetachedGadgetExecutionOutput(
					scope,
					executionId,
					row.output,
					digest,
				)) !== digest
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Archive did not verify the execution output version",
				);
			}
			if (
				row.output !== null &&
				!row.bodyR2Key &&
				!(await cutOverOsGadgetExecutionOutput(
					db,
					{ ...row, output: row.output, completedAt },
					digest,
					"archiveDetached",
				))
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The execution or its workspace changed during archiving",
				);
			}
			verifiedExecutionIds.push(executionId);
		}
		return { verifiedExecutionIds };
	});

const executionsGet = readOs.executions.get.handler(
	async ({ input, context }) => ({
		execution: mapGadgetExecution(
			await readWorkspaceExecutionOutput(
				context,
				await settleExecutionFromRunEvidence(
					context,
					await requireExecution(context, input),
				),
			),
		),
	}),
);

const MAX_GADGET_EXPORT_ARTIFACT_BYTES = 35 * 1024 * 1024;
const MAX_GADGET_EXPORT_DECODED_BYTES = 25 * 1024 * 1024;

function gadgetExportFileName(
	gadgetName: string,
	executionId: string,
	extension: string,
): string {
	const stem = gadgetName
		.normalize("NFKD")
		.replace(/[^A-Za-z0-9._ -]+/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[ ._-]+|[ ._-]+$/g, "")
		.slice(0, 100);
	return `${stem || "gadget-export"}-${executionId.slice(0, 8)}.${extension}`;
}

/**
 * Mint one explicit download capability from an immutable execution receipt.
 *
 * The URL is intentionally unavailable for source-derived runs: the artifact
 * origin is bearer-only and cannot repeat the viewer-time provider checks in a
 * resource access envelope. An empty, valid envelope is therefore a hard gate,
 * not a caller-supplied "safe" flag in the Gadget manifest.
 */
const executionsExport = readOs.executions.export.handler(
	async ({ input, context }) => {
		const row = await settleExecutionFromRunEvidence(
			context,
			await requireExecution(context, input),
		);
		if (row.status !== "completed" || !row.runId || !row.revisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a completed, run-backed app execution can be exported",
			);
		}

		let envelopeValue: unknown = null;
		try {
			envelopeValue = row.resourceAccessEnvelope
				? JSON.parse(row.resourceAccessEnvelope)
				: null;
		} catch {
			// Malformed historical provenance is unverifiable and fails closed below.
		}
		const envelope = OsDerivedAccessEnvelopeSchema.safeParse(envelopeValue);
		if (!envelope.success) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The execution has no valid resource access envelope, so export is unavailable",
			);
		}
		if (envelope.data.sources.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Source-derived app bytes cannot be downgraded to a bearer download URL",
			);
		}

		const revision = await getOsGadgetRevision(queryDb(context), {
			organizationId: row.organizationId,
			revisionId: row.revisionId,
		});
		if (!revision || revision.gadgetId !== row.gadgetId) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The app revision pinned by this execution is unavailable",
			);
		}
		const manifest = OsGadgetManifestSchema.parse(
			JSON.parse(revision.manifest),
		);
		const descriptor = manifest.exports?.find(
			(candidate) => candidate.id === input.exportId,
		);
		if (!descriptor) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This execution revision did not declare the requested export",
			);
		}

		const artifact = await getRunArtifact(
			context.db,
			{ organizationId: row.organizationId },
			row.runId,
			descriptor.artifactPath,
		);
		if (!artifact || artifact.outcome !== "success") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The declared export artifact is not available from this run",
			);
		}
		if (artifact.sizeBytes > MAX_GADGET_EXPORT_ARTIFACT_BYTES) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The declared export artifact exceeds the supported download size",
			);
		}
		let content = artifact.contentInline;
		if (content === null && artifact.contentR2Key) {
			const stored = await context.env.SKILL_ARTIFACTS?.get(
				artifact.contentR2Key,
			);
			content = stored ? await stored.text() : null;
		}
		const media = content ? extractMediaBytes(content) : null;
		if (
			!media ||
			media.mimeType.toLowerCase() !== descriptor.mimeType.toLowerCase()
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The declared export artifact does not contain bytes with the manifest media type",
			);
		}
		if (media.bytes.byteLength > MAX_GADGET_EXPORT_DECODED_BYTES) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The decoded export exceeds the supported download size",
			);
		}

		const gadget = await getOsGadget(queryDb(context), {
			organizationId: row.organizationId,
			gadgetId: row.gadgetId,
		});
		const fileName = gadgetExportFileName(
			gadget?.name ?? "gadget-export",
			row.id,
			descriptor.extension,
		);
		const signed = await signMediaUrl({
			baseUrl: untrustedContentBaseUrl(context.env, context.env.API_URL),
			secret: context.env.SECRETS_MASTER_KEY,
			runId: row.runId,
			path: descriptor.artifactPath,
			downloadName: fileName,
			nowMs: Date.now(),
			ttlSeconds: 300,
		});
		return {
			descriptor,
			fileName,
			sizeBytes: media.bytes.byteLength,
			url: signed.url,
			urlExpiresAt: signed.expiresAt,
		};
	},
);

const blueprintsList = readOs.blueprints.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const rows = await listOsBlueprints(queryDb(context), organizationId, {
			status: input.status,
			limit: input.limit + 1,
		});
		return {
			items: rows.slice(0, input.limit).map(mapBlueprint),
			truncated: rows.length > input.limit,
		};
	},
);

const blueprintsCreate = authorOs.blueprints.create.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsBlueprint(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId,
				name: input.name,
				description: input.description ?? null,
				status: "draft",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { blueprint: mapBlueprint(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"A blueprint with this name already exists in the organization",
			);
		}
	},
);

const blueprintsGet = readOs.blueprints.get.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const currentRevision = blueprint.currentRevisionId
			? await getOsBlueprintRevision(queryDb(context), {
					organizationId: blueprint.organizationId,
					revisionId: blueprint.currentRevisionId,
				})
			: undefined;
		return {
			blueprint: mapBlueprint(blueprint),
			currentRevision: currentRevision
				? mapBlueprintRevision(currentRevision)
				: null,
		};
	},
);

const blueprintsRevisions = readOs.blueprints.revisions.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const rows = await listOsBlueprintRevisions(queryDb(context), {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			currentRevisionId: blueprint.currentRevisionId ?? null,
			revisions: rows.map((row) => {
				const { definition: _definition, ...summary } =
					mapBlueprintRevision(row);
				return summary;
			}),
		};
	},
);

const blueprintsRevise = authorOs.blueprints.revise.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const result = await createOsBlueprintRevision(db, {
			id: crypto.randomUUID(),
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			definition: JSON.stringify(input.definition),
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
		});
		if (!result.ok) {
			if (result.reason === "blueprint_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
			}
			const [latest] = await listOsBlueprintRevisions(
				db,
				{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Blueprint",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		const advanced = await getOsBlueprint(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			blueprint: mapBlueprint(advanced ?? blueprint),
			revision: mapBlueprintRevision(result.revision),
		};
	},
);

const blueprintsPublish = publishOs.blueprints.publish.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (!blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to publish; record one with blueprints.revise first",
			);
		}
		const db = queryDb(context);
		const result = await publishOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			revisionId: blueprint.currentRevisionId,
		});
		if (!result.ok) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Blueprint revision changed concurrently; re-read and publish again",
			);
		}
		const revision = await getOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Published revision was not observable after the publish batch",
			);
		}
		return {
			blueprint: mapBlueprint(result.blueprint),
			revision: mapBlueprintRevision(revision),
		};
	},
);

/**
 * Resolve the pinned dependency declaration of one blueprint revision against
 * the CALLER's organization. Every instantiation path goes through this, so a
 * gallery import is resolved in the importing tenant — never the publisher's.
 */
async function verifiedBlueprintResourceBindings(
	context: BaseContext,
	definition: OsBlueprintDefinition,
	bindings: OsBlueprintResourceBinding[],
) {
	return Promise.all(
		bindings.map(async (binding) => {
			const verified =
				await workspaceResources.verifyWorkspaceResourceSelection(
					context,
					binding.selection,
				);
			const requirement = definition.requirements?.resources?.find(
				(requirement) => requirement.slot === binding.slot,
			);
			const provenScopes = verified.requiredScopes;
			// Preflight's existing literal requirement check receives only provider-proven implications.
			const implied =
				requirement &&
				personalResourceScopesCover(provenScopes, requirement.scopes)
					? requirement.scopes
					: [];
			return {
				...binding,
				selection: {
					...binding.selection,
					requiredScopes: [...new Set([...provenScopes, ...implied])],
				},
			};
		}),
	);
}

async function resolveBlueprintPreflight(
	context: BaseContext,
	organizationId: string,
	blueprintId: string,
	revisionRow: OsBlueprintRevisionRow,
	definition: OsBlueprintDefinition,
	tediId: string | undefined,
	stewardTediId: string | undefined,
	resourceBindings: OsBlueprintResourceBinding[],
): Promise<OsBlueprintPreflight> {
	return resolveOsBlueprintPreflight({
		db: context.db,
		env: context.env,
		organizationId,
		blueprintId,
		revisionId: revisionRow.id,
		revision: revisionRow.revision,
		definition,
		tediId: tediId ?? null,
		stewardTediId: stewardTediId ?? null,
		ownerUserId:
			context.authType === "user" ? (context.user?.sub ?? null) : null,
		resourceBindings: await verifiedBlueprintResourceBindings(
			context,
			definition,
			resourceBindings,
		),
	});
}

/** Refuse instantiation when a definitional pin did not resolve; nothing has been written yet. */
function requireInstantiablePreflight(preflight: OsBlueprintPreflight): void {
	if (preflight.instantiateAllowed) return;
	const reasons = [
		...preflight.blockingReasons,
		...preflight.configurationReasons,
	];
	throw baseErrorConstructors.UNPROCESSABLE_CONTENT({
		message: `Blueprint dependencies did not resolve in this organization: ${reasons.join("; ")}`,
		data: { preflight },
	});
}

/**
 * Materialize a blueprint revision's definition as a new workspace with every
 * declared gadget at revision 1, plus — for a gallery import — the blueprint
 * copy itself, all in one D1 batch.
 *
 * `blueprint` and `revisionRow` describe the row set the workspace is pinned
 * to; for a gallery import they are the not-yet-written copy, and
 * `blueprintCopy` carries the insert rows so the copy cannot survive a failed
 * workspace insert. Nothing here reads or writes a credential: the declared
 * manifests and runtime source files are copied, and the requirement declaration is
 * `.strict()`, so no token can be represented in one.
 */
async function materializeBlueprintWorkspace(
	context: BaseContext,
	blueprint: OsBlueprintRow,
	revisionRow: OsBlueprintRevisionRow,
	definition: OsBlueprintDefinition,
	preflight: OsBlueprintPreflight,
	resourceBindings: OsBlueprintResourceBinding[],
	workspaceName: string,
	description: string | null,
	stewardTediId: string | undefined,
	blueprintCopy?: {
		blueprint: OsBlueprintRow;
		revision: OsBlueprintRevisionRow;
	},
) {
	if (definition.provisioning)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This blueprint declares project/Work provisioning; import it into your organization, then use blueprints.previewApply and blueprints.apply with an instance key and parameters",
		);
	const declaredNames = new Set<string>();
	for (const declared of definition.gadgets) {
		if (declaredNames.has(declared.name)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Blueprint revision declares the app name twice: ${declared.name}`,
			);
		}
		declaredNames.add(declared.name);
	}
	// Preflight passed, so a chosen steward may steward the instance, a
	// missing one has a template, and every missing skill asset is free to
	// record. Reused on retry; never in the D1 batch.
	const installed = await installBlueprintPortableAssets(
		context,
		blueprint.organizationId,
		definition,
		{ stewardTediId },
	);
	const creator = resolveCreator(context);
	const now = new Date().toISOString();
	const workspaceId = crypto.randomUUID();
	const accountability = {
		organizationId: blueprint.organizationId,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: now,
	};
	const gadgetRows = [];
	const revisionRows = [];
	const codeRows = [];
	const resourceRows = await Promise.all(
		resourceBindings.map(async (binding) => {
			const verified =
				await workspaceResources.verifyWorkspaceResourceSelection(
					context,
					binding.selection,
				);
			return {
				...accountability,
				id: crypto.randomUUID(),
				workspaceId,
				slot: binding.slot,
				providerId: binding.selection.providerId,
				connectionScope: binding.selection.connectionScope,
				...verified,
				requiredScopes: JSON.stringify(verified.requiredScopes),
				resourceType: binding.selection.resourceType,
				providerResourceId: binding.selection.providerResourceId,
				name: binding.selection.name,
				metadata: JSON.stringify(binding.selection.metadata),
				status: "active" as const,
				updatedAt: now,
				removedAt: null,
			};
		}),
	);
	for (const declared of definition.gadgets) {
		const gadgetId = crypto.randomUUID();
		const gadgetRevisionId = crypto.randomUUID();
		if (isAppRuntimeManifest(declared.manifest)) {
			if (!declared.files)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Runtime app ${declared.name} has no source files`,
				);
			codeRows.push({
				...accountability,
				revisionId: gadgetRevisionId,
				gadgetId,
				files: JSON.stringify(declared.files),
				codeLength: appRuntimeCodeLength(declared.files),
			});
		}
		gadgetRows.push({
			...accountability,
			id: gadgetId,
			workspaceId,
			name: declared.name,
			description: null,
			status: "active" as const,
			currentRevisionId: gadgetRevisionId,
			sourceBlueprintRevisionId: revisionRow.id,
			updatedAt: now,
		});
		revisionRows.push({
			...accountability,
			id: gadgetRevisionId,
			gadgetId,
			revision: 1,
			manifest: JSON.stringify(declared.manifest),
			sourceArtifactRef: null,
		});
	}
	const outputRows = await buildBlueprintOutputRows(
		definition,
		{
			...accountability,
			id: workspaceId,
			name: workspaceName,
			updatedAt: now,
		},
		gadgetRows,
	);
	const result = await instantiateOsBlueprint(queryDb(context), {
		blueprintCopy,
		workspace: {
			...accountability,
			id: workspaceId,
			name: workspaceName,
			description,
			status: "active",
			sourceBlueprintId: blueprint.id,
			sourceBlueprintRevisionId: revisionRow.id,
			sourceBlueprintRevisionNumber: revisionRow.revision,
			instantiationPreflight: JSON.stringify(preflight),
			updatedAt: now,
		},
		...outputRows,
		resources: [...resourceRows, ...outputRows.resources],
		code: codeRows,
		gadgets: gadgetRows,
		revisions: revisionRows,
	});
	await linkBlueprintPortableAssets(context, {
		organizationId: blueprint.organizationId,
		workspaceId: result.workspace.id,
		definition,
		installed,
	});
	const revisionsByGadget = new Map(
		result.revisions.map((row) => [row.gadgetId, row]),
	);
	return {
		workspace: mapWorkspace(result.workspace),
		blueprint: mapBlueprint(result.blueprintCopy?.blueprint ?? blueprint),
		revision: mapBlueprintRevision(
			result.blueprintCopy?.revision ?? revisionRow,
		),
		preflight,
		installed,
		resources: result.resources.map(workspaceResources.mapWorkspaceResource),
		gadgets: result.gadgets.map((gadgetRow) => {
			const gadgetRevision = revisionsByGadget.get(gadgetRow.id);
			if (!gadgetRevision) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Instantiated app was returned without its revision",
				);
			}
			return {
				gadget: mapGadget(gadgetRow),
				revision: mapGadgetRevision(gadgetRevision),
			};
		}),
	};
}

const blueprintsPreflight = readOs.blueprints.preflight.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (!blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to preflight; record one with blueprints.revise first",
			);
		}
		const revisionRow = await getOsBlueprintRevision(queryDb(context), {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revisionRow) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Current blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(revisionRow.definition);
		return {
			preflight: await resolveBlueprintPreflight(
				context,
				blueprint.organizationId,
				blueprint.id,
				revisionRow,
				definition,
				input.tediId,
				input.stewardTediId,
				input.resourceBindings,
			),
		};
	},
);

const blueprintsInstantiate = publishOs.blueprints.instantiate.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published" || !blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a published blueprint can be instantiated; publish it first",
			);
		}
		const revisionRow = await getOsBlueprintRevision(queryDb(context), {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revisionRow) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Published blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(revisionRow.definition);

		const preflight = await resolveBlueprintPreflight(
			context,
			blueprint.organizationId,
			blueprint.id,
			revisionRow,
			definition,
			input.tediId,
			input.stewardTediId,
			input.resourceBindings,
		);
		requireInstantiablePreflight(preflight);
		try {
			return await materializeBlueprintWorkspace(
				context,
				blueprint,
				revisionRow,
				definition,
				preflight,
				input.resourceBindings,
				input.workspaceName,
				input.description ?? null,
				input.stewardTediId,
			);
		} catch (error) {
			rethrowNameConflict(
				error,
				"A workspace with this name already exists in the organization",
			);
		}
	},
);

const blueprintsSetVisibility = publishOs.blueprints.setVisibility.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a published blueprint can change catalog visibility; publish it first",
			);
		}
		const row = await setOsBlueprintVisibility(
			queryDb(context),
			{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
			input.visibility,
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return { blueprint: mapBlueprint(row) };
	},
);

const blueprintsGallery = readOs.blueprints.gallery.handler(
	async ({ input, context }) => {
		// Deliberately org-agnostic (still two-plane authenticated): the query
		// itself fences the listing to catalog-visible published blueprints, and
		// only the gallery-item fields leave this handler.
		const listings = await listCatalogOsBlueprints(queryDb(context), {
			limit: input.limit,
		});
		return {
			items: listings.map((listing) => ({
				id: listing.blueprint.id,
				name: listing.blueprint.name,
				description: listing.blueprint.description,
				gadgetCount: listing.gadgetCount,
				previewApps: listing.previewAppNames.map((name) => ({ name })),
				organizationName: listing.organizationName,
				publishedAt: listing.publishedAt,
				featured: listing.blueprint.featuredAt !== null,
			})),
		};
	},
);

const blueprintsGalleryPage = readOs.blueprints.galleryPage.handler(
	async ({ input, context }) => {
		// Cross-organization by design, like the gallery list: the catalog
		// predicate inside the read is the boundary, and the page is an allowlist.
		const blueprint = await readGalleryBlueprintPage(
			queryDb(context),
			input.blueprintId,
		);
		if (!blueprint) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return { blueprint };
	},
);

const blueprintsGalleryStarter = readOs.blueprints.galleryStarter.handler(
	async ({ input, context }) => {
		// Cross-organization like the gallery page: the catalog predicate in
		// getCatalogOsBlueprint is the boundary. Only the app and its
		// resource slots leave, parsed so no unvalidated key crosses.
		const db = queryDb(context);
		const source = await getCatalogOsBlueprint(db, input.blueprintId);
		if (!source || !source.blueprint.currentRevisionId) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		const sourceRevision = await getOsBlueprintRevision(db, {
			organizationId: source.blueprint.organizationId,
			revisionId: source.blueprint.currentRevisionId,
		});
		if (!sourceRevision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Gallery blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(
			sourceRevision.definition,
		);
		const starter = singleAppStarter(definition);
		if (!starter) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"This template sets up a whole workspace; install it from Templates",
			);
		}
		return {
			starter: {
				id: source.blueprint.id,
				name: source.blueprint.name,
				description: source.blueprint.description,
				organizationName: source.organizationName,
				featured: source.blueprint.featuredAt !== null,
				publishedAt: sourceRevision.publishedAt,
				...starter,
			},
		};
	},
);

// Featured is platform curation across every organization's catalog
// blueprints, so it takes the platform-admin guard rather than an os:* verb.
const blueprintsSetFeatured = authed
	.use(AUTHZ.platformAdmin)
	.blueprints.setFeatured.handler(async ({ input, context }) => {
		const db = queryDb(context);
		const row = await setCatalogOsBlueprintFeatured(
			db,
			input.blueprintId,
			input.featured,
		);
		const page = row
			? await readGalleryBlueprintPage(db, input.blueprintId)
			: undefined;
		if (!page) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return {
			item: {
				id: page.id,
				name: page.name,
				description: page.description,
				gadgetCount: page.apps.length,
				previewApps: page.apps.slice(0, CATALOG_PREVIEW_APP_LIMIT),
				organizationName: page.organizationName,
				publishedAt: page.publishedAt,
				featured: page.featured,
			},
		};
	});

/** Name attempts for the copied blueprint when the source name is taken in the caller's organization. */
const GALLERY_COPY_NAME_ATTEMPTS = 3;

const blueprintsInstantiateFromGallery =
	publishOs.blueprints.instantiateFromGallery.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const db = queryDb(context);
			// Cross-organization resolution is fenced inside the query to
			// catalog-visible + published sources; anything else resolves exactly
			// like a missing id.
			const source = await getCatalogOsBlueprint(db, input.blueprintId);
			if (!source || !source.blueprint.currentRevisionId) {
				throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
			}
			const sourceRevision = await getOsBlueprintRevision(db, {
				organizationId: source.blueprint.organizationId,
				revisionId: source.blueprint.currentRevisionId,
			});
			if (!sourceRevision) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Gallery blueprint revision was not readable",
				);
			}
			const definition = parseStoredOsBlueprintDefinition(
				sourceRevision.definition,
			);
			const creator = resolveCreator(context);
			const now = new Date().toISOString();
			const provenance = `Imported from the blueprint gallery: "${source.blueprint.name}" by ${source.organizationName} (blueprint ${source.blueprint.id}, revision ${sourceRevision.revision}).`;
			const description = source.blueprint.description
				? `${source.blueprint.description}\n\n${provenance}`
				: provenance;
			// Structured lineage beside the prose: the description is free text a
			// later edit rewrites and no reader can parse, and it cannot express a
			// fork of a fork. This chain names the origin — organization, blueprint,
			// revision, and a digest of the exact definition forked — without ever
			// needing to read the source organization again.
			const lineage = JSON.stringify(
				buildForkLineage(
					{
						organizationId: source.blueprint.organizationId,
						organizationName: source.organizationName,
						blueprintId: source.blueprint.id,
						blueprintName: source.blueprint.name,
						revisionId: sourceRevision.id,
						revision: sourceRevision.revision,
						definitionSha256: await canonicalDigest(definition),
						forkedAt: now,
						via: "gallery",
						// The platform read the source blueprint and revision rows to
						// build this entry, so it is verified.
						attested: true,
					},
					parseBlueprintLineage(source.blueprint.lineage),
				),
			);
			for (
				let attempt = 0;
				attempt < GALLERY_COPY_NAME_ATTEMPTS;
				attempt += 1
			) {
				const blueprintId = crypto.randomUUID();
				const revisionId = crypto.randomUUID();
				const name =
					attempt === 0
						? source.blueprint.name
						: `${source.blueprint.name} (${attempt + 1})`;
				const copyBlueprint: OsBlueprintRow = {
					archivedFrom: null,
					id: blueprintId,
					organizationId,
					name,
					description,
					status: "published",
					visibility: "org",
					currentRevisionId: revisionId,
					lineage,
					featuredAt: null,
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					updatedAt: now,
				};
				const copyRevision: OsBlueprintRevisionRow = {
					id: revisionId,
					organizationId,
					blueprintId,
					revision: 1,
					// The PARSED definition, re-serialized — never the source bytes.
					// `.strict()` on the requirement schemas is not the guarantee it
					// looks like: it governs `requirements` only, and copying the raw
					// string let unvalidated keys planted by the SOURCE org cross the
					// tenant boundary and land persisted in the IMPORTING org's D1.
					// They were invisible in the response (zod strips them on the way
					// out), so a wire-level assertion could never see them — only the
					// row could. Serializing the parsed object is what actually makes
					// the copied bytes match the declared schema.
					definition: JSON.stringify(definition),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					publishedAt: now,
				};
				// Resolved in the IMPORTING organization against the copy's own
				// identity, before a single row is written. A skill id or org-scoped
				// policy pack pinned by the publisher is not reachable here, so this
				// reports missing/denied rather than binding to a same-slug local row.
				const preflight = await resolveOsBlueprintPreflight({
					db: context.db,
					env: context.env,
					organizationId,
					blueprintId,
					revisionId,
					revision: 1,
					definition,
					tediId: input.tediId ?? null,
					stewardTediId: input.stewardTediId ?? null,
					ownerUserId:
						context.authType === "user" ? (context.user?.sub ?? null) : null,
					resourceBindings: await verifiedBlueprintResourceBindings(
						context,
						definition,
						input.resourceBindings,
					),
				});
				requireInstantiablePreflight(preflight);
				try {
					return await materializeBlueprintWorkspace(
						context,
						copyBlueprint,
						copyRevision,
						definition,
						preflight,
						input.resourceBindings,
						input.workspaceName,
						null,
						input.stewardTediId,
						{ blueprint: copyBlueprint, revision: copyRevision },
					);
				} catch (error) {
					if (!isUniqueConstraintError(error)) throw error;
					// One batch writes both rows, so either name can lose the race.
					// Only a blueprint-name collision is renumberable; a taken
					// workspace name is the caller's to resolve, and the batch rolled
					// the copy back with it.
					if (uniqueConstraintTable(error) === "os_workspaces") {
						throw createError(
							ErrorCodes.CONFLICT,
							"A workspace with this name already exists in the organization",
							error,
						);
					}
				}
			}
			throw createError(
				ErrorCodes.CONFLICT,
				`Blueprint name "${source.blueprint.name}" and its numbered variants already exist in this organization`,
			);
		},
	);

/** Read one revision of a blueprint the caller's organization owns, bound to that blueprint. */
async function requireBlueprintRevision(
	context: BaseContext,
	blueprint: OsBlueprintRow,
	revisionId: string,
): Promise<OsBlueprintRevisionRow> {
	const revisionRow = await getOsBlueprintRevision(queryDb(context), {
		organizationId: blueprint.organizationId,
		revisionId,
	});
	// Org-scoped by the query AND pinned to this blueprint: a revision id that
	// belongs to a different blueprint of the same tenant is not this
	// blueprint's revision, and must not resolve here.
	if (!revisionRow || revisionRow.blueprintId !== blueprint.id) {
		throw createError(ErrorCodes.NOT_FOUND, "OS blueprint revision not found");
	}
	return revisionRow;
}

const blueprintsExport = readOs.blueprints.export.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const revisionId = input.revisionId ?? blueprint.currentRevisionId;
		if (!revisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to export; record one with blueprints.revise first",
			);
		}
		const revisionRow = await requireBlueprintRevision(
			context,
			blueprint,
			revisionId,
		);
		return {
			export: await buildOsBlueprintExport({
				blueprint,
				revision: revisionRow,
				// The PARSED definition: the envelope carries the declared schema, not
				// whatever bytes the column happens to hold.
				definition: parseStoredOsBlueprintDefinition(revisionRow.definition),
				organizationName:
					(await getOrganizationDisplayName(
						context.db,
						blueprint.organizationId,
					)) ?? null,
				exportedByKind: resolveCreator(context).kind,
				exportedAt: new Date().toISOString(),
			}),
		};
	},
);

const blueprintsImport = authorOs.blueprints.import.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const envelope = input.export;
		// Validate BEFORE persisting: the contract already rejected an envelope
		// with unknown keys, and this proves the recorded digest actually
		// describes the definition the envelope carries — without it the lineage
		// digest would name an ancestor whose content is not present.
		const verified = await verifyOsBlueprintExport(envelope);
		if (!verified.ok) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Export envelope digest does not match its definition (declared ${verified.expected}, computed ${verified.actual})`,
			);
		}
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const blueprintId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		try {
			const result = await importOsBlueprint(queryDb(context), {
				blueprint: {
					id: blueprintId,
					organizationId,
					name: input.name ?? envelope.blueprint.name,
					description: envelope.blueprint.description,
					// An import never inherits the source's lifecycle or catalog
					// decision: it lands as a private draft the importer reviews and
					// publishes, so it can never republish another org's blueprint.
					status: "draft",
					visibility: "org",
					currentRevisionId: revisionId,
					// The envelope's `source` is CALLER-SUPPLIED. Its digest proves the
					// envelope is self-consistent, not that the named organization ever
					// published that revision — an importer can name any org and any
					// real ids. Recorded as an assertion, never as proof.
					lineage: JSON.stringify(
						buildForkLineage(
							{ ...envelope.source, attested: false },
							envelope.lineage,
						),
					),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					updatedAt: now,
				},
				revision: {
					id: revisionId,
					organizationId,
					blueprintId,
					revision: 1,
					// The PARSED definition, re-serialized — never the submitted bytes.
					// Copying raw bytes is how unvalidated keys previously crossed a
					// tenant boundary and landed persisted while being invisible in the
					// response (zod strips them on the way out).
					definition: JSON.stringify(envelope.definition),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					publishedAt: null,
				},
			});
			return {
				blueprint: mapBlueprint(result.blueprint),
				revision: mapBlueprintRevision(result.revision),
			};
		} catch (error) {
			rethrowNameConflict(
				error,
				"A blueprint with this name already exists in the organization; import it under a different name",
			);
		}
	},
);

/**
 * Everything an upgrade preview or decision needs, resolved read-only: the
 * workspace, the blueprint it came from, the revision it is pinned to, the
 * candidate revision, and the compatibility report between them.
 *
 * Every read binds `organizationId` — the CALLER's, passed in explicitly rather
 * than read back off the workspace row, so the tenant fence never depends on a
 * column of the record being fenced. The revisions are additionally pinned to
 * the blueprint the workspace records, so a hand-created workspace, a deleted
 * blueprint, or a revision belonging to some other blueprint all fail here
 * rather than producing a comparison that was never made.
 */
async function resolveWorkspaceUpgrade(
	context: BaseContext,
	organizationId: string,
	input: {
		workspaceId: string;
		candidateRevisionId?: string;
		tediId?: string;
		stewardTediId?: string;
	},
): Promise<{
	workspace: OsWorkspaceRow;
	blueprint: OsBlueprintRow;
	pinnedRevision: OsBlueprintRevisionRow;
	pinnedDefinition: OsBlueprintDefinition;
	candidateRevision: OsBlueprintRevisionRow;
	candidateDefinition: OsBlueprintDefinition;
	report: OsBlueprintUpgradeReport;
	stewardTediId: string | null;
}> {
	const workspace = await requireWorkspace(context, input.workspaceId);
	if (
		!workspace.sourceBlueprintId ||
		!workspace.sourceBlueprintRevisionId ||
		workspace.sourceBlueprintRevisionNumber === null
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This workspace was not instantiated from a blueprint, so there is no pinned revision to upgrade from",
		);
	}
	const blueprint = await getOsBlueprint(queryDb(context), {
		organizationId,
		blueprintId: workspace.sourceBlueprintId,
	});
	if (!blueprint) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The blueprint this workspace was instantiated from no longer exists in this organization; there is nothing to compare against",
		);
	}
	const pinnedRevision = await requireBlueprintRevision(
		context,
		blueprint,
		workspace.sourceBlueprintRevisionId,
	);
	if (!blueprint.currentRevisionId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The source blueprint has no current revision to compare against",
		);
	}
	const candidateRevision = await requireBlueprintRevision(
		context,
		blueprint,
		input.candidateRevisionId ?? blueprint.currentRevisionId,
	);
	const pinnedDefinition = parseStoredOsBlueprintDefinition(
		pinnedRevision.definition,
	);
	const candidateDefinition = parseStoredOsBlueprintDefinition(
		candidateRevision.definition,
	);
	const preflightAtInstantiation = parseInstantiationPreflight(
		workspace.instantiationPreflight,
	);
	// A workspace keeps the steward it was bound to unless the caller names
	// another; a slug lookup could otherwise create or pick a different tedi.
	const stewardTediId =
		input.stewardTediId ?? chosenStewardTediId(preflightAtInstantiation);
	const report = await resolveOsBlueprintUpgradeReport({
		db: context.db,
		env: context.env,
		organizationId,
		workspaceId: workspace.id,
		blueprintId: blueprint.id,
		pinned: {
			id: pinnedRevision.id,
			revision: pinnedRevision.revision,
			definition: pinnedDefinition,
		},
		candidate: {
			id: candidateRevision.id,
			revision: candidateRevision.revision,
			definition: candidateDefinition,
		},
		preflightAtInstantiation,
		tediId: input.tediId ?? null,
		stewardTediId,
		ownerUserId:
			context.authType === "user" ? (context.user?.sub ?? null) : null,
	});
	return {
		workspace,
		blueprint,
		pinnedRevision,
		pinnedDefinition,
		candidateRevision,
		candidateDefinition,
		report,
		stewardTediId,
	};
}

const workspacesPreviewBlueprintUpgrade =
	readOs.workspaces.previewBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const { report } = await resolveWorkspaceUpgrade(
				context,
				requireOrgId(context),
				input,
			);
			return { report };
		},
	);

/**
 * D1 executes a batch as one transaction; an upgrade whose reconcile plan needs
 * more statements than this is not an upgrade, it is a re-instantiation. Two
 * statements per added gadget, up to two per synced gadget, one per archived
 * gadget, plus the workspace re-pin.
 */
const MAX_UPGRADE_STATEMENTS = 120;

/**
 * How many of a workspace's gadgets the reconcile reads. It matches the cap
 * `listOsGadgets` enforces, so a full page means the read was truncated — see
 * the refusal at the call site.
 */
const WORKSPACE_GADGET_READ_LIMIT = 500;

const workspacesDecideBlueprintUpgrade =
	publishOs.workspaces.decideBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const resolved = await resolveWorkspaceUpgrade(
				context,
				organizationId,
				input,
			);
			const { workspace, report, candidateRevision } = resolved;
			const creator = resolveCreator(context);
			const now = new Date().toISOString();
			const summary = summarizeOsBlueprintUpgradeReport(report);
			const pinnedRevisionId = workspace.sourceBlueprintRevisionId as string;
			const pinnedRevisionNumber =
				workspace.sourceBlueprintRevisionNumber as number;
			const db = queryDb(context);

			if (input.decision === "stay_pinned") {
				// A recorded review that moves nothing. This is the whole point of the
				// branch: "we looked at revision N and chose to stay" is a fact a
				// reader can find, which the absence of an upgrade can never state.
				const decision: OsWorkspaceBlueprintDecision = {
					version: 1,
					decision: "stay_pinned",
					decidedAt: now,
					decidedByKind: creator.kind,
					reviewedRevisionId: candidateRevision.id,
					reviewedRevision: candidateRevision.revision,
					pinnedRevisionId,
					pinnedRevision: pinnedRevisionNumber,
					reason: input.reason ?? null,
					summary,
				};
				const row = await recordOsWorkspaceBlueprintDecision(db, {
					organizationId,
					workspaceId: workspace.id,
					expectedRevisionId: pinnedRevisionId,
					blueprintDecision: JSON.stringify(decision),
					now,
				});
				if (!row) {
					throw createError(
						ErrorCodes.CONFLICT,
						"The workspace moved to a different blueprint revision while the decision was being recorded; re-read the preview and decide again",
					);
				}
				return {
					workspace: mapWorkspace(row),
					report,
					decision,
					installed: null,
				};
			}

			if (report.upToDate) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The workspace is already pinned to this revision; record a stay_pinned decision to note the review instead",
				);
			}
			// The same gate instantiation uses, against the candidate resolved in
			// THIS organization — an upgrade may not materialize a pin that does not
			// resolve here.
			requireInstantiablePreflight(report.candidatePreflightNow);
			if (!report.applyAllowed) {
				throw createError(
					ErrorCodes.UNPROCESSABLE_CONTENT,
					`This upgrade cannot be applied: ${report.blockingReasons.join("; ")}`,
				);
			}

			const existing = await listOsGadgets(db, organizationId, {
				workspaceId: workspace.id,
				limit: WORKSPACE_GADGET_READ_LIMIT,
			});
			if (existing.length >= WORKSPACE_GADGET_READ_LIMIT) {
				// The reconcile decides which gadgets are new and which the candidate
				// dropped by comparing the declaration against THIS list. A truncated
				// list would make it archive gadgets it simply did not read, so refuse
				// rather than act on a partial view.
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This workspace carries at least ${WORKSPACE_GADGET_READ_LIMIT} apps, more than an upgrade can reconcile in one pass; instantiate the revision as a new workspace instead`,
				);
			}
			const existingByName = new Map(existing.map((row) => [row.name, row]));
			const declaredNames = new Set<string>();
			const added: OsBlueprintUpgradeGadgetInsert[] = [];
			const synced: OsBlueprintUpgradeGadgetSync[] = [];
			for (const declared of resolved.candidateDefinition.gadgets) {
				if (declaredNames.has(declared.name)) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Blueprint revision declares the app name twice: ${declared.name}`,
					);
				}
				declaredNames.add(declared.name);
				const current = existingByName.get(declared.name);
				const accountability = {
					organizationId,
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
				};
				if (!current) {
					const gadgetId = crypto.randomUUID();
					const gadgetRevisionId = crypto.randomUUID();
					added.push({
						gadget: {
							...accountability,
							id: gadgetId,
							workspaceId: workspace.id,
							name: declared.name,
							description: null,
							status: "active",
							currentRevisionId: gadgetRevisionId,
							sourceBlueprintRevisionId: candidateRevision.id,
							updatedAt: now,
						},
						revision: {
							...accountability,
							id: gadgetRevisionId,
							gadgetId,
							revision: 1,
							manifest: JSON.stringify(declared.manifest),
							sourceArtifactRef: null,
						},
					});
					continue;
				}
				const currentRevision = current.currentRevisionId
					? await getOsGadgetRevision(db, {
							organizationId,
							revisionId: current.currentRevisionId,
						})
					: undefined;
				// A manifest counts as changed only when its canonical JSON differs
				// from what the gadget actually serves — never assumed from the
				// blueprint diff alone.
				const servedManifest = currentRevision
					? canonicalJson(
							OsGadgetManifestSchema.parse(
								JSON.parse(currentRevision.manifest),
							),
						)
					: null;
				const nextManifest = canonicalJson(declared.manifest);
				synced.push({
					gadgetId: current.id,
					append:
						servedManifest === nextManifest
							? null
							: {
									revisionId: crypto.randomUUID(),
									manifest: JSON.stringify(declared.manifest),
									createdByKind: creator.kind,
									createdById: creator.id,
								},
				});
			}
			const archivedGadgetIds = existing
				.filter(
					(row) => !declaredNames.has(row.name) && row.status === "active",
				)
				.map((row) => row.id);

			const statements =
				added.length * 2 +
				synced.reduce((total, sync) => total + (sync.append ? 2 : 1), 0) +
				archivedGadgetIds.length +
				1;
			if (statements > MAX_UPGRADE_STATEMENTS) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This upgrade would reconcile ${added.length + synced.length + archivedGadgetIds.length} apps in one transaction, beyond what a single D1 batch should carry; instantiate the revision as a new workspace instead`,
				);
			}

			// The candidate's preflight reported a missing carried skill or steward
			// as installable, so install them exactly as instantiation does: before
			// the batch, idempotent, reused when a retry follows a failed apply.
			const installed = await installBlueprintPortableAssets(
				context,
				organizationId,
				resolved.candidateDefinition,
				{ stewardTediId: resolved.stewardTediId },
			);
			const decision: OsWorkspaceBlueprintDecision = {
				version: 1,
				decision: "applied",
				decidedAt: now,
				decidedByKind: creator.kind,
				reviewedRevisionId: candidateRevision.id,
				reviewedRevision: candidateRevision.revision,
				pinnedRevisionId: candidateRevision.id,
				pinnedRevision: candidateRevision.revision,
				reason: input.reason ?? null,
				summary,
			};
			const result = await applyOsBlueprintUpgrade(db, {
				organizationId,
				workspaceId: workspace.id,
				expectedRevisionId: pinnedRevisionId,
				expectedRevisionNumber: pinnedRevisionNumber,
				// Retained, not overwritten: skills and policy packs version in place,
				// so the envelope recorded on the old pin cannot be reconstructed.
				expectedInstantiationPreflight: workspace.instantiationPreflight,
				nextRevisionId: candidateRevision.id,
				nextRevisionNumber: candidateRevision.revision,
				nextInstantiationPreflight: JSON.stringify(
					report.candidatePreflightNow,
				),
				blueprintDecision: JSON.stringify(decision),
				added,
				synced,
				archivedGadgetIds,
				now,
			});
			if (!result.ok) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The workspace moved to a different blueprint revision while the upgrade was being applied; nothing was written — re-read the preview and decide again",
				);
			}
			await linkBlueprintPortableAssets(context, {
				organizationId,
				workspaceId: workspace.id,
				definition: resolved.candidateDefinition,
				installed,
			});
			return {
				workspace: mapWorkspace(result.workspace),
				report,
				decision,
				installed,
			};
		},
	);

export const osWorkspacesContractRouter = osWorkspacesOs.router({
	workspaces: {
		...workspaceLibrary.osWorkspaceProcedures,
		...workspaceActivity.osWorkspaceActivityProcedures,
		changeRecords: workspacesChangeRecords,
		exportMemory: workspacesExportMemory,
		undoFileAction,
		conversationCharges: workspaceConversationCharges,
		previewBlueprintUpgrade: workspacesPreviewBlueprintUpgrade,
		decideBlueprintUpgrade: workspacesDecideBlueprintUpgrade,
	},
	conversations: {
		...osAgentBrowserChatProcedures,
		...osWorkspaceChatTurnProcedures,
		declineMove: conversationDeclineMove,
		move: conversationMove,
		moveTargets: conversationMoveTargets,
		redirect: conversationRedirect,
	},
	workspacePreferences: workspaceLibrary.osWorkspacePreferenceProcedures,
	resources: {
		...workspaceResources.osWorkspaceResourceProcedures,
		requestFileUpload: workspaceFiles.requestFileUpload,
		confirmFileUpload: workspaceFiles.confirmFileUpload,
		confirmChatFileUpload: workspaceFiles.confirmChatFileUpload,
		saveChatFile: workspaceFiles.saveChatFile,
		getFile: workspaceFiles.getFile,
	},
	schedules: workspaceSchedules.osWorkspaceScheduleProcedures,
	work: workspaceWork.osWorkspaceWorkProcedures,
	gadgets: {
		installDocument,
		installOutputEditor,
		installWorkDefaults,
		workApps,
		search: gadgetsSearch,
		list: gadgetsList,
		create: gadgetsCreate,
		get: gadgetsGet,
		revise: gadgetsRevise,
		getCode: gadgetsGetCode,
		archive: gadgetsArchive,
		restore: gadgetsRestore,
		rename: gadgetsRename,
		run: gadgetsRun,
		...resourceLifecycle.osGadgetLifecycleProcedures,
	},
	executions: {
		list: executionsList,
		get: executionsGet,
		copyOutput: executionsCopyOutput,
		archiveDetachedOutputs,
		export: executionsExport,
	},
	collaboration: collaborationProcedures.osCollaborationProcedures,
	outputs: {
		...outputProcedures.osOutputProcedures,
		...resourceLifecycle.osOutputLifecycleProcedures,
	},
	blueprints: {
		saveWorkspace: saveWorkspaceBlueprint,
		...osBlueprintApplyProcedures,
		list: blueprintsList,
		create: blueprintsCreate,
		get: blueprintsGet,
		revisions: blueprintsRevisions,
		revise: blueprintsRevise,
		publish: blueprintsPublish,
		...resourceLifecycle.osBlueprintLifecycleProcedures,
		preflight: blueprintsPreflight,
		instantiate: blueprintsInstantiate,
		export: blueprintsExport,
		import: blueprintsImport,
		setVisibility: blueprintsSetVisibility,
		gallery: blueprintsGallery,
		galleryPage: blueprintsGalleryPage,
		galleryStarter: blueprintsGalleryStarter,
		setFeatured: blueprintsSetFeatured,
		instantiateFromGallery: blueprintsInstantiateFromGallery,
	},
	inspections: workspaceInspections.osWorkspaceInspectionProcedures,
});
