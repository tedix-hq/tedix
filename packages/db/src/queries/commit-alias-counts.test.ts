import { expect, it } from "vite-plus/test";
import { CommitAliasCountLocationSchema } from "@tedix/api-contract/schemas/commit-alias-counts";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	findStoredOldCommits,
	readCommitAliasCountPage,
} from "./commit-alias-counts";

it("executes every count projection against the real schemas and matches only old aliases in the requested repository", async () => {
	const sqlite = createMigratedSqlite();
	const db = createDbQueryClient(createD1Facade(sqlite));
	for (const location of CommitAliasCountLocationSchema.options)
		expect(await readCommitAliasCountPage(db, location, "")).toEqual([]);
	const insert = sqlite.prepare(
		"INSERT INTO git_commit_aliases(old_sha,new_sha,repository,created_at) VALUES (?,?,?,'2026-01-01T00:00:00Z')",
	);
	insert.run("a".repeat(40), "b".repeat(40), "example/project");
	insert.run("a".repeat(39) + "c", "d".repeat(40), "example/project");
	insert.run("e".repeat(40), "f".repeat(40), "example/other");
	expect(
		await findStoredOldCommits(
			db,
			"example/project",
			["a".repeat(7), "b".repeat(7), "e".repeat(7)],
			true,
		),
	).toEqual([{ sha: "a".repeat(7) }]);
	expect(
		await findStoredOldCommits(db, "example/project", ["a".repeat(7)], false),
	).toEqual([]);
});
