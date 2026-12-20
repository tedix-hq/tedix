import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { CommitAliasCountLocationSchema } from "@tedix/api-contract/schemas/commit-alias-counts";
import {
	findStoredOldCommits,
	readCommitAliasCountPage,
} from "./commit-alias-counts";

it("executes every count projection against the real schemas and matches only old aliases in the requested repository", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	for (const location of CommitAliasCountLocationSchema.options)
		expect(await readCommitAliasCountPage(db, location, "")).toEqual([]);
	const insert = (...params: string[]) =>
		engine.query(
			"INSERT INTO git_commit_aliases(old_sha,new_sha,repository,created_at) VALUES ($1,$2,$3,'2026-01-01T00:00:00Z')",
			params,
		);
	await insert("a".repeat(40), "b".repeat(40), "example/project");
	await insert("a".repeat(39) + "c", "d".repeat(40), "example/project");
	await insert("e".repeat(40), "f".repeat(40), "example/other");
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
