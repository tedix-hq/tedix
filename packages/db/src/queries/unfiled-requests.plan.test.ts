import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import {
	agentSessionRequests as pgAgentSessionRequests,
	learningInteractionEvents as pgLearningInteractionEvents,
	organizations as pgOrganizations,
} from "../schema-pg/core";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { pgTableDdl } from "../test/pg-schema-ddl";
import {
	countUnfiledRequests,
	hasUnfiledRequests,
	listUnfiledRequests,
} from "./request-filings/unfiled";

const ORG = "org-example";
const OWNER = "ada";
const NOW = "2026-11-04T20:00:00.000Z";
const LATER = "2026-11-04T21:00:00.000Z";

type Row = readonly unknown[];

function request(
	id: string,
	org: string,
	owner: string,
	projectId: string | null,
	status: string,
	sourceAt: string,
	updatedAt = NOW,
): Row {
	return [
		...[id, org, owner, "claude-code", "session", projectId, "request"],
		...[id, status, sourceAt, id, sourceAt, sourceAt, updatedAt],
	];
}

function filingEvent(
	id: string,
	owner: string,
	requestId: string,
	pending: boolean,
	occurredAt: string,
): Row {
	const metadata = JSON.stringify({ ledgerOwnerId: owner, pending });
	return [
		...[id, ORG, "service", id, "edited", "personal", owner],
		...["request_filing", `request-filing:${requestId}`, metadata],
		...[occurredAt, NOW],
	];
}

const REQUEST_COLUMNS =
	"id, organization_id, user_id, harness, session_key, project_id, kind, text, status, source_at, source_key, status_changed_at, created_at, updated_at";
const EVENT_COLUMNS =
	"id, organization_id, actor_type, client_event_id, event_kind, scope_kind, scope_id, surface, issue_key, metadata, occurred_at, created_at";

// The owner's closed, filed and non-pending history dwarfs the open queue.
const history = Array.from({ length: 3000 }, (_, i) => {
	const at = `2026-10-${String(1 + (i % 28)).padStart(2, "0")}T10:00:${String(i % 60).padStart(2, "0")}.000Z`;
	const [projectId, status] =
		i % 3 === 0
			? [null, "done"]
			: [`project-a`, i % 3 === 1 ? "cancelled" : "open"];
	return request(`closed-${i}`, ORG, OWNER, projectId, status, at, at);
});
const REQUESTS: Row[] = [
	...history,
	request("open-new", ORG, OWNER, null, "open", "2026-11-03T10:00:00.000Z"),
	request(
		"open-old",
		ORG,
		OWNER,
		null,
		"in_progress",
		"2026-11-01T10:00:00.000Z",
	),
	request(
		"waiting",
		ORG,
		OWNER,
		null,
		"waiting_on_user",
		"2026-11-02T10:00:00.000Z",
	),
	request("proposed", ORG, OWNER, null, "open", "2026-11-02T12:00:00.000Z"),
	request("reproposed", ORG, OWNER, null, "open", "2026-11-02T11:00:00.000Z"),
	request("filed", ORG, OWNER, "project-a", "open", "2026-11-03T11:00:00.000Z"),
	request("done", ORG, OWNER, null, "done", "2026-11-03T12:00:00.000Z"),
	request(
		"foreign-owner",
		ORG,
		"grace",
		null,
		"open",
		"2026-11-03T13:00:00.000Z",
	),
	request(
		"foreign-tenant",
		"org-other",
		OWNER,
		null,
		"open",
		"2026-11-03T14:00:00.000Z",
	),
];
const EVENTS: Row[] = [
	...Array.from({ length: 2000 }, (_, i) =>
		filingEvent(`history-${i}`, OWNER, `closed-${i}`, false, LATER),
	),
	// A pending proposal after the row's last update hides it from the queue;
	// one from before the update does not, nor does another owner's.
	filingEvent("pending-proposed", OWNER, "proposed", true, LATER),
	filingEvent(
		"pending-stale",
		OWNER,
		"reproposed",
		true,
		"2026-11-04T19:00:00.000Z",
	),
	filingEvent("pending-other-owner", "grace", "open-new", true, LATER),
];

