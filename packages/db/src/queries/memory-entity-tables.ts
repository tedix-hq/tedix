import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutionDecisions,
	memoryEntityResolutionHeads,
	memoryEntityResolutions,
	memoryFacts,
} from "../schema-pg/tables/memory";
import type { tenantEntityTables } from "../tenant-store/entity-tables";

export const postgresEntityTables = {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutionDecisions,
	memoryEntityResolutionHeads,
	memoryEntityResolutions,
	memoryFacts,
};

/** The owner supplies its SQLite tables to the same review and rollback operations. */
export type MemoryEntityTables =
	| typeof postgresEntityTables
	| typeof tenantEntityTables;
