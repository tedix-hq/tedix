import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listSkillRunEffectObservations,
	recordSkillRunEffectObservation,
} from "./skill-run-effects";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const WORK = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Example', 'example')",
		[ORG],
	);
	await engine.query(
		`INSERT INTO tedis (id, organization_id, name, slug)
		 VALUES ('tedi', $1, 'Tedi', 'tedi')`,
		[ORG],
	);
	await engine.query(
		`INSERT INTO skill_entries (id, organization_id, title, content)
		 VALUES ('skill', $1, 'Skill', '')`,
		[ORG],
	);
	await engine.query(
		`INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment)
		 VALUES (1, $1, $2, 'skill', 'tedi', 'workflow', 'production')`,
		[RUN, ORG],
	);
	await engine.query(
		`INSERT INTO work_items (id, org_id, title, created_at, updated_at, admission_spec_revision)
		 VALUES ($1, $2, 'Work', '2026-09-24', '2026-09-24', 'fixture-revision')`,
		[WORK, ORG],
	);
	return db;
}

describe("skill run effect observations", () => {
	it("records an append-only human attestation and deduplicates an exact retry", async () => {
		const db = await fixture();
		const input = {
			id: "66666666-6666-4666-8666-666666666666",
			organizationId: ORG,
			skillRunId: RUN,
			workItemId: WORK,
			source: "human_attestation" as const,
			observerUserId: USER,
			observedState: "confirmed" as const,
			evidenceRef: "review://outcome/1",
			effectNote: "The requested report is visible to the team.",
			observedAt: "2026-09-24T12:00:00.000Z",
			createdAt: "2026-09-24T12:00:00.000Z",
		};
		const first = await recordSkillRunEffectObservation(db, input);
		const replay = await recordSkillRunEffectObservation(db, {
			...input,
			id: crypto.randomUUID(),
		});
		expect(replay.id).toBe(first.id);
		await expect(
			recordSkillRunEffectObservation(db, {
				...input,
				id: crypto.randomUUID(),
				effectNote: "Contradictory reinterpretation",
			}),
		).rejects.toThrow("different content");
		expect(
			(
				await listSkillRunEffectObservations(db, {
					organizationId: ORG,
					skillRunId: RUN,
				})
			).rows,
		).toHaveLength(1);
	});

	it("never crosses the organization or exact run and exposes truncation", async () => {
		const db = await fixture();
		for (let index = 0; index < 3; index++) {
			await recordSkillRunEffectObservation(db, {
				id: crypto.randomUUID(),
				organizationId: ORG,
				skillRunId: RUN,
				workItemId: WORK,
				source: "human_attestation",
				observerUserId: USER,
				observedState: "uncertain",
				evidenceRef: `review://outcome/${index}`,
				effectNote: `Observation ${index}`,
				observedAt: "2026-09-24T12:00:00.000Z",
				createdAt: "2026-09-24T12:00:00.000Z",
			});
		}
		expect(
			await listSkillRunEffectObservations(db, {
				organizationId: ORG,
				skillRunId: RUN,
				limit: 2,
			}),
		).toMatchObject({
			truncated: true,
			rows: [{ organizationId: ORG }, { organizationId: ORG }],
		});
		expect(
			(
				await listSkillRunEffectObservations(db, {
					organizationId: OTHER_ORG,
					skillRunId: RUN,
				})
			).rows,
		).toEqual([]);
		expect(
			(
				await listSkillRunEffectObservations(db, {
					organizationId: ORG,
					skillRunId: crypto.randomUUID(),
				})
			).rows,
		).toEqual([]);
	});
});
