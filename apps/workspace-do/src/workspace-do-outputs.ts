import {
	WorkspaceOutputAdmin,
	type WorkspaceOutputAdminDeps,
} from "./workspace-output-admin";
import { createWorkspaceOutputProjection } from "./workspace-output-projection";
import { createWorkspaceOutputQuery } from "./workspace-output-query";
import { createWorkspaceOutputTransfers } from "./workspace-output-transfers";
import { createWorkspaceSkillCollaboration } from "./workspace-skill-collaboration";

type OutputDependencies = Omit<
	Parameters<typeof createWorkspaceOutputProjection>[0],
	"initializeOutputs" | "outputTransfers"
> &
	Pick<
		WorkspaceOutputAdminDeps,
		| "events"
		| "importRowsSync"
		| "recordConversationActivity"
		| "markPersonChats"
	> &
	Pick<
		Parameters<typeof createWorkspaceOutputQuery>[0],
		"activityRecords" | "documentSaved"
	>;

export function createWorkspaceOutputServices(deps: OutputDependencies) {
	const { env, ctx, store, bindScope, db, scheduleAlarm, keepaliveMs } = deps;
	const workspace = { env, ctx, store, bindScope };
	const projection = createWorkspaceOutputProjection({
		...deps,
		initializeOutputs,
		outputTransfers,
	});
	const outputQuery = createWorkspaceOutputQuery({
		...workspace,
		db,
		activityRecords: deps.activityRecords,
		documentSaved: deps.documentSaved,
		projection,
		initializeOutputs,
		outputTransfers,
	});
	const outputAdmin = new WorkspaceOutputAdmin({
		...workspace,
		events: deps.events,
		recordConversationActivity: deps.recordConversationActivity,
		markPersonChats: deps.markPersonChats,
		flushActivity: deps.flushActivity,
		scheduleAlarm,
		db,
		importRowsSync: deps.importRowsSync,
		projection,
	});
	const workspaceSkillCollaboration = createWorkspaceSkillCollaboration({
		...workspace,
		initializeOutputs,
		writeOutputs: projection.writeOutputs,
	});
	const transfers = createWorkspaceOutputTransfers({
		...workspace,
		initializeOutputs,
		writeOutputs: projection.writeOutputs,
		db,
		importRowsSync: deps.importRowsSync,
		serializeOutput: projection.serializeOutput,
		pendingOutputProjections: projection.pendingOutputProjections,
		scheduleAlarm,
		keepaliveMs,
		published: projection.published,
	});

	// The services call each other after they have all been constructed.
	function initializeOutputs(
		scope: Parameters<WorkspaceOutputAdmin["initializeOutputs"]>[0],
	) {
		return outputAdmin.initializeOutputs(scope);
	}

	function outputTransfers(): Record<string, unknown> {
		return transfers.outputTransfers();
	}

	return {
		projection,
		outputQuery,
		outputAdmin,
		workspaceSkillCollaboration,
		transfers,
	};
}
