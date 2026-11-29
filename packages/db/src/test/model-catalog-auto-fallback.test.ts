import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";

const MIGRATION = readFileSync(
	new URL(
		"../../drizzle/20261129114500_model_catalog_auto_fallback/migration.sql",
		import.meta.url,
	),
	"utf8",
);
const AUTO = { ref: "cloudflare/auto", lifecycle: "active" };
const TERRA = { ref: "azure-openai/gpt-6.1-terra", lifecycle: "active" };
const TERRA_FALLBACK = {
	version: 1,
	maxTransitions: 1,
	ladder: { "cloudflare/auto": ["azure-openai/gpt-6.1-terra"] },
};

function definition(entries: object[], ladder: object = {}) {
	return JSON.stringify({
		modelCatalog: {
			version: 1,
			entries,
			fallback: { version: 1, maxTransitions: 0, ladder },
		},
	});
}

function mkDb(
	packs: { version: number; status?: string; definition: string }[],
) {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE policy_packs (
			id TEXT PRIMARY KEY, organization_id TEXT, name TEXT NOT NULL,
			slug TEXT NOT NULL, description TEXT, scope TEXT NOT NULL,
			target TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL,
			supersedes_revision_id TEXT, rollback_of_revision_id TEXT,
			change_summary TEXT, published_at TEXT, published_by TEXT,
			definition TEXT NOT NULL, created_at TEXT, updated_at TEXT
		);
	`);
	const insert = db.prepare(
		`INSERT INTO policy_packs VALUES (?, NULL, 'Model Catalog', 'model-catalog',
		NULL, 'system', 'shared', ?, ?, NULL, NULL, NULL,
		'2026-11-20T00:00:00.000Z', 'operator', ?,
		'2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')`,
	);
	packs.forEach((pack, index) =>
		insert.run(
			`pack-${index}`,
			pack.status ?? "active",
			pack.version,
			pack.definition,
		),
	);
	return db;
}

type PackRow = {
	id: string;
	version: number;
	status: string;
	supersedes_revision_id: string | null;
	published_at: string | null;
	published_by: string | null;
	definition: string;
};

const rows = (db: DatabaseSync) =>
	db
		.prepare("SELECT * FROM policy_packs ORDER BY version")
		.all() as unknown as PackRow[];

it("publishes a terra fallback revision above the active shared head exactly once", () => {
	const db = mkDb([
		{ version: 6, definition: definition([AUTO, TERRA]) },
		{ version: 7, definition: definition([AUTO, TERRA]) },
	]);
	try {
		db.exec(MIGRATION);
		const packs = rows(db);
		expect(packs).toHaveLength(3);
		const published = packs[2]!;
		expect(published.version).toBe(8);
		expect(published.status).toBe("active");
		expect(published.supersedes_revision_id).toBe("pack-1");
		expect(published.published_by).toBe("platform");
		expect(published.published_at).not.toBeNull();
		const modelCatalog = JSON.parse(published.definition).modelCatalog;
		expect(modelCatalog.fallback).toEqual(TERRA_FALLBACK);
		expect(modelCatalog.entries).toHaveLength(2);
		expect(packs[1]!.definition).toBe(definition([AUTO, TERRA]));
		db.exec(MIGRATION);
		expect(rows(db)).toHaveLength(3);
	} finally {
		db.close();
	}
});

it("leaves an operator ladder, a missing model, or a non-active head untouched", () => {
	const untouched = (
		packs: { version: number; status?: string; definition: string }[],
	) => {
		const db = mkDb(packs);
		try {
			db.exec(MIGRATION);
			expect(rows(db)).toHaveLength(packs.length);
		} finally {
			db.close();
		}
	};
	untouched([
		{
			version: 3,
			definition: definition([AUTO, TERRA], {
				"azure-openai/gpt-6.1-terra": ["azure-openai/gpt-6.1-sol"],
			}),
		},
	]);
	untouched([
		{
			version: 3,
			definition: definition([
				AUTO,
				{ ref: "azure-openai/gpt-6.1-terra", lifecycle: "superseded" },
			]),
		},
	]);
	untouched([
		{ version: 3, definition: definition([AUTO, TERRA]) },
		{
			version: 4,
			status: "draft",
			definition: definition([AUTO, TERRA]),
		},
	]);
});
