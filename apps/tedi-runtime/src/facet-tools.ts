import { buildFacetToolDispatch } from "./facet-tool-dispatch";
import { buildFacetToolRecovery } from "./facet-tool-recovery";

const recovery = buildFacetToolRecovery();

export const facetTools = {
	...recovery,
	...buildFacetToolDispatch(recovery.restoreFacetTurnTools),
};
