import { describe, expect, it } from "vite-plus/test";
import { checkLiveDrift, classifyLiveDrift } from "./check-live-drift";
import { compareSchemaDescriptions } from "./schema-comparison";
import { buildSchemaDescription } from "./schema-description";

const emptySchema = buildSchemaDescription([], []);

function indexRow(name: string, table: string, definition: string | null) {
	return {
		object_type: "index",
		object_name: name,
		table_name: table,
		definition,
	};
}

const importId = {
	table_name: "unmanaged_imports",
	cid: 0,
	column_name: "id",
	column_type: "text",
	not_null: 1,
	default_value: "'imported'",
	pk: 1,
};

describe("schema description extraction", () => {
	it("keeps product columns and excludes internal tables and indexes", () => {
		const internalTables = [
			"tedix_drizzle_migrations",
			"__drizzle_migrations",
			"_cf_KV",
			"d1_migrations",
		];
		const description = buildSchemaDescription(
			[
				indexRow(
					"sqlite_autoindex_unmanaged_imports_1",
					"unmanaged_imports",
					"CREATE INDEX sqlite_autoindex_unmanaged_imports_1 ON unmanaged_imports(id)",
				),
				indexRow(
					"ledger_idx",
					"tedix_drizzle_migrations",
					"CREATE INDEX ledger_idx ON tedix_drizzle_migrations(id)",
				),
				indexRow("unnamed_constraint", "unmanaged_imports", null),
			],
			[
				importId,
				...internalTables.map((name) => ({ ...importId, table_name: name })),
			],
		);

		expect(description).toEqual({
			tables: [
				{
					name: "unmanaged_imports",
					columns: [
						{
							name: "id",
							type: "TEXT",
							notNull: true,
							defaultValue: "'imported'",
							primaryKey: 1,
						},
					],
				},
			],
			indexes: [],
			objects: [],
		});
	});

	it("retains qualifiers in trigger SQL", () => {
		const description = buildSchemaDescription(
			[
				{
					object_type: "trigger",
					object_name: "audit_import",
					table_name: "unmanaged_imports",
					definition:
						"CREATE TRIGGER audit_import AFTER INSERT ON unmanaged_imports BEGIN INSERT INTO audit_log SELECT unmanaged_imports.id FROM unmanaged_imports WHERE unmanaged_imports.id = NEW.id; END",
				},
			],
			[],
		);

		expect(description.objects).toMatchObject([
			{
				name: "audit_import",
				type: "trigger",
				definition: expect.stringContaining("unmanaged_imports.id = new.id"),
			},
		]);
	});
});

describe("schema comparison", () => {
	it("distinguishes missing declared tables from extra live tables", () => {
		const declared = buildSchemaDescription(
			[],
			[{ ...importId, table_name: "work_items" }],
		);
		const live = buildSchemaDescription([], [importId]);

		expect(compareSchemaDescriptions(declared, live)).toEqual([
			{ kind: "missing_table", table: "work_items" },
			{ kind: "unexpected_table", table: "unmanaged_imports" },
		]);
	});

	it("reports a missing expression index from its SQLite row", () => {
		// drizzle-kit aborted introspection on this index before it could compare anything.
		const declared = buildSchemaDescription(
			[
				indexRow(
					"uniq_work_evidence_observation",
					"work_evidence",
					"CREATE UNIQUE INDEX `uniq_work_evidence_observation` ON `work_evidence` (`work_item_id`,coalesce(`attempt_id`,''))",
				),
			],
			[],
		);

		expect(compareSchemaDescriptions(declared, emptySchema)).toEqual([
			{
				kind: "missing_index",
				index: "uniq_work_evidence_observation",
				table: "work_evidence",
			},
		]);
	});
});

describe("partial index normalization", () => {
	const name = "organizations_descope_tenant_id_unique";
	const describeIndex = (sql: string) =>
		buildSchemaDescription([indexRow(name, "organizations", sql)], []);
	const declared = describeIndex(
		`CREATE UNIQUE INDEX \`${name}\` ON \`organizations\` (\`descope_tenant_id\`) WHERE "organizations"."descope_tenant_id" IS NOT NULL`,
	);
	const liveIndex = `CREATE UNIQUE INDEX IF NOT EXISTS ${name}\nON organizations(descope_tenant_id)`;
	const livePredicate = "descope_tenant_id IS NOT NULL";

	it("accepts SQL spelling differences and redundant index qualifiers", () => {
		const live = describeIndex(`${liveIndex}\nWHERE ${livePredicate}`);
		expect(classifyLiveDrift(declared, live).verdict).toBe("current");
	});

	it.each([
		["the column in the predicate", livePredicate, "slug IS NOT NULL"],
		[
			"another table's qualifier",
			livePredicate,
			"other.descope_tenant_id IS NOT NULL",
		],
		[
			"qualifier text in a string literal",
			"descope_tenant_id <> 'id'",
			"descope_tenant_id <> 'organizations.id'",
		],
	])("reports a change to %s", (_label, before, after) => {
		expect(
			compareSchemaDescriptions(
				describeIndex(`${liveIndex} WHERE ${before}`),
				describeIndex(`${liveIndex} WHERE ${after}`),
			),
		).toMatchObject([{ kind: "index_changed", index: name }]);
	});
});

describe("live drift verdicts", () => {
	// Replay the migration chain at collection so shared-machine load does not
	// run down the timed test for the failing live read.
	const unreadableOutcome = checkLiveDrift({
		run: () => {
			throw new Error("credentials unavailable");
		},
	});

	it("warns when the live schema cannot be read and explains how to retry", () => {
		expect(unreadableOutcome).toMatchObject({
			verdict: "unverified",
			message: expect.stringMatching(
				/credentials unavailable[\s\S]+--sql[\s\S]+CLOUDFLARE_API_TOKEN/,
			),
		});
	});

	it("blocks and names dropped columns, type changes and nullability changes", () => {
		const id = { ...importId, table_name: "work_items", default_value: null };
		const org = { ...id, cid: 1, column_name: "org_id", pk: 0 };
		const version = {
			...org,
			cid: 2,
			column_name: "version",
			column_type: "INTEGER",
			default_value: "1",
		};
		const declared = buildSchemaDescription([], [id, org, version]);
		const live = buildSchemaDescription(
			[],
			[
				{ ...id, not_null: 0 },
				{ ...version, column_type: "TEXT" },
			],
		);

		expect(classifyLiveDrift(declared, live)).toMatchObject({
			verdict: "drift",
			message: expect.stringContaining("work_items.org_id"),
			differences: expect.arrayContaining([
				{ kind: "missing_column", table: "work_items", column: "org_id" },
				expect.objectContaining({
					kind: "column_changed",
					column: "id",
					field: "notNull",
					expected: "true",
					actual: "false",
				}),
				expect.objectContaining({
					kind: "column_changed",
					column: "version",
					field: "type",
					expected: "INTEGER",
					actual: "TEXT",
				}),
			]),
		});
	});
});
