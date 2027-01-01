import * as z from "zod";
import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import { osAgentBrowserChatProcedures } from "./os-agent-browser-chat";
import { osWorkspaceChatTurnProcedures } from "./os-workspace-chat-turn";
import { workspaceChatCorrectionProcedures } from "./os-workspace-chat-corrections";
import { osWorkspaceMemoryPolicyProcedures } from "./os-workspace-memory-policy";
import { readWorkApps } from "../../services/work-apps";
import { env } from "cloudflare:workers";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import {
	callLocalFolder,
	localFolderConfig,
	LocalFolderRefusal,
} from "@tedix/api-contract/schemas/local-folder";
import { installDefaultWorkApps } from "../../services/default-work-apps";
import { chatOnlyModelRefs } from "@tedix/api-contract/schemas/local-model";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import * as collaborationProcedures from "./os-workspace-collaboration";
import * as workspaceLibrary from "./os-workspace-library";
import * as workspaceActivity from "./os-workspace-activity";
import * as workspaceInspections from "./os-workspace-inspections";
import * as workspaceResources from "./os-workspace-resources";
import * as workspaceWork from "./os-workspace-work";
import { osOutputProcedures } from "./os-workspace-outputs";
import * as resourceLifecycle from "./os-resource-lifecycle";
import {
	briefAccess,
	projectWorkAppsPage,
	requireChangeRecordsAccess,
	requireFileActionUndoAccess,
} from "./os-workspace-access-projection";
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
import {
	confirmImport,
	findImport,
	listHomeCopies,
	refreshImport,
} from "./os-chat-import";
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
import {
	executionsList,
	executionsCopyOutput,
	archiveDetachedOutputs,
	executionsGet,
	executionsExport,
} from "./os-workspace-executions";
import { deferred } from "../deferred";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
// The OS workspace domain is tenant infrastructure, guarded per verb on
// the least-privilege os:* taxonomy plus the apps:read / apps:write machine scopes.
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const workspacesChangeRecords = readOs.workspaces.changeRecords.handler(
	async ({ input, context }) => {
		const scope = await requireChangeRecordsAccess(context, input.workspaceId);
		const runtime = requireWorkspaceRuntime(env);
		return runtime.exportChangeRecords(scope, input);
	},
);

const workspacesExportMemory = authed
	.use(AUTHZ.osAdmin)
	.workspaces.exportMemory.handler(async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const runtime = requireWorkspaceRuntime(env);
		return runtime.exportMemory({
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});
	});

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
		const { scope, userId } = await requireFileActionUndoAccess(
			context,
			input.workspaceId,
		);
		const runtime = requireWorkspaceRuntime(env);
		const undo = await runtime.readFileActionUndo(scope, input.approvalId);
		if (!undo)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This action has no change to undo, or it was already undone",
			);
		const { workspaceFileAction } =
			await import("../../services/workspace-file-action");
		await workspaceFileAction(context.env, {
			...scope,
			userId,
			phase: "undo",
			undo,
			acknowledgeDependents: input.acknowledgeDependents,
		});
		// Run again, the inverse could revert what a person changed afterwards.
		await runtime.recordUndoneChanges(scope, {
			changeIds: [input.approvalId],
		});
		return { undone: true as const };
	},
);

const recordUndoneChanges = authorOs.workspaces.recordUndoneChanges.handler(
	async ({ input, context }) => {
		const { scope } = await requireFileActionUndoAccess(
			context,
			input.workspaceId,
		);
		return requireWorkspaceRuntime(env).recordUndoneChanges(scope, {
			turnId: input.turnId,
			changeIds: input.changeIds,
		});
	},
);

