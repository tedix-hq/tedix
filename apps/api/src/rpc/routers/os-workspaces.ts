import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { osAgentBrowserChatProcedures } from "./os-agent-browser-chat";
import { osWorkspaceChatTurnProcedures } from "./os-workspace-chat-turn";
import { osWorkspaceMemoryPolicyProcedures } from "./os-workspace-memory-policy";
import { readWorkApps } from "../../services/work-apps";
import { env } from "cloudflare:workers";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { getRequestOrganizationMembership } from "../org-membership";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import { installDocument, installOutputEditor } from "./os-editor-blueprints";
import { saveWorkspaceBlueprint } from "./os-blueprint-save";
import { osBlueprintApplyProcedures } from "./os-blueprint-apply";
import { installDefaultWorkApps } from "../../services/default-work-apps";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import * as collaborationProcedures from "./os-workspace-collaboration";
import * as workspaceLibrary from "./os-workspace-library";
import * as workspaceActivity from "./os-workspace-activity";
import * as workspaceInspections from "./os-workspace-inspections";
import * as workspaceResources from "./os-workspace-resources";
import * as workspaceFiles from "./os-workspace-files";
import * as workspaceSchedules from "./os-workspace-schedules";
import * as workspaceWork from "./os-workspace-work";
import { osOutputProcedures } from "./os-workspace-outputs";
import * as resourceLifecycle from "./os-resource-lifecycle";
import { mapGadget, mapGadgetRevision } from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	conversationMoveTargets,
	conversationMove,
	conversationDeclineMove,
	conversationRedirect,
	workspaceConversationCharges,
} from "./os-workspace-conversations";
import { confirmImport, previewImportLink } from "./os-chat-import";
import {
	gadgetsSearch,
	gadgetsList,
	gadgetsGet,
	gadgetsGetCode,
} from "./gadget-reads";
import {
	gadgetsCreate,
	gadgetsRevise,
	gadgetsArchive,
	gadgetsRestore,
	gadgetsRename,
} from "./gadget-writes";
import { gadgetsRun } from "./gadget-run";
import {
	executionsList,
	executionsCopyOutput,
	archiveDetachedOutputs,
	executionsGet,
	executionsExport,
} from "./os-workspace-executions";
import {
	blueprintsList,
	blueprintsCreate,
	blueprintsGet,
	blueprintsRevisions,
	blueprintsRevise,
	blueprintsPublish,
	blueprintsSetVisibility,
} from "./os-workspace-blueprints";
import { blueprintsPreflight } from "./blueprint-preflight";
import { blueprintsInstantiate } from "./blueprint-materialize";
import {
	blueprintsGallery,
	blueprintsGalleryPage,
	blueprintsGalleryStarter,
	blueprintsSetFeatured,
	blueprintsInstantiateFromGallery,
} from "./blueprint-gallery";
import {
	blueprintsExport,
	blueprintsImport,
	workspacesPreviewBlueprintUpgrade,
	workspacesDecideBlueprintUpgrade,
} from "./blueprint-package";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
// The OS workspace domain is tenant infrastructure, guarded per verb on
// the least-privilege os:* taxonomy (settings:manage remains sufficient for
// every verb) plus the apps:read / apps:write machine scopes.
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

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

async function briefAccess(context: BaseContext, workspaceId: string) {
	if (
		context.authType !== "user" ||
		context.browserAgentSeat ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Workspace brief requires a signed-in person.",
		);
	const { workspace, callerId } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
	);
	const organizationId = requireOrgId(context);
	if (workspace.organizationId !== organizationId)
		throw createError(ErrorCodes.FORBIDDEN, "Workspace not in organization.");
	const scope = { organizationId, workspaceId: workspace.id };
	const runtime = (
		context.env as unknown as {
			WORKSPACE_RUNTIME?: {
				readBrief(
					scope: {
						organizationId: string;
						workspaceId: string;
					},
					userId: string,
				): Promise<WorkspaceBrief>;
				setMemoryMode(
					scope: { organizationId: string; workspaceId: string },
					userId: string,
					mode: WorkspaceMemoryMode,
				): Promise<{ mode: WorkspaceMemoryMode } | null>;
				reviewBriefMemory(
					scope: { organizationId: string; workspaceId: string },
					revisionId: string,
					decision: "approve" | "reject",
					userId: string,
				): Promise<{ reviewed: boolean }>;
			};
		}
	).WORKSPACE_RUNTIME;
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable.",
		);
	return { runtime, scope, callerId };
}

const readBrief = authed
	.use(AUTHZ.osRead)
	.workspaces.readBrief.handler(async ({ context, input }) => {
		const { runtime, scope, callerId } = await briefAccess(
			context,
			input.workspaceId,
		);
		return runtime.readBrief(scope, callerId);
	});

const setMemoryMode = authorOs.workspaces.setMemoryMode.handler(
	async ({ context, input }) => {
		const { runtime, scope, callerId } = await briefAccess(
			context,
			input.workspaceId,
		);
		const result = await runtime.setMemoryMode(scope, callerId, input.mode);
		if (!result)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the owner can change memory in a workspace that only they can open.",
			);
		return result;
	},
);

const reviewBriefMemory = authorOs.workspaces.reviewBriefMemory.handler(
	async ({ context, input }) => {
		const { runtime, scope, callerId } = await briefAccess(
			context,
			input.workspaceId,
		);
		const result = await runtime.reviewBriefMemory(
			scope,
			input.revisionId,
			input.decision,
			callerId,
		);
		if (!result.reviewed)
			throw createError(
				ErrorCodes.CONFLICT,
				"This revision is no longer awaiting review.",
			);
		return result;
	},
);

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
	const db = queryDb(context);
	const organizationId = requireOrgId(context);
	// Shared Work navigation needs current revisions after admins save settings.
	const rows =
		input.organizationOnly ||
		input.sidebar ||
		input.entry ||
		input.projectDashboardsInWorkspace
			? await listOsWorkApps(db, organizationId, viewer, input.limit + 1, {
					sidebar: input.sidebar,
					entry: input.entry,
					workspaceId: input.projectDashboardsInWorkspace,
					projectDashboards: !!input.projectDashboardsInWorkspace,
					organizationOnly: input.organizationOnly,
				})
			: await readWorkApps(db, organizationId, viewer, input.limit + 1);
	return {
		items: rows.slice(0, input.limit).map((row) => ({
			gadget: mapGadget(row.gadget),
			currentRevision: mapGadgetRevision(row.revision),
		})),
		truncated: rows.length > input.limit,
	};
});

export const osWorkspacesContractRouter = osWorkspacesOs.router({
	workspaces: {
		...workspaceLibrary.osWorkspaceProcedures,
		...workspaceActivity.osWorkspaceActivityProcedures,
		changeRecords: workspacesChangeRecords,
		exportMemory: workspacesExportMemory,
		readBrief,
		setMemoryMode,
		...osWorkspaceMemoryPolicyProcedures,
		reviewBriefMemory,
		undoFileAction,
		conversationCharges: workspaceConversationCharges,
		previewBlueprintUpgrade: workspacesPreviewBlueprintUpgrade,
		decideBlueprintUpgrade: workspacesDecideBlueprintUpgrade,
	},
	conversations: {
		...osAgentBrowserChatProcedures,
		...osWorkspaceChatTurnProcedures,
		confirmImport,
		previewImportLink,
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
		...osOutputProcedures,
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
