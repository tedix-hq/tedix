import { defineRelations } from "drizzle-orm";
import { memoryDomains, memoryFacts } from "../../schema/memory-facts";
import { tediExpertise } from "../../schema/tedi-expertise";

/**
 * The only tables the queries in this folder read through `db.query`. Add a
 * table here before a query here uses `db.query` on it.
 */
export const tenantMemoryRelations = defineRelations({
	memoryDomains,
	memoryFacts,
	tediExpertise,
});