const localFolder = readOs.workspaces.localFolder.handler(
	async ({ context, input }) => {
		const config = localFolderConfig(env);
		if (!config)
			return { folder: null, chatOnly: await chatOnlyModelRefs(env) };
		const workspace = await requireWorkspace(context, input.workspaceId);
		const [folder, chatOnly] = await Promise.all([
			callLocalFolder<string | null>(config, {
				op: "info",
				workspaceId: workspace.id,
			}),
			chatOnlyModelRefs(env),
		]);
		return { folder, chatOnly };
	},
);

const useLocalFolder = authorOs.workspaces.useLocalFolder.handler(
	async ({ context, input }) => {
		const config = localFolderConfig(env);
		if (!config)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Only Tedix on this Mac opens files of a folder.",
			);
		const { scope } = await requireFileActionUndoAccess(
			context,
			input.workspaceId,
		);
		const { workspaceId } = scope;
		try {
			await callLocalFolder(
				config,
				input.action === "undo"
					? { op: "undo", workspaceId, changeId: input.changeId }
					: { op: input.action, workspaceId, path: input.path },
			);
		} catch (error) {
			if (!(error instanceof LocalFolderRefusal)) throw error;
			throw createError(ErrorCodes.CONFLICT, error.message);
		}
		return { done: true as const };
	},
);

const LocalTaskEvent = z.object({
	seq: z.number(),
	type: z.string(),
	turnId: z.string().optional(),
	label: z.string().catch(""),
	decision: z.string().optional(),
	status: z.string().optional(),
});

async function localTaskScope(context: BaseContext, workspaceId: string) {
	if (!localFolderConfig(env))
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Only Tedix on this Mac runs a task this way.",
		);
	return requireFileActionUndoAccess(context, workspaceId);
}

const localTask = readOs.workspaces.localTask.handler(
	async ({ context, input }) => {
		const { scope, userId } = await localTaskScope(context, input.workspaceId);
		const runtime = requireWorkspaceRuntime(env);
		const turn = await runtime.readTurn(scope, input.turnId);
		if (!turn) throw createError(ErrorCodes.NOT_FOUND, "This chat is gone.");
		const { conversationId } = turn;
		const after = input.after ?? 0;
		const [stored, approvals] = await Promise.all([
			runtime.readEvents(scope, {
				conversationId,
				after,
				limit: 200,
			}),
			runtime.personChatApprovals(scope, userId),
		]);
		const events = z.array(LocalTaskEvent).parse(stored);
		return {
			status: turn.status,
			reply: turn.text,
			error: turn.error,
			approvals: approvals.filter(
				(approval) => approval.conversationId === conversationId,
			).length,
			changed: events.some(
				({ type, status }) =>
					type === "approval.executed" && status === "applied",
			),
			denied: events.some(
				({ type, decision }) =>
					type === "approval.decided" && decision === "deny",
			),
			steps: events
				.filter(
					({ type, turnId }) =>
						type === "step.started" && turnId === input.turnId,
				)
				.map(({ label }) => label),
			next: events.at(-1)?.seq ?? after,
		};
	},
);

const runLocalTask = authorOs.workspaces.runLocalTask.handler(
	async ({ context, input }) => {
		const { scope, userId } = await localTaskScope(context, input.workspaceId);
		const runtime = requireWorkspaceRuntime(env);
		if (input.action === "stop") await runtime.cancelTurn(scope, input.turnId);
		else
			await runtime.startPersonTask(scope, {
				chatId: input.chatId,
				turnId: input.turnId,
				personId: userId,
				text: input.text,
			});
		return { done: true as const };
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
	return projectWorkAppsPage(rows, input.limit);
});

