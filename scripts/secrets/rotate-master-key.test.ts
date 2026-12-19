import { describe, expect, test } from "bun:test";
import {
	decryptSecret,
	encryptSecret,
} from "../../packages/db/src/utils/secrets-encryption";
import { generateMasterKey } from "../../packages/db/src/utils/secrets-key-derivation";
import {
	type D1Runner,
	type D1StatementResult,
	ENCRYPTED_TABLES,
	parseCli,
	rotateTable,
} from "./rotate-master-key";

const newKey = generateMasterKey();
const oldKey = generateMasterKey();
const lostKey = generateMasterKey();
const orgTable = ENCRYPTED_TABLES[0]!;

type Row = { id: string; salt: string; value: string };

/**
 * In-memory D1 that understands exactly the two statement shapes the script
 * emits: the keyset SELECT and the optimistic UPDATE.
 */
function fakeD1(tables: Record<string, Row[]>): {
	run: D1Runner;
	statements: string[];
} {
	const statements: string[] = [];
	const run: D1Runner = async (sql) => {
		const results: D1StatementResult[] = [];
		for (const statement of sql.split(";\n")) {
			statements.push(statement);
			const select = statement.match(
				/^SELECT id, (\w+) AS salt, (\w+) AS value FROM (\w+) WHERE .*?(?:id > '([^']*)')? ORDER BY id LIMIT (\d+)$/,
			);
			if (select) {
				const [, , , table, afterId, limit] = select;
				const rows = (tables[table!] ?? [])
					.filter((r) => afterId === undefined || r.id > afterId)
					.sort((a, b) => (a.id < b.id ? -1 : 1))
					.slice(0, Number(limit));
				results.push({ results: rows });
				continue;
			}
			const update = statement.match(
				/^UPDATE (\w+) SET \w+ = '([^']*)' WHERE id = '([^']*)' AND \w+ = '([^']*)'$/,
			);
			if (update) {
				const [, table, next, id, previous] = update;
				const row = (tables[table!] ?? []).find(
					(r) => r.id === id && r.value === previous,
				);
				if (row) row.value = next!;
				results.push({ results: [], meta: { changes: row ? 1 : 0 } });
				continue;
			}
			throw new Error(`fake D1 cannot run: ${statement}`);
		}
		return results;
	};
	return { run, statements };
}

describe("rotate-master-key", () => {
	test("a row readable only with key[1] is re-encrypted under key[0]", async () => {
		const rows = [
			{
				id: "s1",
				salt: "org_a",
				value: await encryptSecret(oldKey, "org_a", "hunter2"),
			},
		];
		const before = rows[0]!.value;
		const db = fakeD1({ organization_secrets: rows });

		const dry = await rotateTable(db.run, orgTable, {
			keys: [newKey, oldKey],
			apply: false,
			limit: null,
		});
		expect(dry.staleByKey).toEqual({ 1: 1 });
		expect(rows[0]!.value).toBe(before);

		const applied = await rotateTable(db.run, orgTable, {
			keys: [newKey, oldKey],
			apply: true,
			limit: null,
		});
		expect(applied).toMatchObject({
			staleByKey: { 1: 1 },
			rewritten: 1,
			skipped: 0,
		});
		expect(rows[0]!.value).not.toBe(before);
		await expect(decryptSecret(newKey, "org_a", rows[0]!.value)).resolves.toBe(
			"hunter2",
		);
		await expect(
			decryptSecret(oldKey, "org_a", rows[0]!.value),
		).rejects.toThrow();
	});

	test("an unreadable row is reported by id and left untouched", async () => {
		const value = await encryptSecret(lostKey, "org_a", "gone");
		const rows = [{ id: "s-lost", salt: "org_a", value }];
		const db = fakeD1({ organization_secrets: rows });
		const report = await rotateTable(db.run, orgTable, {
			keys: [newKey, oldKey],
			apply: true,
			limit: null,
		});
		expect(report.unreadableIds).toEqual(["s-lost"]);
		expect(report.rewritten).toBe(0);
		expect(rows[0]!.value).toBe(value);
	});

	test("parseCli requires a target and defaults to dry run", () => {
		expect(() => parseCli([])).toThrow("--remote or --local");
		expect(parseCli(["--remote", "--limit", "5"])).toMatchObject({
			apply: false,
			limit: 5,
			target: "--remote",
			database: null,
		});
		expect(parseCli(["--local", "--apply", "--database", "DB"])).toMatchObject({
			apply: true,
			database: "DB",
		});
		expect(() => parseCli(["--remote", "--limit", "0"])).toThrow();
	});
});
