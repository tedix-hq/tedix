import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { connectionInstances } from "../schema-pg/tables/connections";
import {
	principalIdentities,
	userConfigs,
} from "../schema-pg/tables/organizations";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { createTestPostgres } from "../test/test-postgres";
import {
	readAccountMarks,
	recordAccountMarks,
} from "./connection-account-marks";
import {
	type PersonalAccountOutcome,
	createPersonalConnections,
	listPeopleDueForAccountCheck,
	readPersonalAccountOutcomes,
	readPersonalConnections,
	recordPersonalAccountChecks,
	updatePersonalConnections,
} from "./personal-connection-records";

it("keeps one person's unnamed sign-ins without a partial first record", async () => {
	const { db, engine, close } = await createTestPostgres();
	try {
		for (const ddl of pgTableDdl(userConfigs)) await engine.exec(ddl);
		// A connect before the first list must not hide the other accounts.
		await updatePersonalConnections(db, "user-1", { connected: ["notion"] });
		expect(await readPersonalConnections(db, "user-1")).toBeNull();

		await createPersonalConnections(db, "user-1", ["github"]);
		await createPersonalConnections(db, "user-2", ["github"]);
		await updatePersonalConnections(db, "user-1", {
			connected: ["notion", "org-1:search"],
			disconnected: ["github"],
		});
		// A slow first list cannot replace the newer record.
		await createPersonalConnections(db, "user-1", ["github"]);
		expect(await readPersonalConnections(db, "user-1")).toEqual(
			new Set(["notion", "org-1:search"]),
		);
		expect(await readPersonalConnections(db, "user-2")).toEqual(
			new Set(["github"]),
		);
	} finally {
		await close();
	}
});

it("keeps each account's last problem until a check or a reconnect clears it", async () => {
	const { db, engine, close } = await createTestPostgres();
	try {
		await engine.exec(
			"CREATE TABLE organizations (id text PRIMARY KEY); INSERT INTO organizations SELECT 'org-' || n FROM generate_series(1, 5) n",
		);
		for (const table of [
			userConfigs,
			organizationMembers,
			principalIdentities,
			connectionInstances,
		])
			for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
		const problems = async (userId: string) =>
			Object.fromEntries(
				(await readPersonalAccountOutcomes(db, userId)).problems,
			);
		await recordPersonalAccountChecks(db, "user-1", new Map([["a", null]]));
		expect(await db.select().from(userConfigs)).toEqual([]);

		await recordPersonalAccountChecks(
			db,
			"user-1",
			new Map([
				["github", "expired"],
				["work-account", "missing"],
				["notion", null],
			]),
		);
		// An account nobody could check keeps its state; others are independent.
		await recordPersonalAccountChecks(
			db,
			"user-1",
			new Map([
				["work-account", null],
				["notion", "expired"],
			]),
		);
		expect(await problems("user-1")).toEqual({
			github: "expired",
			notion: "expired",
		});
		await updatePersonalConnections(db, "user-1", { connected: ["github"] });
		expect(await problems("user-1")).toEqual({ notion: "expired" });
		expect(await problems("user-2")).toEqual({});

		// An unnamed sign-in is missing, or a named account's, never both.
		const unnamed = async () => {
			const { problems, sharedWith } = await readPersonalAccountOutcomes(
				db,
				"user-1",
			);
			return [problems.get("gmail"), sharedWith.get("gmail")];
		};
		const found = (outcome: PersonalAccountOutcome) =>
			recordPersonalAccountChecks(db, "user-1", new Map([["gmail", outcome]]));
		await found("missing");
		expect(await unnamed()).toEqual(["missing", undefined]);
		await found({ namedAccountId: "work-account" });
		expect(await unnamed()).toEqual([undefined, "work-account"]);
		await updatePersonalConnections(db, "user-1", { connected: ["gmail"] });
		expect(await unnamed()).toEqual([undefined, undefined]);

		for (const [id, userId, status] of [
			["1", "user-1", "active"],
			["2", "user-1", "active"],
			["3", "user-2", "active"],
			["4", "user-3", "active"],
			["5", "pending:5", "invited"],
		] as const)
			await db.insert(organizationMembers).values({
				id,
				organizationId: `org-${id}`,
				userId: userId,
				email: `${id}@example.com`,
				status,
			});
		const due = async (dueAt: string) =>
			(await listPeopleDueForAccountCheck(db, dueAt, 10)).map((person) => [
				person.userId,
				person.unchecked,
			]);
		expect(await due("2026-01-02")).toEqual([
			["user-1", null],
			["user-2", null],
			["user-3", null],
		]);
		const complete = (userId: string, hour: string, unchecked: string[] = []) =>
			recordPersonalAccountChecks(db, userId, new Map(), {
				checkedAt: `2026-01-01T${hour}`,
				unchecked,
			});
		await complete("user-1", "06");
		await complete("user-2", "05");
		// A provider that gave no answer is asked again, account or not.
		await complete("user-3", "04", ["slack"]);
		expect(await due("2026-01-01T05")).toEqual([["user-3", ["slack"]]]);
		await complete("user-3", "04");
		expect(await problems("user-1")).toEqual({ notion: "expired" });
		await createPersonalConnections(db, "user-2", ["github"]);
		// user-3 has no account left to check.
		expect(await due("2026-01-02")).toEqual([
			["user-2", []],
			["user-1", []],
		]);
		expect(await due("2026-01-01T05")).toEqual([]);
	} finally {
		await close();
	}
});

it("saves a missing permission apart from the problems that stop an account", async () => {
	const { db, engine, close } = await createTestPostgres();
	try {
		await engine.exec(
			"CREATE TABLE organizations (id text PRIMARY KEY, metadata jsonb); INSERT INTO organizations VALUES ('org-1', '{\"kept\": true}'), ('org-2', NULL)",
		);
		for (const ddl of pgTableDdl(userConfigs)) await engine.exec(ddl);
		const person = { userId: "user-1" };
		await recordAccountMarks(db, "limited", person, new Map([["docs", null]]));
		expect(await db.select().from(userConfigs)).toEqual([]);

		await recordAccountMarks(
			db,
			"limited",
			person,
			new Map([
				["docs", true],
				["gmail", true],
			]),
		);
		await recordAccountMarks(db, "limited", person, new Map([["gmail", null]]));
		expect(await readAccountMarks(db, "limited", person)).toEqual(
			new Map([["docs", true]]),
		);
		expect(
			(await readPersonalAccountOutcomes(db, "user-1")).problems.size,
		).toBe(0);

		const organization = { organizationId: "org-1" };
		await recordAccountMarks(
			db,
			"limited",
			organization,
			new Map([["docs", true]]),
		);
		const stored = async (id = "org-1") =>
			(
				await db
					.select({ metadata: organizations.metadata })
					.from(organizations)
					.where(eq(organizations.id, id))
			)[0]?.metadata;
		expect(await stored()).toEqual({
			kept: true,
			limitedConnections: { docs: true },
		});
		await recordAccountMarks(
			db,
			"limited",
			organization,
			new Map([["docs", null]]),
		);
		expect(await stored()).toEqual({ kept: true, limitedConnections: {} });
		// An organization without any metadata yet.
		await recordAccountMarks(
			db,
			"limited",
			{ organizationId: "org-2" },
			new Map([["docs", true]]),
		);
		expect(await stored("org-2")).toEqual({
			limitedConnections: { docs: true },
		});
	} finally {
		await close();
	}
});
