import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { learningInteractionEvents } from "../schema/learning-feedback";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	countAgentDecisionsRecordedSince,
	getActiveMemberUserIdForSubject,
	getAgentDecisionEvent,
	listAgentDecisionJournal,
	listAgentDecisionRecorders,
	listAgentDecisionsWithOutcome,
} from "./agent-decisions";

describe.each(["d1", "postgres"] as const)("agent decisions (%s)", (store) => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		if (store === "d1") {
			const sqlite = createMigratedSqlite();
			db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
			close = () => sqlite.close();
		} else {
			const fixture = await createPGliteFacade();
			db = fixture.db;
			close = fixture.close;
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		}
		await db.insert(coreTable(db, organizations)).values([
			{ id: "example-org", name: "Example Org", slug: "example-org" },
			{ id: "another-org", name: "Another Org", slug: "another-org" },
		]);
	}, 30_000);

	beforeEach(async () => {
		await db.delete(coreTable(db, learningInteractionEvents));
		await db.delete(coreTable(db, organizationMembers));
	});

	afterAll(async () => {
		await close?.();
	});

	async function insertDecision(
		id: string,
		actorId: string,
		threadId: string,
		seconds: number,
		organizationId = "example-org",
		targetId: string | null = null,
		createdAt = "2026-10-22 12:00:00",
	) {
		await db.insert(coreTable(db, learningInteractionEvents)).values({
			id,
			organizationId,
			actorType: "user",
			actorId,
			clientEventId: id,
			eventKind: targetId ? "accepted" : "decided",
			scopeKind: "organization",
			scopeId: organizationId,
			surface: "agent_decision",
			threadId,
			occurredAt: new Date(
				Date.UTC(2026, 9, 22) + seconds * 1000,
			).toISOString(),
			issueKey: "review",
			targetType: targetId ? "agent_decision" : null,
			targetId,
			createdAt,
		});
	}

	it("keeps all identity scopes within D1 limits and merges the newest decisions once", async () => {
		const events = coreTable(db, learningInteractionEvents);
		const seedRows = Array.from({ length: 120 }, (_, index) => ({
			id: `d${index}`,
			organizationId: "example-org",
			actorType: "user" as const,
			actorId: `person-${index % 60}`,
			clientEventId: `d${index}`,
			eventKind: "decided" as const,
			scopeKind: "organization" as const,
			scopeId: "example-org",
			surface: "agent_decision" as const,
			threadId: `session-${index % 100}`,
			occurredAt: new Date(Date.UTC(2026, 9, 22) + index * 1000).toISOString(),
			issueKey: "review",
			targetType: null,
			targetId: null,
			createdAt: "2026-10-22 12:00:00",
		}));
		for (let offset = 0; offset < seedRows.length; offset += 5) {
			await db.insert(events).values(seedRows.slice(offset, offset + 5));
		}
		await insertDecision("session-only", "another-person", "session-99", 300);
		await insertDecision(
			"other-tenant",
			"person-59",
			"session-99",
			500,
			"another-org",
		);
		await insertDecision(
			"other-person",
			"another-person",
			"another-session",
			600,
		);
		await insertDecision(
			"outcome",
			"reviewer",
			"review-session",
			400,
			"example-org",
			"d119",
		);
		await insertDecision(
			"foreign-outcome",
			"reviewer",
			"review-session",
			400,
			"another-org",
			"d119",
		);
		const rows = await listAgentDecisionJournal(db, {
			organizationId: "example-org",
			since: "2026-10-21T00:00:00.000Z",
			limit: 20,
			issueKey: "review",
			recordedBy: {
				actors: Array.from({ length: 60 }, (_, index) => ({
					actorType: "user" as const,
					actorId: `person-${index}`,
				})),
				threadIds: Array.from(
					{ length: 100 },
					(_, index) => `session-${index}`,
				),
			},
		});
		expect(rows.map((row) => row.id)).toEqual([
			"session-only",
			...Array.from({ length: 19 }, (_, index) => `d${119 - index}`),
			"outcome",
		]);
	});

	it("filters by decision class before applying the limit", async () => {
		await db.insert(coreTable(db, learningInteractionEvents)).values(
			["a1", "a2", "a3", "b-old"].map((id, index) => ({
				id,
				organizationId: "example-org",
				actorType: "user" as const,
				actorId: "person",
				clientEventId: id,
				eventKind: "decided" as const,
				scopeKind: "organization" as const,
				scopeId: "example-org",
				surface: "agent_decision" as const,
				threadId: "session",
				occurredAt: new Date(
					Date.UTC(2026, 9, 22) - index * 1000,
				).toISOString(),
				metadata: {
					decisionClass: id === "b-old" ? "fix.choice" : "lane.pause",
				},
			})),
		);
		const rows = await listAgentDecisionJournal(db, {
			organizationId: "example-org",
			since: "2026-10-21T00:00:00.000Z",
			limit: 2,
			decisionClass: "fix.choice",
		});
		expect(rows.map((row) => row.id)).toEqual(["b-old"]);
	});

	it("returns no decisions for an explicitly empty identity scope", async () => {
		await insertDecision("private", "another-person", "another-session", 0);
		expect(
			await listAgentDecisionJournal(db, {
				organizationId: "example-org",
				since: "2026-10-21T00:00:00.000Z",
				limit: 20,
				recordedBy: { actors: [], threadIds: [] },
			}),
		).toEqual([]);
	});

	it("counts recorded decisions, fetches single events, lists outcomes, recorders, and active member subjects", async () => {
		await insertDecision(
			"d-old",
			"user-1",
			"sess-1",
			10,
			"example-org",
			null,
			"2026-10-21 10:00:00",
		);
		await insertDecision(
			"d-new",
			"user-1",
			"sess-1",
			20,
			"example-org",
			null,
			"2026-10-22 10:00:00",
		);
		await insertDecision(
			"d-other-org",
			"user-2",
			"sess-2",
			30,
			"another-org",
			null,
			"2026-10-22 11:00:00",
		);
		await insertDecision(
			"out-1",
			"reviewer",
			"sess-review",
			40,
			"example-org",
			"d-new",
			"2026-10-22 12:00:00",
		);

		expect(
			await countAgentDecisionsRecordedSince(db, {
				organizationId: "example-org",
				agentSession: "sess-1",
				since: "2026-10-22T00:00:00.000Z",
			}),
		).toBe(1);

		expect(
			(
				await getAgentDecisionEvent(db, {
					organizationId: "example-org",
					decisionId: "d-new",
				})
			)?.id,
		).toBe("d-new");
		expect(
			await getAgentDecisionEvent(db, {
				organizationId: "another-org",
				decisionId: "d-new",
			}),
		).toBeNull();

		const withOutcome = await listAgentDecisionsWithOutcome(db, {
			organizationId: "example-org",
			decisionIds: ["d-old", "d-new", "d-new"],
		});
		expect([...withOutcome]).toEqual(["d-new"]);
		expect(
			await listAgentDecisionsWithOutcome(db, {
				organizationId: "example-org",
				decisionIds: [],
			}),
		).toEqual(new Set());

		const recorders = await listAgentDecisionRecorders(db, {
			since: "2026-10-22T00:00:00.000Z",
			limit: 10,
		});
		expect(recorders.sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
			{ organizationId: "example-org", userId: "user-1" },
			{ organizationId: "another-org", userId: "user-2" },
		]);

		await db.insert(coreTable(db, organizationMembers)).values([
			{
				id: "mem-1",
				organizationId: "example-org",
				userId: "canonical-user-1",
				descopeUserId: "descope-sub-1",
				email: "one@example.test",
				status: "active",
			},
			{
				id: "mem-2",
				organizationId: "example-org",
				userId: "canonical-user-2",
				descopeUserId: "descope-sub-2",
				email: "two@example.test",
				status: "deactivated",
			},
		]);
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId: "example-org",
				subject: "descope-sub-1",
			}),
		).toBe("canonical-user-1");
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId: "example-org",
				subject: "canonical-user-1",
			}),
		).toBe("canonical-user-1");
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId: "example-org",
				subject: "descope-sub-2",
			}),
		).toBeNull();
	});
});
