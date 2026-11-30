import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "./runner-policy";

it("keeps runner policy revisions per organization and fences a stale edit", async () => {
	const { db, engine, close } = await createPGliteFacade();
	try {
		await engine.exec(
			"CREATE TABLE organizations (id text PRIMARY KEY); INSERT INTO organizations VALUES ('first'), ('second');",
		);
		await engine.exec(
			readFileSync(
				new URL(
					"../../drizzle-pg/20261130122302_runner_policy/migration.sql",
					import.meta.url,
				),
				"utf8",
			),
		);
		const updatedAt = "2026-11-30T12:20:00.000Z";
		const save = (
			organizationId: string,
			expectedRevision: number,
			updatedBy: string,
			explorationShare: number,
		) =>
			appendRunnerPolicyRevision(db, {
				organizationId,
				expectedRevision,
				updatedAt,
				updatedBy,
				policy: {
					routing: {
						version: 1,
						nearLimitPercent: 10,
						signalMaxAgeMs: 300_000,
						explorationShare,
						rules: [
							{ name: "default", tags: [], risks: [], sizes: [], routes: [] },
						],
					},
					runners: ["codex"],
				},
			});
		await save("first", 0, "first-owner", 0.1);
		await save("second", 0, "second-owner", 0.4);
		expect(await save("first", 1, "first-owner", 0.2)).toMatchObject({
			revision: 2,
			updatedAt,
			updatedBy: "first-owner",
		});
		expect(await save("first", 1, "stale-editor", 0.3)).toBeUndefined();
		expect(
			(await listRunnerPolicyRevisions(db, "first", 20)).map(
				({ revision, policy }) => [revision, policy.routing.explorationShare],
			),
		).toEqual([
			[2, 0.2],
			[1, 0.1],
		]);
		expect(await listRunnerPolicyRevisions(db, "second", 20)).toMatchObject([
			{
				revision: 1,
				updatedBy: "second-owner",
				policy: { routing: { explorationShare: 0.4 } },
			},
		]);
	} finally {
		await close();
	}
});
