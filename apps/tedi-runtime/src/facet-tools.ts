import {
	buildFacetToolDispatch,
	buildFacetToolRecovery,
} from "./facet-tool-groups";

const recovery = buildFacetToolRecovery();

export const facetTools = {
	...recovery,
	...buildFacetToolDispatch(recovery.restoreFacetTurnTools),
};