async function seedSqlite() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	for (const [table, columns, rows] of [
		["agent_session_requests", REQUEST_COLUMNS, REQUESTS],
		["learning_interaction_events", EVENT_COLUMNS, EVENTS],
	] as const) {
		const insert = sqlite.prepare(
			`INSERT INTO ${table} (${columns}) VALUES (${rows[0]!.map(() => "?").join(", ")})`,
		);
		for (const row of rows) insert.run(...(row as never[]));
	}
	return {
		db: createDbQueryClient(createD1Facade(sqlite)),
		exec: async (sql: string, params: unknown[] = []) => {
			sqlite.prepare(sql.replace(/\$\d+/g, "?")).run(...(params as never[]));
		},
		close: async () => sqlite.close(),
	};
}

async function seedPostgres() {
	const { db, engine, close } = await createPGliteFacade();
	await engine.exec(`CREATE TABLE "tedis" ("id" text PRIMARY KEY NOT NULL);`);
	for (const table of [
		pgOrganizations,
		pgAgentSessionRequests,
		pgLearningInteractionEvents,
	]) {
		for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
	}
	await engine.query(
		`INSERT INTO organizations (id, name, slug, created_at, updated_at) VALUES ($1, 'Example', 'example', $3, $3), ($2, 'Other', 'other', $3, $3)`,
		[ORG, "org-other", NOW],
	);
	for (const [table, columns, rows] of [
		["agent_session_requests", REQUEST_COLUMNS, REQUESTS],
		["learning_interaction_events", EVENT_COLUMNS, EVENTS],
	] as const) {
		// One literal multi-row statement: a bound bulk insert is far slower in PGlite.
		const values = rows.map(
			(row) =>
				`(${row.map((value) => (value === null ? "NULL" : `'${value}'`)).join(", ")})`,
		);
		await engine.exec(
			`INSERT INTO ${table} (${columns}) VALUES ${values.join(", ")}`,
		);
	}
	await engine.exec(
		`ANALYZE agent_session_requests; ANALYZE learning_interaction_events;`,
	);
	return {
		db,
		exec: async (sql: string, params: unknown[] = []) => {
			await engine.query(sql, params);
		},
		close,
	};
}

for (const [store, seed] of [
	["D1", seedSqlite],
	["Postgres", seedPostgres],
] as const) {
	it(`lists, counts and probes an owner's unfiled requests on ${store}`, async () => {
		const { db, exec, close } = await seed();
		const owner = { organizationId: ORG, userId: OWNER };
		try {
			const listed = await listUnfiledRequests(db, owner);
			expect(listed.map((row) => row.id)).toEqual([
				"open-new",
				"reproposed",
				"waiting",
				"open-old",
			]);
			// The count does not apply the pending-filing fence.
			await expect(countUnfiledRequests(db, owner)).resolves.toBe(5);
			await expect(hasUnfiledRequests(db, owner)).resolves.toBe(true);

			// Ownership isolation across user and organization boundaries.
			for (const [organizationId, userId, expected] of [
				[ORG, "nobody", false],
				["org-none", OWNER, false],
				[ORG, "grace", true],
				["org-other", OWNER, true],
			] as const) {
				await expect(
					hasUnfiledRequests(db, { organizationId, userId }),
				).resolves.toBe(expected);
			}

			// Another owner's pending ledger entry does not hide the owner's row.
			await exec(
				`DELETE FROM agent_session_requests WHERE id IN ('open-old', 'waiting', 'reproposed')`,
			);
			await expect(hasUnfiledRequests(db, owner)).resolves.toBe(true);

			// Only 'proposed' remains, behind a current pending entry.
			await exec(`DELETE FROM agent_session_requests WHERE id = 'open-new'`);
			await expect(hasUnfiledRequests(db, owner)).resolves.toBe(false);

			// Updating the row past the pending entry makes it eligible again.
			await exec(
				`UPDATE agent_session_requests SET updated_at = $1 WHERE id = $2`,
				["2026-11-04T22:00:00.000Z", "proposed"],
			);
			await expect(hasUnfiledRequests(db, owner)).resolves.toBe(true);
		} finally {
			await close();
		}
	});
}
