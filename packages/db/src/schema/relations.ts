/**
 * Drizzle Relations v2 composition root.
 *
 * Build one graph from the domain definitions so Drizzle scans and indexes
 * the runtime schema once per isolate. defineRelations includes tables that
 * have no explicit relationships, keeping db.query complete.
 */

import {
	defineRelations,
	type ExtractTablesFromSchema,
	type RelationsBuilder,
} from "drizzle-orm";
import * as schema from "./index";
import * as learningMeasurementSchema from "./learning-feedback-measurements";
import { appRelations } from "./relations/apps";
import { billingRelations } from "./relations/billing";
import { catalogRelations } from "./relations/catalog";
import { cognitionRelations } from "./relations/cognition";
import { coordinationRelations } from "./relations/coordination";
import { earnedDelegationRelations } from "./relations/earned-delegation";
import { kernelRelations } from "./relations/kernel";
import { mcpRelations } from "./relations/mcp";
import { miscRelations } from "./relations/misc";
import { platformRelations } from "./relations/platform";
import { tediRuntimeRelations } from "./relations/tedi-runtime";
import { tediRelations } from "./relations/tedis";
import { tenancyRelations } from "./relations/tenancy";
import { workItemRelations } from "./relations/work-items";

// tedi_tasks stays in the D1 schema for the historical work_items foreign key
// but has no Postgres core table, so it stays out of the relations graph.
const { tediTasks: _tediTasks, ...relationsSchema } = {
	...schema,
	...learningMeasurementSchema,
};

export type D1RelationsBuilder = RelationsBuilder<
	ExtractTablesFromSchema<typeof relationsSchema>
>;

const buildRelations = () =>
	defineRelations(relationsSchema, (r) => ({
		...tenancyRelations(r),
		...appRelations(r),
		...catalogRelations(r),
		...tediRelations(r),
		...tediRuntimeRelations(r),
		...workItemRelations(r),
		...coordinationRelations(r),
		...platformRelations(r),
		...cognitionRelations(r),
		...earnedDelegationRelations(r),
		...billingRelations(r),
		...kernelRelations(r),
		...mcpRelations(r),
		...miscRelations(r),
	}));

let relations: ReturnType<typeof buildRelations> | undefined;

/** A Worker can start without a D1 client. Build the graph when it needs one. */
export function getD1Relations() {
	return (relations ??= buildRelations());
}
