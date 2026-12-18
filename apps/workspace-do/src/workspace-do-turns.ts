import { createWorkspacePlan } from "./workspace-plan";
import { createWorkspaceTurnExecution } from "./workspace-turn-execute";
import { createWorkspaceTurnModels } from "./workspace-turn-models";
import type { createWorkspaceTurnPolicy } from "./workspace-turn-policy";
import { createWorkspaceTurnRecords } from "./workspace-turn-records";

type TurnDependencies = Omit<
	Parameters<typeof createWorkspaceTurnExecution>[0],
	"models" | "records" | "plan" | "learnFromTurn" | "startHandOff"
> &
	Omit<
		Parameters<typeof createWorkspacePlan>[0],
		| "modelCatalogEntries"
		| "guestTurn"
		| "takeGuestProfile"
		| "guestProfile"
		| "guestCatalog"
		| "onlyOpenableBy"
		| "turnPolicy"
	> &
	Parameters<typeof createWorkspaceTurnModels>[0] &
	Parameters<typeof createWorkspaceTurnRecords>[0] & {
		policy: ReturnType<typeof createWorkspaceTurnPolicy>;
	};

export function createWorkspaceTurnServices(deps: TurnDependencies) {
	const turnModels = createWorkspaceTurnModels(deps);
	const turnRecords = createWorkspaceTurnRecords(deps);
	const { policy } = deps;
	const turnPlanning = createWorkspacePlan({
		...deps,
		modelCatalogEntries: turnModels.modelCatalogEntries,
		guestTurn: policy.guestTurn,
		takeGuestProfile: policy.takeGuestProfile,
		guestProfile: policy.guestProfile,
		guestCatalog: policy.guestCatalog,
		onlyOpenableBy: policy.onlyOpenableBy,
		turnPolicy: policy.turnPolicy,
	});
	const turnExecution = createWorkspaceTurnExecution({
		...deps,
		models: turnModels,
		records: turnRecords,
		plan: turnPlanning.plan,
		learnFromTurn: turnPlanning.learnFromTurn,
		startHandOff: policy.startHandOff,
	});
	return { turnModels, turnRecords, turnPlanning, turnExecution };
}
