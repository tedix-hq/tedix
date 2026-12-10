import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it } from "vite-plus/test";
import { superviseAgentRuns } from "./agent-run-supervision";

const ORG = "00000000-0000-4000-8000-000000000401";
const TEDI = "supervising-tedi";
const RUN = "00000000-0000-4000-8000-000000000402";
const ATTEMPT = "00000000-0000-4000-8000-000000000403";
const T0 = Date.parse("2026-10-10T12:00:00.000Z");
const minutes = (n: number) => n * 60_000;
const at = (ms: number) => new Date(ms).toISOString();

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed a running Attempt directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${ORG}','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${TEDI}','${ORG}','Lead','lead','active');
		INSERT INTO work_items(id,org_id,title,work_kind,disposition,executor_type,executor_id,dispatch_state,steward_type,steward_id,source_session_key,metadata,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('${RUN}','${ORG}','Fix the date filter','coding','accepted','external_agent','codex','ready','tedi','${TEDI}','agent:main:chat-7','{"source":"tedi.start_agent_run"}','maintenance','2099-01-01T00:00:00.000Z','fixture','${at(T0)}');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES('${ATTEMPT}','${RUN}','${ORG}','external_agent','agent','session','codex:session','running',1,'${at(T0)}','${at(T0)}','${at(T0 + minutes(600))}');`);
	const sent: {
		session_key: string;
		client_request_id: string;
		text: string;
	}[] = [];
	const tick = (now: number) =>
		superviseAgentRuns({
			db: createDbClient(createD1Facade(sqlite)),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			now,
			send: async (request) => {
				sent.push(await request.json());
				return Response.json(
					{ accepted: true, run_id: `run-${sent.length}` },
					{ status: 202 },
				);
			},
		});
	const step = (seq: number, when: number) =>
		sqlite.exec(
			`INSERT INTO work_attempt_steps(id,org_id,work_item_id,attempt_id,seq,at,kind,text) VALUES('step-${seq}','${ORG}','${RUN}','${ATTEMPT}',${seq},${when},'command','cat .env')`,
		);
	return { sent, tick, step };
}

describe("agent run supervision tick", () => {
	it("wakes the tedi with a digest that never carries what the agent wrote", async () => {
		const { sent, tick, step } = fixture();
		step(1, T0 + minutes(1));
		expect(await tick(T0 + minutes(6))).toMatchObject({ rounds: 1 });
		expect(sent).toHaveLength(1);
		expect(sent[0]!.text).toContain(RUN);
		expect(sent[0]!.text).not.toContain("cat .env");
	});
});
