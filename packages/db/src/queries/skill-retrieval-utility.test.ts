import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listSkillRetrievalUtility } from "./skill-retrieval-utility";

const ORG = "11111111-1111-4111-8111-111111111111";
const TEDI = "22222222-2222-4222-8222-222222222222";
const SKILL = "33333333-3333-4333-8333-333333333333";
const TURN = "44444444-4444-4444-8444-444444444444";
const RUN = "55555555-5555-4555-8555-555555555555";
const INJECTION = "66666666-6666-4666-8666-666666666666";
const FROM = "2026-09-24T00:00:00.000Z";
const TO = "2026-09-24T01:00:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('${ORG}', 'Example', 'example'), ('another-org', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('${TEDI}', '${ORG}', 'Agent', 'agent'),
		       ('another-tedi', '${ORG}', 'Second', 'second'),
		       ('third-tedi', 'another-org', 'Third', 'third');
		INSERT INTO skill_entries (id, organization_id, title, content)
		VALUES ('${SKILL}', '${ORG}', 'Skill', '');
	`);
	const insertEvent = (
		id: string,
		runId: string,
		kind: string,
		payload: unknown,
		tediId = TEDI,
		orgId = ORG,
	) =>
		engine.query(
			`
			INSERT INTO tedi_runtime_events
			 (id, organization_id, tedi_id, conversation_id, run_id, kind, payload, created_at, runtime_backend)
			VALUES ($1, $2, $3, 'conversation-1', $4, $5, $6, '2026-09-24T00:30:00.000Z', 'cloudflare-agents')
		`,
			[id, orgId, tediId, runId, kind, payload],
		);
	await insertEvent(INJECTION, TURN, "context.injected", {
		source: "skill-retrieval",
		phase: "pre-turn-injection",
		skills: [{ skillId: SKILL }],
	});
	return { engine, db, insertEvent };
}

describe("skill retrieval utility", () => {
	it("selects one skill across agents before applying the limit and keeps evidence agent- and tenant-scoped", async () => {
		const { engine, db, insertEvent } = await fixture();
		const otherTedi = "another-tedi";
		const retrieval = {
			source: "skill-retrieval",
			phase: "pre-turn-injection",
			skills: [{ skillId: SKILL }],
		};
		await insertEvent(
			"other-agent",
			TURN,
			"context.injected",
			retrieval,
			otherTedi,
		);
		await insertEvent(
			"foreign-tenant",
			TURN,
			"context.injected",
			retrieval,
			"third-tedi",
			"another-org",
		);
		await insertEvent("unrelated-skill", TURN, "context.injected", {
			...retrieval,
			skills: [
				"malformed choice",
				{ skillId: "77777777-7777-4777-8777-777777777777" },
			],
		});
		await insertEvent(
			"completion",
			TURN,
			"tool.completed",
			{
				name: "tedix_mcp_code",
				resultIdentity: { skillWorkflowRuns: [RUN] },
			},
			otherTedi,
		);
		await engine.query(
			`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_id, origin_tedi_run_id, workflow_instance_id, runtime_environment) VALUES ($1, $2, $3, $4, $5, $1, 'production')`,
			[RUN, ORG, otherTedi, SKILL, TURN],
		);
		await engine.query(
			`INSERT INTO skill_usage_events (id, organization_id, tedi_id, skill_id, run_id, source, outcome) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			["usage", ORG, otherTedi, SKILL, RUN, "workflow_run", "failure"],
		);

		const result = await listSkillRetrievalUtility(db, {
			organizationId: ORG,
			skillId: SKILL,
			from: FROM,
			to: TO,
			limit: 2,
		});
		expect(result.truncated).toBe(false);
		expect(result.rows).toMatchObject([
			{
				injectionEventId: "other-agent",
				skillId: SKILL,
				status: "failure",
				skillRunId: RUN,
			},
			{
				injectionEventId: INJECTION,
				skillId: SKILL,
				status: "unknown",
				skillRunId: null,
			},
		]);
	});

	it("requires same-turn completion, canonical origin, skill, and terminal usage", async () => {
		const { engine, db, insertEvent } = await fixture();
		await insertEvent(
			"77777777-7777-4777-8777-777777777777",
			TURN,
			"tool.completed",
			{
				name: "tedix_mcp_code",
				resultIdentity: { skillWorkflowRuns: [RUN] },
			},
		);
		await engine.query(
			`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_id, origin_tedi_run_id, workflow_instance_id, runtime_environment) VALUES ($1, $2, $3, $4, $5, $1, 'production')`,
			[RUN, ORG, TEDI, SKILL, TURN],
		);
		await engine.query(
			`INSERT INTO skill_usage_events (id, organization_id, tedi_id, skill_id, run_id, source, outcome) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[
				"88888888-8888-4888-8888-888888888888",
				ORG,
				TEDI,
				SKILL,
				RUN,
				"workflow_run",
				"success",
			],
		);
		const result = await listSkillRetrievalUtility(db, {
			organizationId: ORG,
			tediId: TEDI,
			from: FROM,
			to: TO,
		});
		expect(result.rows).toMatchObject([{ status: "success", skillRunId: RUN }]);
		expect(result.truncated).toBe(false);
	});

	it("keeps injection unknown when a completed workflow belongs to another turn", async () => {
		const { engine, db, insertEvent } = await fixture();
		await insertEvent(
			"77777777-7777-4777-8777-777777777777",
			TURN,
			"tool.completed",
			{
				name: "tedix_mcp_code",
				resultIdentity: { skillWorkflowRuns: [RUN] },
			},
		);
		await engine.query(
			`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_id, origin_tedi_run_id, workflow_instance_id, runtime_environment) VALUES ($1, $2, $3, $4, $5, $1, 'production')`,
			[RUN, ORG, TEDI, SKILL, "99999999-9999-4999-8999-999999999999"],
		);
		await engine.query(
			`INSERT INTO skill_usage_events (id, organization_id, tedi_id, skill_id, run_id, source, outcome) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[
				"88888888-8888-4888-8888-888888888888",
				ORG,
				TEDI,
				SKILL,
				RUN,
				"workflow_run",
				"success",
			],
		);
		const result = await listSkillRetrievalUtility(db, {
			organizationId: ORG,
			tediId: TEDI,
			from: FROM,
			to: TO,
		});
		expect(result.rows).toMatchObject([
			{ status: "unknown", skillRunId: null },
		]);
	});
});
