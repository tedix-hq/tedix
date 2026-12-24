import {
	memoryEntities,
	memoryEntityMentions,
} from "./memory-schema/memory-entities";
import {
	memoryEntityResolutionDecisions,
	memoryEntityResolutionHeads,
	memoryEntityResolutions,
} from "./memory-schema/memory-entity-resolutions";
import { memoryFacts } from "./memory-schema/memory-graph";

export const tenantEntityTables = {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutionDecisions,
	memoryEntityResolutionHeads,
	memoryEntityResolutions,
	memoryFacts,
};
