/**
 * The graph covers the complete schema manifest, and each table's explicit
 * relationships come from one domain.
 */

import { is, Table } from "drizzle-orm";
import {
	createRelationsHelper,
	extractTablesFromSchema,
} from "drizzle-orm/relations";
import { expect, it } from "vite-plus/test";
import * as schema from "./index";
import { getD1Relations } from "./relations";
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

const relationParts = [
	tenancyRelations,
	appRelations,
	catalogRelations,
	tediRelations,
	tediRuntimeRelations,
	workItemRelations,
	coordinationRelations,
	platformRelations,
	cognitionRelations,
	earnedDelegationRelations,
	billingRelations,
	kernelRelations,
	mcpRelations,
	miscRelations,
];

it("gives every schema table a relational query surface", () => {
	// tedi_tasks stays in the D1 schema only for the historical work_items
	// foreign key; it has no Postgres table and no relations surface.
	const tables = Object.entries(schema)
		.filter(([name, value]) => name !== "tediTasks" && is(value, Table))
		.map(([name]) => name)
		.sort();
	const covered = Object.keys(getD1Relations()).sort();

	expect(tables.length).toBeGreaterThan(150);
	expect(covered).toEqual(tables);
});

it("keeps relation table ownership disjoint across domain parts", () => {
	const owners = new Map<string, number>();
	const { tediTasks: _tediTasks, ...tables } = schema;
	const builder = createRelationsHelper(extractTablesFromSchema(tables));
	const relations = getD1Relations();

	for (const part of relationParts) {
		for (const [tableName, config] of Object.entries(part(builder))) {
			owners.set(tableName, (owners.get(tableName) ?? 0) + 1);
			expect(
				Object.keys(relations[tableName as keyof typeof relations].relations),
			).toEqual(Object.keys(config));
		}
	}

	expect([...owners].filter(([, ownerCount]) => ownerCount !== 1)).toEqual([]);
});
