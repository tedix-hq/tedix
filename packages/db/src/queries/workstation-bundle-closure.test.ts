import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { closeTerminalLeaseBundles } from "@tedix/db/queries/workstation-readiness";

const NOW = "2026-08-05T12:00:00.000Z";
const LEASE_ENDED = "2026-08-01T09:00:00.000Z";

async function seed(options: {
	leaseStatus: string;
	workstationStatus?: string;
	participantStatuses?: string[];
	sessions?: { status: string; endedAt?: string }[];
	expiresAt?: string | null;
	releasedAt?: string | null;
}) {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	const { engine } = fixture;
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example')",
	);
	await engine.query(
		`INSERT INTO workstations (id, org_id, profile_id, status, created_at, updated_at)
		 VALUES ('ws-1', 'org-1', 'general', $1, $2, $2)`,
		[options.workstationStatus ?? "ready", LEASE_ENDED],
	);
	await engine.query(
		`INSERT INTO workstation_leases
		   (id, workstation_id, org_id, profile_id, status, created_at, updated_at, expires_at, released_at)
		 VALUES ('lease-1', 'ws-1', 'org-1', 'general', $1, '2026-07-30T00:00:00.000Z', $2, $3, $4)`,
		[
			options.leaseStatus,
			LEASE_ENDED,
			options.expiresAt === undefined ? LEASE_ENDED : options.expiresAt,
			options.releasedAt ?? null,
		],
	);
	for (const [index, status] of (
		options.participantStatuses ?? ["active"]
	).entries()) {
		const tediId = `tedi-${index}`;
		await engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, 'org-1', $1, $1)",
			[tediId],
		);
		await engine.query(
			`INSERT INTO workstation_participants
			   (id, lease_id, org_id, tedi_id, role, status, joined_at)
			 VALUES ($1, 'lease-1', 'org-1', $2, 'lead', $3, $4)`,
			[`p-${index}`, tediId, status, LEASE_ENDED],
		);
	}
	for (const [index, session] of (
		options.sessions ?? [{ status: "ready" }]
	).entries()) {
		await engine.query(
			`INSERT INTO workstation_sessions (id, lease_id, org_id, kind, adapter, status, started_at, ended_at)
			 VALUES ($1, 'lease-1', 'org-1', 'exec', 'sandbox', $2, $3, $4)`,
			[`s-${index}`, session.status, LEASE_ENDED, session.endedAt ?? null],
		);
	}
	return fixture;
}

type Engine = Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
const rows = async (engine: Engine, query: string) =>
	(await engine.query<Record<string, unknown>>(query)).rows;

describe("closeTerminalLeaseBundles", () => {
	it("closes participants, sessions, and the workstation of an expired lease", async () => {
		// The production shape the reaper left behind: the lease reached a
		// terminal state and every child it owned stayed open.
		const { db, engine } = await seed({
			leaseStatus: "expired",
			participantStatuses: ["active", "active"],
			sessions: [{ status: "ready" }, { status: "blocked" }],
		});

		const closed = await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			leaseId: "lease-1",
			participants: 2,
			sessions: 2,
			workstationArchived: true,
		});
		expect(
			(await rows(engine, "SELECT status FROM workstation_participants")).every(
				(row) => row.status === "left",
			),
		).toBe(true);
		expect(
			(await rows(engine, "SELECT status FROM workstation_sessions")).every(
				(row) => row.status === "archived",
			),
		).toBe(true);
		expect(
			(await rows(engine, "SELECT status FROM workstations"))[0]?.status,
		).toBe("archived");
	});

	it("stamps the LEASE's terminal time, not the time the sweep happened to run", async () => {
		// Dating a session that stopped days ago to today would inflate every
		// duration derived from it — the wall-clock mistake that already made
		// container cost unusable once.
		const { db, engine } = await seed({ leaseStatus: "expired" });

		await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(
			(await rows(engine, "SELECT ended_at FROM workstation_sessions"))[0],
		).toEqual({ ended_at: LEASE_ENDED });
		expect(
			(await rows(engine, "SELECT left_at FROM workstation_participants"))[0],
		).toEqual({ left_at: LEASE_ENDED });
	});

	it("prefers released_at over expires_at when a lease was released properly", async () => {
		const releasedAt = "2026-08-02T15:30:00.000Z";
		const { db, engine } = await seed({ leaseStatus: "released", releasedAt });

		await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(
			(await rows(engine, "SELECT ended_at FROM workstation_sessions"))[0],
		).toEqual({ ended_at: releasedAt });
	});

	it("keeps an end time a session already recorded", async () => {
		const realEnd = "2026-07-31T08:00:00.000Z";
		const { db, engine } = await seed({
			leaseStatus: "expired",
			sessions: [{ endedAt: realEnd, status: "ready" }],
		});

		await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(
			(await rows(engine, "SELECT ended_at FROM workstation_sessions"))[0],
		).toEqual({ ended_at: realEnd });
	});

	it("never touches a lease that is still live", async () => {
		// A running workstation's participants and sessions are legitimately
		// open. Closing them would evict an active coding session.
		const { db, engine } = await seed({ leaseStatus: "active" });

		const closed = await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(closed).toEqual([]);
		expect(
			(await rows(engine, "SELECT status FROM workstation_participants"))[0],
		).toEqual({ status: "active" });
		expect((await rows(engine, "SELECT status FROM workstations"))[0]).toEqual({
			status: "ready",
		});
	});

	it("is a no-op once the bundle is already closed", async () => {
		// Re-running must not re-report work or move an end time. The sweep runs
		// every 15 minutes against a table where most bundles are settled.
		const { db } = await seed({
			leaseStatus: "released",
			participantStatuses: ["left"],
			releasedAt: LEASE_ENDED,
			sessions: [{ endedAt: LEASE_ENDED, status: "archived" }],
			workstationStatus: "archived",
		});

		expect(
			await closeTerminalLeaseBundles(db, { limit: 10, now: NOW }),
		).toEqual([]);
	});

	it("still closes children when only the workstation is already archived", async () => {
		// Partial closure is the state a half-finished release leaves. The sweep
		// has to converge from it, not skip it because one predicate is clean.
		const { db, engine } = await seed({
			leaseStatus: "expired",
			workstationStatus: "archived",
		});

		const closed = await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(closed[0]).toMatchObject({
			participants: 1,
			sessions: 1,
			workstationArchived: false,
		});
		expect(
			(await rows(engine, "SELECT status FROM workstation_sessions"))[0],
		).toEqual({
			status: "archived",
		});
	});

	it("falls back to updated_at when a terminal lease carries neither timestamp", async () => {
		const { db, engine } = await seed({
			expiresAt: null,
			leaseStatus: "expired",
		});

		await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(
			(await rows(engine, "SELECT ended_at FROM workstation_sessions"))[0],
		).toEqual({ ended_at: LEASE_ENDED });
	});
});
