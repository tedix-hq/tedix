import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { learningInteractionEvents } from "../schema/learning-feedback";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	countAgentDecisionsRecordedSince,
	getActiveMemberUserIdForSubject,
	getAgentDecisionEvent,
	listAgentDecisionJournal,
	listAgentDecisionRecorders,
	listAgentDecisionsWithOutcome,
} from "./agent-decisions";

const organizationId = "example-org";
const otherOrg = "another-org";
const since = "2026-10-22T00:00:00.000Z";

async function seedOrganizations(db: DbClient) {
	await db
		.insert(coreTable(db, organizations))
		.values(
			[organizationId, otherOrg].map((id) => ({ id, name: id, slug: id })),
		);
}

function journalEvent(
	id: string,
	overrides: Partial<typeof learningInteractionEvents.$inferInsert> = {},
): typeof learningInteractionEvents.$inferInsert {
	const tenant = overrides.organizationId ?? organizationId;
	return {
		id,
		organizationId: tenant,
		actorType: "user",
		actorId: "person",
		clientEventId: id,
		eventKind: "decided",
		scopeKind: "organization",
		scopeId: tenant,
		surface: "agent_decision",
		threadId: "session",
		occurredAt: since,
		createdAt: "2026-10-22 12:00:00",
		...overrides,
	};
}

function outcome(id: string, targetId: string, tenant = organizationId) {
	return journalEvent(id, {
		organizationId: tenant,
		actorId: "reviewer",
		eventKind: "accepted",
		targetType: "agent_decision",
		targetId,
	});
}

describe("agent decisions", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await seedOrganizations(db);
	}, 30_000);

	beforeEach(async () => {
		await db.delete(coreTable(db, learningInteractionEvents));
	});

	afterAll(async () => {
		await close?.();
	});

	it.each(["Postgres", "D1"] as const)(
		"bounds journal scopes on %s",
		async (store) => {
			let journalDb = db;
			if (store === "D1") {
				const sqlite = createMigratedSqlite();
				onTestFinished(() => sqlite.close());
				journalDb = createDbClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
				await seedOrganizations(journalDb);
			}

			const events = coreTable(journalDb, learningInteractionEvents);
			const matching = { actorId: "person-59", threadId: "session-99" };
			await journalDb.insert(events).values([
				journalEvent("session-only", {
					threadId: "session-99",
					occurredAt: "2026-10-22T00:00:03.000Z",
				}),
				journalEvent("both", {
					...matching,
					occurredAt: "2026-10-22T00:00:02.000Z",
				}),
				journalEvent("actor-only", {
					actorId: "person-59",
					occurredAt: "2026-10-22T00:00:01.000Z",
				}),
				journalEvent("older", matching),
				journalEvent("other-person", {
					occurredAt: "2026-10-22T00:00:04.000Z",
				}),
			]);
			await journalDb.insert(events).values([
				journalEvent("foreign", {
					...matching,
					organizationId: otherOrg,
					occurredAt: "2026-10-22T00:00:04.000Z",
				}),
				outcome("outcome", "both"),
				outcome("foreign-outcome", "both", otherOrg),
			]);

			const rows = await listAgentDecisionJournal(journalDb, {
				organizationId,
				since,
				limit: 3,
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
				"both",
				"actor-only",
				"outcome",
			]);
		},
	);

	it("filters by decision class before applying the limit", async () => {
		await db.insert(coreTable(db, learningInteractionEvents)).values([
			journalEvent("newer", {
				occurredAt: "2026-10-22T00:00:01.000Z",
				metadata: { decisionClass: "lane.pause" },
			}),
			journalEvent("older", { metadata: { decisionClass: "fix.choice" } }),
		]);
		const rows = await listAgentDecisionJournal(db, {
			organizationId,
			since,
			limit: 1,
			decisionClass: "fix.choice",
		});
		expect(rows.map((row) => row.id)).toEqual(["older"]);
	});

	it("returns no decisions for an explicitly empty identity scope", async () => {
		await db
			.insert(coreTable(db, learningInteractionEvents))
			.values(journalEvent("private"));
		expect(
			await listAgentDecisionJournal(db, {
				organizationId,
				since,
				limit: 20,
				recordedBy: { actors: [], threadIds: [] },
			}),
		).toEqual([]);
	});

	it("reads persisted decisions for rate limits and review cards", async () => {
		await db.insert(coreTable(db, learningInteractionEvents)).values([
			journalEvent("old", {
				actorId: "old-recorder",
				createdAt: "2026-10-21 10:00:00",
			}),
			journalEvent("recent"),
			journalEvent("other-session", { threadId: "other-session" }),
			journalEvent("foreign", { organizationId: otherOrg }),
			outcome("local-outcome", "recent"),
			outcome("foreign-outcome", "old", otherOrg),
		]);

		expect(
			await countAgentDecisionsRecordedSince(db, {
				organizationId,
				agentSession: "session",
				since,
			}),
		).toBe(1);

		expect(
			await getAgentDecisionEvent(db, { organizationId, decisionId: "recent" }),
		).toMatchObject({ id: "recent", threadId: "session" });
		expect(
			await getAgentDecisionEvent(db, {
				organizationId: otherOrg,
				decisionId: "recent",
			}),
		).toBeNull();

		expect(
			await listAgentDecisionsWithOutcome(db, {
				organizationId,
				decisionIds: ["old", "recent"],
			}),
		).toEqual(new Set(["recent"]));

		const recorders = await listAgentDecisionRecorders(db, {
			since,
			limit: 10,
		});
		expect(
			recorders.toSorted((a, b) =>
				a.organizationId.localeCompare(b.organizationId),
			),
		).toEqual([
			{ organizationId: otherOrg, userId: "person" },
			{ organizationId, userId: "person" },
		]);
	});

	it("resolves both identity forms for active members only", async () => {
		await db.insert(coreTable(db, organizationMembers)).values([
			{
				id: "mem-1",
				organizationId,
				userId: "canonical-user-1",
				descopeUserId: "descope-sub-1",
				email: "one@example.test",
				status: "active",
			},
			{
				id: "mem-2",
				organizationId,
				userId: "canonical-user-2",
				descopeUserId: "descope-sub-2",
				email: "two@example.test",
				status: "deactivated",
			},
		]);
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId,
				subject: "descope-sub-1",
			}),
		).toBe("canonical-user-1");
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId,
				subject: "canonical-user-1",
			}),
		).toBe("canonical-user-1");
		expect(
			await getActiveMemberUserIdForSubject(db, {
				organizationId,
				subject: "descope-sub-2",
			}),
		).toBeNull();
	});
});
