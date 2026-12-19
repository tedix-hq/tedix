import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { recordWorkConfirmation } from "./observation-ledger";

/** Work event corrections retain identity, history and a single current stance. */
const ORG = "org-1";
const ITEM = "item-1";

let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
let db: typeof fixture.db;

beforeEach(async () => {
	fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	db = fixture.db;
	await fixture.engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org One','org-1'), ('org-2','Org Two','org-2');
		INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision)
		VALUES ('item-1','org-1','One','2026-09-18','spec'), ('item-2','org-1','Two','2026-09-18','spec');
	`);
});

function row(overrides: Record<string, unknown> = {}) {
	return {
		id: crypto.randomUUID(),
		orgId: ORG,
		workItemId: ITEM,
		principalType: "external_agent" as const,
		principalId: "agent-a",
		evidenceRef: "commit:abc1234",
		body: "checked independently",
		occurredAt: "2026-09-18T12:00:00.000Z",
		...overrides,
	};
}

describe("corroboration stance", () => {
	it("keeps one row per principal — stance is not part of dedup", async () => {
		// A principal that agreed and then changed its mind must not count twice;
		// the ledger's whole value is that a stable principal counts once.
		const first = await recordWorkConfirmation(db, row());
		expect(first.inserted).toBe(true);
		const second = await recordWorkConfirmation(
			db,
			row({ stance: "contradicts" }),
		);
		expect(second.inserted).toBe(false);
		expect(second.confirmation.id).toBe(first.confirmation.id);
		expect(second.confirmation.stance).toBe("contradicts");
	});

	it("corrects changed observations while retaining their identity and creation time", async () => {
		const first = await recordWorkConfirmation(
			db,
			row({
				id: "first",
				sessionId: "session-1",
				createdAt: "2026-09-18T12:00:00.000Z",
			}),
		);
		const corrected = await recordWorkConfirmation(
			db,
			row({
				id: "retry",
				stance: "contradicts",
				evidenceRef: "commit:def5678",
				body: "the settled claim does not hold",
				sessionId: "session-2",
				occurredAt: "2026-09-18T13:00:00.000Z",
				createdAt: "2026-09-18T13:00:00.000Z",
			}),
		);
		expect(corrected).toMatchObject({ inserted: false });
		expect(corrected.confirmation).toMatchObject({
			id: first.confirmation.id,
			orgId: ORG,
			workItemId: ITEM,
			principalType: "external_agent",
			principalId: "agent-a",
			stance: "contradicts",
			evidenceRef: "commit:def5678",
			body: "the settled claim does not hold",
			sessionId: "session-2",
			occurredAt: "2026-09-18T13:00:00.000Z",
			createdAt: first.confirmation.createdAt,
		});
	});

	it("rejects a concurrent correction based on a stale history revision", async () => {
		await recordWorkConfirmation(db, row());
		const results = await Promise.allSettled([
			recordWorkConfirmation(
				db,
				row({ stance: "contradicts", body: "First correction" }),
			),
			recordWorkConfirmation(
				db,
				row({ stance: "contradicts", body: "Other correction" }),
			),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			results.find((result) => result.status === "rejected"),
		).toMatchObject({ reason: { code: "CONFLICT" } });
		expect(
			(await fixture.engine.query("SELECT count(*)::int AS n FROM work_events"))
				.rows,
		).toEqual([{ n: 2 }]);
	});

	it("keeps Work and principal identities isolated and rejects cross-tenant writes", async () => {
		await recordWorkConfirmation(db, row());
		await expect(
			recordWorkConfirmation(db, row({ orgId: "org-2" })),
		).rejects.toMatchObject({
			cause: { code: "23503", constraint: "fk_work_event_item_org" },
		});
		for (const override of [
			{ workItemId: "item-2" },
			{ principalType: "user" as const },
			{ principalType: "organization" as const },
			{ principalId: "agent-b" },
		]) {
			const result = await recordWorkConfirmation(db, row(override));
			expect(result.inserted).toBe(true);
		}
		expect(
			(
				await fixture.engine.query(
					"SELECT count(*)::int AS n FROM work_events WHERE org_id='org-2'",
				)
			).rows,
		).toEqual([{ n: 0 }]);
	});
});
