import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	CAPTURE_HEALTH_SCHEMA,
	getCaptureHealth,
	getCaptureHealthAgent,
	listCaptureHealth,
} from "./capture-health";

const OLD = "2026-08-10T00:00:00.000Z";
const SINCE = "2026-08-20T00:00:00.000Z";
const RECENT = "2026-08-20T06:00:00.000Z";
const NOW = "2026-08-21T00:00:00.000Z";

async function seed(agentAlert = false) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO users(id,email) VALUES('busy','busy@example.com');
		INSERT INTO users(id,email) VALUES('quiet','quiet@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('m1','org','busy','busy','busy@example.com','active');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('m2','org','quiet','quiet','quiet@example.com','active');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Work','completed','hygiene','2026-09-01T00:00:00.000Z','revision-1','${OLD}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('drafter','org','Drafter','drafter','active');
   INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
   VALUES('agent','org','agent','Agent','owner_user','quiet','user','quiet');

	`);
	const ask = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES($1,'org','work','question','Q','A?','system','tedix','user',$2,$3,$4,$5)",
			params,
		);
	const capture = {
		schema: "tedix.decision-capture.v1",
		sessionId: "codex:source",
		triage: { status: "ok", urgency: "later", labels: {}, urgentLabels: [] },
	};
	await ask("busy-old", "busy", OLD, null, capture);
	await ask("busy-new", "busy", RECENT, null, capture);
	await ask("quiet-old", "quiet", OLD, null, capture);
	if (agentAlert) {
		await engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES('quiet-alert','org','work','coordination','Check capture','Run the diagnostic','system','tedix','external_agent','agent',$1,$2,$3)",
			[
				RECENT,
				"2026-08-22T00:00:00.000Z",
				{
					schema: CAPTURE_HEALTH_SCHEMA,
					captureUserId: "quiet",
				},
			],
		);
	} else {
		await ask("quiet-alert", "quiet", RECENT, "2026-08-22T00:00:00.000Z", {
			schema: CAPTURE_HEALTH_SCHEMA,
		});
	}
	await engine.exec(`
		INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,created_at) VALUES('d1','org','busy-old','tedi','drafter','Go','Because','${RECENT}');
		INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,signal_class,event_kind,scope_kind,scope_id,surface,occurred_at) VALUES('e1','org','user','quiet','c1','lifecycle','delivered','organization','org','lesson_delivery','${RECENT}');
	`);
	return { db, engine };
}

describe("capture health", () => {
	it("counts one user's turns, drafts and lessons since a time", async () => {
		const { db } = await seed();
		expect(
			await getCaptureHealth(db, {
				orgId: "org",
				userId: "busy",
				since: SINCE,
			}),
		).toEqual({ turns: 1, drafts: 1, lessons: 0 });
	});

	it("lists users with capture on and whether a health item is open", async () => {
		const { db } = await seed();
		expect(
			await listCaptureHealth(db, { since: SINCE, activeSince: OLD, now: NOW }),
		).toEqual([
			{
				orgId: "org",
				userId: "busy",
				projectId: null,
				workItemId: "work",
				caseId: null,
				alertOpen: false,
				turns: 1,
				drafts: 1,
				lessons: 0,
			},
			{
				orgId: "org",
				userId: "quiet",
				projectId: null,
				workItemId: "work",
				caseId: null,
				alertOpen: true,
				turns: 0,
				drafts: 0,
				lessons: 1,
			},
		]);
	});
});

describe("capture health agent routing", () => {
	it("requires an active source session owned by this user in this organization", async () => {
		const { db, engine } = await seed();
		const input = { orgId: "org", userId: "quiet", activeSince: OLD };
		expect(await getCaptureHealthAgent(db, input)).toBeNull();
		await engine.exec(`
   INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
   VALUES('session','org','agent','codex:source','codex','1','openai','model','1','native','${OLD}','${NOW}');
  `);
		expect(await getCaptureHealthAgent(db, input)).toEqual({
			id: "agent",
			sessionId: "codex:source",
		});
		expect(
			await getCaptureHealthAgent(db, { ...input, userId: "busy" }),
		).toBeNull();
		expect(
			await getCaptureHealthAgent(db, { ...input, orgId: "other-org" }),
		).toBeNull();
		await engine.exec(
			`UPDATE external_agent_sessions SET status='ended',ended_at='${NOW}'`,
		);
		expect(await getCaptureHealthAgent(db, input)).toBeNull();
		await engine.exec(
			"UPDATE external_agent_sessions SET status='active',ended_at=null; UPDATE external_agent_principals SET status='suspended'",
		);
		expect(await getCaptureHealthAgent(db, input)).toBeNull();
		await engine.exec(
			"UPDATE external_agent_principals SET status='active',credential_binding_id='busy'",
		);
		expect(await getCaptureHealthAgent(db, input)).toBeNull();
	});
	it("recognizes an open agent-directed alert so the heartbeat cannot also ask the user", async () => {
		const { db } = await seed(true);
		const rows = await listCaptureHealth(db, {
			since: SINCE,
			activeSince: OLD,
			now: NOW,
		});
		expect(rows.find((row) => row.userId === "quiet")?.alertOpen).toBe(true);
	});
});
