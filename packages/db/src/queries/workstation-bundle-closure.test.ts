import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { closeTerminalLeaseBundles } from "@tedix/db/queries/workstation-readiness";

const NOW = "2026-08-05T12:00:00.000Z";
const LEASE_UPDATED = "2026-07-31T07:00:00.000Z";
const LEASE_ENDED = "2026-08-01T09:00:00.000Z";

async function seed(options: {
	leaseStatus: string;
	workstationStatus?: string;
	participantCount?: number;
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
		[options.workstationStatus ?? "ready", LEASE_UPDATED],
	);
	await engine.query(
		`INSERT INTO workstation_leases
		   (id, workstation_id, org_id, profile_id, status, created_at, updated_at, expires_at, released_at)
		 VALUES ('lease-1', 'ws-1', 'org-1', 'general', $1, '2026-07-30T00:00:00.000Z', $2, $3, $4)`,
		[
			options.leaseStatus,
			LEASE_UPDATED,
			options.expiresAt === undefined ? LEASE_ENDED : options.expiresAt,
			options.releasedAt ?? null,
		],
	);
	for (let index = 0; index < (options.participantCount ?? 1); index++) {
		const tediId = `tedi-${index}`;
		await engine.query(
			"INSERT INTO tedis (id, organization_id, name, slug) VALUES ($1, 'org-1', $1, $1)",
			[tediId],
		);
		await engine.query(
			`INSERT INTO workstation_participants
			   (id, lease_id, org_id, tedi_id, role, status, joined_at)
			 VALUES ($1, 'lease-1', 'org-1', $2, 'lead', 'active', $3)`,
			[`p-${index}`, tediId, LEASE_UPDATED],
		);
	}
	for (const [index, session] of (
		options.sessions ?? [{ status: "ready" }]
	).entries()) {
		await engine.query(
			`INSERT INTO workstation_sessions (id, lease_id, org_id, kind, adapter, status, started_at, ended_at)
			 VALUES ($1, 'lease-1', 'org-1', 'exec', 'sandbox', $2, $3, $4)`,
			[`s-${index}`, session.status, LEASE_UPDATED, session.endedAt ?? null],
		);
	}
	return fixture;
}

type Engine = Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
const rows = async (engine: Engine, query: string) =>
	(await engine.query<Record<string, unknown>>(query)).rows;

describe("closeTerminalLeaseBundles", () => {
	it("closes an expired bundle once and keeps the recorded session end", async () => {
		const recordedEnd = "2026-07-31T08:00:00.000Z";
		const { db, engine } = await seed({
			leaseStatus: "expired",
			participantCount: 2,
			sessions: [
				{ status: "ready" },
				{ status: "blocked", endedAt: recordedEnd },
			],
		});

		const closed = await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(closed).toMatchObject([
			{ participants: 2, sessions: 2, workstationArchived: true },
		]);
		expect(
			await rows(
				engine,
				"SELECT status, left_at FROM workstation_participants",
			),
		).toEqual([
			{ status: "left", left_at: LEASE_ENDED },
			{ status: "left", left_at: LEASE_ENDED },
		]);
		expect(
			await rows(
				engine,
				"SELECT status, ended_at FROM workstation_sessions ORDER BY id",
			),
		).toEqual([
			{ status: "archived", ended_at: LEASE_ENDED },
			{ status: "archived", ended_at: recordedEnd },
		]);
		expect(await rows(engine, "SELECT status FROM workstations")).toEqual([
			{ status: "archived" },
		]);

		expect(
			await closeTerminalLeaseBundles(db, { limit: 10, now: NOW }),
		).toEqual([]);
	});

	it("finishes a partially closed release using the actual release time", async () => {
		const releasedAt = "2026-08-02T15:30:00.000Z";
		const { db, engine } = await seed({
			leaseStatus: "released",
			releasedAt,
			workstationStatus: "archived",
		});

		const closed = await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(closed).toMatchObject([{ workstationArchived: false }]);
		expect(
			await rows(engine, "SELECT status, ended_at FROM workstation_sessions"),
		).toEqual([{ status: "archived", ended_at: releasedAt }]);
		expect(
			await rows(
				engine,
				"SELECT status, left_at FROM workstation_participants",
			),
		).toEqual([{ status: "left", left_at: releasedAt }]);
	});

	it("leaves a live bundle open even when its expiry time has passed", async () => {
		const { db, engine } = await seed({ leaseStatus: "active" });

		expect(
			await closeTerminalLeaseBundles(db, { limit: 10, now: NOW }),
		).toEqual([]);
		expect(
			await rows(engine, "SELECT status FROM workstation_participants"),
		).toEqual([{ status: "active" }]);
		expect(
			await rows(engine, "SELECT status FROM workstation_sessions"),
		).toEqual([{ status: "ready" }]);
		expect(await rows(engine, "SELECT status FROM workstations")).toEqual([
			{ status: "ready" },
		]);
	});

	it("uses the last lease update for a terminal lease missing both end timestamps", async () => {
		const { db, engine } = await seed({
			expiresAt: null,
			leaseStatus: "expired",
		});

		await closeTerminalLeaseBundles(db, { limit: 10, now: NOW });

		expect(
			await rows(engine, "SELECT ended_at FROM workstation_sessions"),
		).toEqual([{ ended_at: LEASE_UPDATED }]);
	});
});
