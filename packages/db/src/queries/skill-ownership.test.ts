import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { listInFlightSkillRuns, moveSkillToTedi } from "./skill-ownership";

const ORG = "org-1";
const SKILL = "skill-1";

describe("skill ownership transfer", () => {
	let engine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
	let db: DbClient;

	beforeEach(async () => {
		const fixture = await createMigratedPostgres();
		onTestFinished(fixture.close);
		({ engine, db } = fixture);
		await engine.exec(`
			INSERT INTO organizations (id, name, slug)
			VALUES ('${ORG}', 'Example', 'example'), ('org-2', 'Other', 'other');
			INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-a', '${ORG}', 'A', 'a'), ('tedi-b', '${ORG}', 'B', 'b');
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content, updated_at)
			VALUES ('${SKILL}', '${ORG}', 'tedi-a', 'Account watcher', '', '2026-10-01T00:00:00.000Z');
			INSERT INTO skill_schedules (
				id, organization_id, skill_id, tedi_id, cron, params, enabled,
				next_fire_at, last_fire_at, last_run_id
			) VALUES (
				'schedule-1', '${ORG}', '${SKILL}', 'tedi-a', '0 7 * * *',
				'{"mode":"daily"}', true, '2026-10-26T07:00:00.000Z',
				'2026-10-25T07:00:00.000Z', 'run-old'
			);
		`);
	});

	const move = (fromTediId: string | null, toTediId: string) =>
		moveSkillToTedi(db, {
			organizationId: ORG,
			skillId: SKILL,
			fromTediId,
			toTediId,
			audit: {
				actorId: "user-1",
				actorType: "user",
				action: "skill.owner_moved",
				metadata: { fromTediId, toTediId },
			},
			now: new Date("2026-10-25T21:00:00.000Z"),
		});

	const owner = async () => {
		const {
			rows: [skill],
		} = await engine.query<{ tedi_id: string | null }>(
			"SELECT tedi_id FROM skill_entries WHERE id = $1",
			[SKILL],
		);
		return skill?.tedi_id;
	};

	const auditEvents = async () =>
		(await engine.query<{ metadata: unknown }>("SELECT * FROM audit_events"))
			.rows;

	it("moves the owner and the schedule together and keeps the schedule's timing", async () => {
		const result = await move("tedi-a", "tedi-b");

		expect(result.moved).toBe(true);
		expect(await owner()).toBe("tedi-b");
		expect(result.schedule).toMatchObject({
			id: "schedule-1",
			tediId: "tedi-b",
			cron: "0 7 * * *",
			params: { mode: "daily" },
			enabled: true,
			nextFireAt: "2026-10-26T07:00:00.000Z",
			lastFireAt: "2026-10-25T07:00:00.000Z",
			lastRunId: "run-old",
		});
		const audit = await auditEvents();
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			id: result.auditEventId,
			organization_id: ORG,
			actor_id: "user-1",
			action: "skill.owner_moved",
			resource_type: "skill",
			resource_id: SKILL,
			timestamp: new Date("2026-10-25T21:00:00.000Z"),
		});
		expect(audit[0]!.metadata).toEqual({
			fromTediId: "tedi-a",
			toTediId: "tedi-b",
		});
	});

	it("writes nothing when the owner changed after the caller read it", async () => {
		const result = await move("tedi-other", "tedi-b");

		expect(result).toMatchObject({ moved: false, auditEventId: null });
		expect(await owner()).toBe("tedi-a");
		expect(result.schedule?.tediId).toBe("tedi-a");
		expect(await auditEvents()).toHaveLength(0);
	});

	it("moves back with the same call (rollback)", async () => {
		await move("tedi-a", "tedi-b");
		const back = await moveSkillToTedi(db, {
			organizationId: ORG,
			skillId: SKILL,
			fromTediId: "tedi-b",
			toTediId: "tedi-a",
			audit: {
				actorId: "user-1",
				actorType: "user",
				action: "skill.owner_moved",
				metadata: { fromTediId: "tedi-b", toTediId: "tedi-a" },
			},
			now: new Date("2026-10-25T21:05:00.000Z"),
		});

		expect(back.moved).toBe(true);
		expect(await owner()).toBe("tedi-a");
		expect(back.schedule?.tediId).toBe("tedi-a");
		expect(await auditEvents()).toHaveLength(2);
	});

	it("attaches an owner to an ownerless skill", async () => {
		await engine.exec(`UPDATE skill_entries SET tedi_id = NULL`);
		const result = await move(null, "tedi-b");
		expect(result.moved).toBe(true);
		expect(await owner()).toBe("tedi-b");
	});

	it("never touches another organization's rows", async () => {
		const result = await moveSkillToTedi(db, {
			organizationId: "org-2",
			skillId: SKILL,
			fromTediId: "tedi-a",
			toTediId: "tedi-b",
			audit: {
				actorId: "user-1",
				actorType: "user",
				action: "skill.owner_moved",
				metadata: {},
			},
		});
		expect(result).toMatchObject({ moved: false, schedule: null });
		expect(await owner()).toBe("tedi-a");
	});

	it("lists only the skill's queued, running and paused runs", async () => {
		await engine.exec(`
			INSERT INTO skill_entries (id, organization_id, title, content)
			VALUES ('skill-2', '${ORG}', 'Other skill', '');
			INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, started_at) VALUES
				('r1', '${ORG}', '${SKILL}', 'tedi-a', 'wf-1', 'production', 'running', '2026-10-25T07:00:00Z'),
				('r2', '${ORG}', '${SKILL}', 'tedi-a', 'wf-2', 'production', 'completed', '2026-10-24T07:00:00Z'),
				('r3', '${ORG}', '${SKILL}', 'tedi-a', 'wf-3', 'production', 'paused', '2026-10-23T07:00:00Z'),
				('r4', '${ORG}', 'skill-2', 'tedi-a', 'wf-4', 'production', 'running', '2026-10-25T07:00:00Z'),
				('r5', 'org-2', '${SKILL}', 'tedi-a', 'wf-5', 'production', 'queued', '2026-10-25T07:00:00Z');
		`);
		const runs = await listInFlightSkillRuns(db, {
			organizationId: ORG,
			skillId: SKILL,
		});
		expect(runs.map((run) => [run.id, run.status])).toEqual([
			["r1", "running"],
			["r3", "paused"],
		]);
	});
});
