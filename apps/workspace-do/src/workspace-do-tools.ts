import { createWorkspaceApprovals } from "./workspace-approvals";
import { createWorkspaceBindings } from "./workspace-bindings";
import { createBindingJournal } from "./workspace-binding-journal";
import { createWorkspaceStagedCalls } from "./workspace-staged-calls";

type ToolDependencies = Omit<
	Parameters<typeof createWorkspaceBindings>[0],
	"stagedCalls" | "approvals"
> &
	Pick<
		Parameters<typeof createWorkspaceApprovals>[0],
		| "bindScope"
		| "deciding"
		| "learnDecidedTurn"
		| "queue"
		| "runningTurnIn"
		| "staged"
		| "stagedReceipts"
	> &
	Pick<Parameters<typeof createWorkspaceStagedCalls>[0], "tenantDataPort">;

export function createWorkspaceToolServices(deps: ToolDependencies) {
	const journal = createBindingJournal(deps);
	const approvals = createWorkspaceApprovals({
		...deps,
		journal,
		expireStaged: (...args) => stagedCalls.expireStaged(...args),
		stagedReady: (...args) => stagedCalls.stagedReady(...args),
		withdrawSuggestions: (...args) => stagedCalls.withdrawSuggestions(...args),
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
	});
	const stagedCalls = createWorkspaceStagedCalls({
		...deps,
		journal,
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
		bindings: (...args) => bindingCalls.bindings(...args),
	});
	const bindingCalls = createWorkspaceBindings({
		...deps,
		stagedCalls,
		approvals,
	});
	return { approvals, stagedCalls, bindingCalls, journal };
}
