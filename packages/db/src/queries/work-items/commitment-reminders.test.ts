import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	closeSettledCommitmentReminders,
	dismissCommitmentReminders,
	routeEngineeringCommitmentReminders,
} from "./commitment-reminders";

const filed = "2026-11-06T08:00:00.000Z";
const now = "2026-11-07T12:00:00.000Z";
const reminder = JSON.stringify({ source: "commitment_followup" });

function fixture(idleMetadata = reminder) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const ask = (id: string, work: string, target: string, metadata = reminder) =>
		`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,version,metadata)
		VALUES ('${id}','org-one','${work}','question','open','Follow up: ${work}','Status?','tedi','personal','user','${target}','${filed}',1,'${metadata}');`;
	sqlite.exec(`
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('personal','org-one','Personal','personal','active');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-human','org-one','human','human','human@example.test','member','active'),
			('m-else','org-one','someone-else','someone-else','else@example.test','member','active');
		INSERT INTO work_items(id,org_id,title,created_at,disposition,admission_spec_revision) VALUES
			('idle','org-one','Idle','2026-11-01T00:00:00.000Z','accepted','test'),
			('done','org-one','Done','2026-11-01T00:00:00.000Z','completed','test'),
			('started','org-one','Started','2026-11-01T00:00:00.000Z','accepted','test'),
			('earlier','org-one','Earlier','2026-11-01T00:00:00.000Z','accepted','test');
		INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES
			('e1','org-one','started','attempt.started','tedi','personal','2026-11-07T09:00:00.000Z'),
			('e2','org-one','earlier','attempt.started','tedi','personal','2026-11-05T09:00:00.000Z'),
			('e3','org-one','idle','work.item.commented','user','human','2026-11-07T09:00:00.000Z');
		${ask("r-idle", "idle", "human", idleMetadata)}
		${ask("r-done", "done", "human")}
		${ask("r-started", "started", "human")}
		${ask("r-earlier", "earlier", "human")}
		${ask("r-other", "idle", "someone-else")}
		${ask("decision", "done", "human", "{}")}
	`);
	const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
	const status = () =>
		Object.fromEntries(
			(
				sqlite
					.prepare("SELECT id, status FROM work_interactions ORDER BY id")
					.all() as Array<{ id: string; status: string }>
			).map((row) => [row.id, row.status]),
		);
	return { db, sqlite, status };
}

describe("commitment reminders", () => {
	it("routes engineering reminders to the active steward, preserves history and leaves personal asks alone", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug,status) VALUES
			('steward','org-one','Steward','steward','active');
			UPDATE work_items SET work_kind='coding',steward_type='tedi',steward_id='steward' WHERE id='idle';
		`);
		expect((await routeEngineeringCommitmentReminders(db)).sort()).toEqual([
			"r-idle",
			"r-other",
		]);
		expect(
			sqlite
				.prepare(
					"SELECT target_type,target_id,status,version,created_at,json_extract(metadata,'$.delegation.fromId') AS from_id FROM work_interactions WHERE id='r-idle'",
				)
				.get(),
		).toEqual({
			target_type: "tedi",
			target_id: "steward",
			status: "open",
			version: 2,
			created_at: filed,
			from_id: "human",
		});
		expect(
			sqlite
				.prepare(
					"SELECT target_type FROM work_interactions WHERE id='r-earlier'",
				)
				.get()?.target_type,
		).toBe("user");
		expect(await routeEngineeringCommitmentReminders(db)).toEqual([]);
	});
	it("never routes an approval or another tenant's steward", async () => {
		const { db, sqlite } = fixture(
			JSON.stringify({
				source: "commitment_followup",
				approvalOperation: "review",
			}),
		);
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('steward','other-org','Other','other','active');
			UPDATE work_items SET work_kind='coding',steward_type='tedi',steward_id='steward';
		`);
		expect((await routeEngineeringCommitmentReminders(db)).sort()).toEqual([
			"r-done",
			"r-earlier",
			"r-other",
			"r-started",
		]);
		expect(
			sqlite
				.prepare(
					"SELECT DISTINCT target_id FROM work_interactions WHERE target_type='tedi'",
				)
				.all(),
		).toEqual([{ target_id: "personal" }]);
		expect(
			sqlite
				.prepare(
					"SELECT target_type,version FROM work_interactions WHERE id='r-idle'",
				)
				.get(),
		).toEqual({ target_type: "user", version: 1 });
	});
	it("dismisses only the caller's own open reminders", async () => {
		const { db, status } = fixture();
		const dismissed = await dismissCommitmentReminders(db, {
			orgId: "org-one",
			targetType: "user",
			targetId: "human",
			ids: ["r-idle", "r-other", "decision", "r-done"],
			now,
		});
		expect(dismissed.sort()).toEqual(["r-done", "r-idle"]);
		expect(status()).toMatchObject({
			"r-idle": "cancelled",
			"r-done": "cancelled",
			"r-other": "open",
			decision: "open",
		});
	});

	it("closes reminders once their Work finished or changed state after filing", async () => {
		const { db, status } = fixture();
		const closed = await closeSettledCommitmentReminders(db, { now });
		expect(closed.sort()).toEqual(["r-done", "r-started"]);
		expect(status()).toEqual({
			decision: "open",
			"r-done": "cancelled",
			"r-earlier": "open",
			"r-idle": "open",
			"r-other": "open",
			"r-started": "cancelled",
		});
		expect(await closeSettledCommitmentReminders(db, { now })).toEqual([]);
	});
});