export const osWorkspacesContractRouter = osWorkspacesOs.router({
	workspaces: {
		...workspaceLibrary.osWorkspaceProcedures,
		...workspaceActivity.osWorkspaceActivityProcedures,
		changeRecords: workspacesChangeRecords,
		exportMemory: workspacesExportMemory,
		openItem: deferred(
			async () => (await import("./os-workspace-open-item")).openItem,
		),
		readBrief,
		setMemoryMode,
		...osWorkspaceMemoryPolicyProcedures,
		reviewBriefMemory,
		undoFileAction,
		recordUndoneChanges,
		localFolder,
		useLocalFolder,
		localTask,
		runLocalTask,
		conversationCharges: workspaceConversationCharges,
		previewBlueprintUpgrade: deferred(async () => {
			const blueprintPackage = await import("./blueprint-package");
			return blueprintPackage.workspacesPreviewBlueprintUpgrade;
		}),
		decideBlueprintUpgrade: deferred(async () => {
			const blueprintPackage = await import("./blueprint-package");
			return blueprintPackage.workspacesDecideBlueprintUpgrade;
		}),
	},
	conversations: {
		...osAgentBrowserChatProcedures,
		...osWorkspaceChatTurnProcedures,
		...workspaceChatCorrectionProcedures,
		confirmImport,
		findImport,
		listHomeCopies,
		refreshImport,
		startRead: deferred(async () => (await import("./os-chat-read")).startRead),
		declineMove: conversationDeclineMove,
		move: conversationMove,
		moveTargets: conversationMoveTargets,
		redirect: conversationRedirect,
	},
	workspacePreferences: workspaceLibrary.osWorkspacePreferenceProcedures,
	resources: {
		...workspaceResources.osWorkspaceResourceProcedures,
		requestFileUpload: deferred(
			async () => (await import("./os-workspace-files")).requestFileUpload,
		),
		confirmFileUpload: deferred(
			async () => (await import("./os-workspace-files")).confirmFileUpload,
		),
		requestAppPhotoUpload: deferred(
			async () =>
				(await import("./os-workspace-app-photos")).requestAppPhotoUpload,
		),
		confirmAppPhotoUpload: deferred(
			async () =>
				(await import("./os-workspace-app-photos")).confirmAppPhotoUpload,
		),
		confirmChatFileUpload: deferred(
			async () => (await import("./os-workspace-files")).confirmChatFileUpload,
		),
		checkFileForOwnPlan: deferred(
			async () => (await import("./os-workspace-files")).checkFileForOwnPlan,
		),
		saveChatFile: deferred(
			async () => (await import("./os-workspace-files")).saveChatFile,
		),
		getFile: deferred(
			async () => (await import("./os-workspace-files")).getFile,
		),
	},
	schedules: deferred(
		async () =>
			(await import("./os-workspace-schedules")).osWorkspaceScheduleProcedures,
	),
	work: workspaceWork.osWorkspaceWorkProcedures,
	gadgets: {
		addTemplate: authorOs.gadgets.addTemplate.handler(
			async ({ context, input }) => {
				const { addAppTemplate } =
					await import("../../services/workspace-app-template");
				const { workspaceId, ...selection } = input;
				return addAppTemplate(context, workspaceId, selection);
			},
		),
		installDocument: deferred(
			async () => (await import("./os-editor-blueprints")).installDocument,
		),
		installOutputEditor: deferred(
			async () => (await import("./os-editor-blueprints")).installOutputEditor,
		),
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
		run: deferred(async () => (await import("./gadget-run")).gadgetsRun),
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
		previewEditableCopies: deferred(
			async () =>
				(await import("./os-output-editable-copies")).previewEditableCopies,
		),
		makeEditableCopies: deferred(
			async () =>
				(await import("./os-output-editable-copies")).makeEditableCopies,
		),
		undoEditableCopies: deferred(
			async () =>
				(await import("./os-output-editable-copies")).undoEditableCopies,
		),
		...resourceLifecycle.osOutputLifecycleProcedures,
	},
	blueprints: deferred(
		async () =>
			(await import("./os-workspace-blueprint-router")).blueprintRouter,
	),
	inspections: workspaceInspections.osWorkspaceInspectionProcedures,
	customerPages: deferred(
		async () => (await import("./os-customer-pages")).customerPageProcedures,
	),
});
