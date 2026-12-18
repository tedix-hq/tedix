import { createWorkspaceApprovals } from "./workspace-approvals";
import { createWorkspaceBindings } from "./workspace-bindings";
import { createWorkspaceStagedCalls } from "./workspace-staged-calls";

type ToolDependencies = Omit<
	Parameters<typeof createWorkspaceBindings>[0],
	"stagedCalls" | "approvals"
> &
	Pick<
		Parameters<typeof createWorkspaceApprovals>[0],
		| "bindScope"
		| "deciding"
		| "queue"
		| "runningTurnIn"
		| "staged"
		| "stagedReceipts"
	> &
	Pick<Parameters<typeof createWorkspaceStagedCalls>[0], "tenantDataPort">;

export function createWorkspaceToolServices(deps: ToolDependencies) {
	const approvals = createWorkspaceApprovals({
		...deps,
		expireStaged: (...args) => stagedCalls.expireStaged(...args),
		stagedReady: (...args) => stagedCalls.stagedReady(...args),
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
	});
	const stagedCalls = createWorkspaceStagedCalls({
		...deps,
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
		bindings: (...args) => bindingCalls.bindings(...args),
	});
	const bindingCalls = createWorkspaceBindings({
		...deps,
		stagedCalls,
		approvals,
	});
	return { approvals, stagedCalls, bindingCalls };
}
