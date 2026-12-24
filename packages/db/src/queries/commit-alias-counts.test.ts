import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { externalAgentAttributions } from "../schema/external-agent-identity";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import { createMigratedPostgres } from "../test/test-postgres";
import { CommitAliasCountLocationSchema } from "@tedix/api-contract/schemas/commit-alias-counts";
import {
	findStoredOldCommits,
	readCommitAliasCountPage,
	readPartitionCommitAliasCountPage,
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

it("pages commit attributions held in a D1 log partition", async () => {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const statement of tableDdl(externalAgentAttributions))
		sqlite.exec(statement);
	const partition = createDbClient(createD1Facade(sqlite));
	const row = (id: string, targetType: "commit" | "review") => ({
		id,
		organizationId: "org",
		sessionId: "session",
		principalId: "principal",
		targetType,
		targetId: id.repeat(40),
		role: "executor" as const,
		occurredAt: "2026-01-01T00:00:00Z",
	});
	await partition
		.insert(externalAgentAttributions)
		.values([row("a", "commit"), row("b", "review")]);
	expect(await readPartitionCommitAliasCountPage(partition, "")).toEqual([
		{
			id: "a",
			value: JSON.stringify({ targetId: "a".repeat(40) }),
			state: null,
			eligible: 1,
		},
		{
			id: "b",
			value: JSON.stringify({ targetId: "b".repeat(40) }),
			state: null,
			eligible: 0,
		},
	]);
	expect(await readPartitionCommitAliasCountPage(partition, "b")).toEqual([]);
});
