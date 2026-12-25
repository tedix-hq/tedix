import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../../context";
import {
	ATTEMPT_PROJECTION_SUMMARY_CHARS,
	boundAttemptProjectionSummary,
	getAttemptOutcomeSummaryProcedure,
} from "./factory-projections";

it("excludes another member's personal Work from the outcome and cost reports", async () => {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org");
	await core.engine.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES ('worker','org','Worker','worker')",
	);

	await core.engine.exec(`
		INSERT INTO work_items
			(id, org_id, title, disposition, accountable_owner_type, accountable_owner_id, created_at, admission_spec_revision)
		VALUES
			('shared', 'org', 'Shared', 'accepted', 'team', 'team', '2026-10-01', 'test'),
			('mine', 'org', 'Mine', 'accepted', 'user', 'viewer', '2026-10-01', 'test'),
			('private', 'org', 'Private', 'accepted', 'user', 'other', '2026-10-01', 'test');
		WITH attempts(id, item_id, number) AS (VALUES ('shared','shared',1), ('mine','mine',1),
			('private-priced','private',1), ('private-unpriced','private',2))
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		SELECT id, 'org', item_id, 1, 'test', 'tedi', 'worker', 'admitted', '2026-10-01', '2026-10-03', '2026-10-01'
		FROM attempts;
		WITH attempts(id, item_id, number) AS (VALUES ('shared','shared',1), ('mine','mine',1),
			('private-priced','private',1), ('private-unpriced','private',2))
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at)
		SELECT id, id, item_id, 'org', 'tedi', 'worker', 'finished', 'succeeded', number, '2026-10-01','2026-10-01','2026-10-02','2026-10-03'
		FROM attempts;
		INSERT INTO work_attempt_outcomes
			(id, org_id, work_item_id, attempt_id, attempt_number, work_kind, risk_level, executor_type,
			 executor_id, tool, model, started_at, finished_at, outcome, cost_micros, metadata)
		VALUES
			('shared', 'org', 'shared', 'shared', 1, 'coding', 'medium', 'tedi',
			 'worker', 'tedi', 'common-model', '2026-10-01', '2026-10-02', 'succeeded', 1000000, '{"costBasis":"metered_rate"}'),
			('mine', 'org', 'mine', 'mine', 1, 'coding', 'medium', 'tedi',
			 'worker', 'tedi', 'common-model', '2026-10-01', '2026-10-02', 'succeeded', 2000000, '{"costBasis":"metered_rate"}'),
			('private-priced', 'org', 'private', 'private-priced', 1, 'coding', 'medium', 'tedi',
			 'worker', 'tedi', 'common-model', '2026-10-01', '2026-10-02', 'succeeded', 9000000, '{"costBasis":"metered_rate"}'),
			('private-unpriced', 'org', 'private', 'private-unpriced', 2, 'coding', 'medium', 'tedi',
			 'worker', 'tedi', 'private-model', '2026-10-01', '2026-10-02', 'succeeded', NULL, '{}');
		INSERT INTO work_budget_envelopes
			(id, org_id, scope_type, scope_id, limit_micros, reservation_micros, mode, created_at)
		VALUES ('budget', 'org', 'work_item', 'private', 1000000, 0, 'alert', '2026-10-01');
	`);
	const report = await call(
		getAttemptOutcomeSummaryProcedure,
		{
			since: "2026-10-01T00:00:00.000Z",
			until: "2026-10-03T00:00:00.000Z",
			includeCostVariance: true,
		},
		{
			context: {
				db: core.db,
				env: {},
				headers: new Headers(),
				organizationId: "org",
				authType: "user",
				userRole: "owner",
				user: { sub: "viewer" },
			} as BaseContext,
		},
	);
	expect(report.rows).toMatchObject([
		{ model: "common-model", attempts: 2, costUsd: 3 },
	]);
	expect(report.costVariance).toMatchObject({
		byAgentAndModel: [
			{ model: "common-model", attempts: 2, actualCostMicros: 3_000_000 },
		],
		worstWorkItems: [],
		unpricedAttempts: [],
	});
});

describe("attempt projection summaries", () => {
	it("fits a five-row settled-history page inside a delegated tool result", () => {
		// Replay of the backlog closeout: settled attempts whose summaries carry
		// whole agent transcripts clipped every page, even at limit 3-5.
		const transcript = `Failed: ${"I'll resume this Work and inspect the sample repository state. ".repeat(120)}`;
		const row = (n: number) => ({
			attempt: {
				id: `00000000-0000-4000-8000-00000000000${n}`,
				workItemId: "00000000-0000-4000-8000-0000000000aa",
				runtimeState: "failed",
				outcome: "failed",
				summary: boundAttemptProjectionSummary(transcript),
				metadata: {
					agentSession: "sample:session",
					settlement: { commitSha: "1a2b3c4d5e6f" },
				},
			},
			workItem: { id: "00000000-0000-4000-8000-0000000000aa", title: "Sample" },
			laneState: null,
		});
		const summary = boundAttemptProjectionSummary(transcript);
		expect(summary?.length).toBe(ATTEMPT_PROJECTION_SUMMARY_CHARS);
		expect(summary?.endsWith("…")).toBe(true);
		const page = JSON.stringify({
			data: [1, 2, 3, 4, 5].map(row),
			nextCursor: null,
			hasMore: false,
		});
		expect(transcript.length).toBeGreaterThan(7_000);
		expect(page.length).toBeLessThan(12_000);
	});
});
