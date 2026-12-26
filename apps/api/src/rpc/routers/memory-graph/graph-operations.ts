import { skipOutputValidation } from "../../orpc";
import {
	gapsDetect,
	gapsList,
	gapsReport,
	gapsResolve,
	health,
} from "./gaps-health";
import {
	graphMaintenance,
	graphMaintenanceTaskCancel,
	graphMaintenanceTaskList,
	graphMaintenanceTaskStatus,
	graphRecoverFacts,
	graphRepairRecords,
} from "./graph-maintenance";
import { graphPath, graphSimilar, graphVisualization } from "./graph-queries";
import {
	graphCausalChain,
	graphCommunities,
	graphEdges,
	graphHealth,
	graphInfluence,
	graphSimilarDecisions,
	graphTraverse,
} from "./graph-reads";
import { graphSync } from "./graph-sync";

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const gapsRoute = {
	detect: gapsDetect,
	list: skipOutputValidation(gapsList),
	resolve: gapsResolve,
	report: skipOutputValidation(gapsReport),
};

export const healthRoute = skipOutputValidation(health);

export const graphRoute = {
	visualization: skipOutputValidation(graphVisualization),
	similar: skipOutputValidation(graphSimilar),
	path: skipOutputValidation(graphPath),
	communities: skipOutputValidation(graphCommunities),
	influence: skipOutputValidation(graphInfluence),
	traverse: skipOutputValidation(graphTraverse),
	edges: skipOutputValidation(graphEdges),
	causalChain: skipOutputValidation(graphCausalChain),
	similarDecisions: skipOutputValidation(graphSimilarDecisions),
	health: skipOutputValidation(graphHealth),
	sync: graphSync,
	maintenance: graphMaintenance,
	repairRecords: graphRepairRecords,
	recoverFacts: graphRecoverFacts,
	maintenanceTaskStatus: graphMaintenanceTaskStatus,
	maintenanceTaskList: graphMaintenanceTaskList,
	maintenanceTaskCancel: graphMaintenanceTaskCancel,
};
