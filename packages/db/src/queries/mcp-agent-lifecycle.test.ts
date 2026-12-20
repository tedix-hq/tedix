import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { resolveAgentLifecycleAuthorization } from "./mcp-agent-lifecycle";

async function fixture() {
	const { engine, db, close } = await createMigratedPostgres();
	onTestFinished(close);
	// The cases patch Attempt state directly; admission fences are not under test.
	await engine.exec(`
	DROP TRIGGER work_attempt_admission_insert_guard ON work_attempts;
	DROP TRIGGER work_attempt_admission_update_guard ON work_attempts;
 INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example'), ('other', 'Other', 'other');
 INSERT INTO projects (id, org_id, name, key, created_at, updated_at) VALUES ('project', 'org', 'Example', 'EX', '2026-10-01', '2026-10-01'), ('other', 'org', 'Other', 'OTHER', '2026-10-01', '2026-10-01');
 INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES ('workspace', 'org', 'Example', 'user', 'u');
	INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('agent','org','agent','Agent','active','api_key','key','user','u');
	INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES ('session','org','agent','codex:own','codex','1','openai','m','1','attested','active','2026-10-01','2026-10-01');
	INSERT INTO work_items(id,org_id,project_id,disposition,title,created_at,updated_at,admission_spec_revision) VALUES ('work','org','project','accepted','Work','2026-10-01','2026-10-01','r1');
	INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,expires_at,attempt_number,started_at,heartbeat_at) VALUES ('attempt','org','work','external_agent','agent','session','codex:own','running','2099-01-01T00:00:00.000Z',1,'2026-10-01','2026-10-01');
	INSERT INTO os_workspace_projects(id,organization_id,workspace_id,project_id,status,created_by_kind,created_by_id) VALUES ('link','org','workspace','project','active','user','u');
	INSERT INTO workspace_output_index(id,organization_id,workspace_id,output_id,revision,revision_id,is_current,status,output_kind,title,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at) VALUES
	('i1','org','workspace','output',1,'r1',1,'active','doc','T','user','u','2026-10-01','user','u','2026-10-01','2026-10-01'),
	('i2','org','workspace','historical',1,'r2',0,'active','doc','T','user','u','2026-10-01','user','u','2026-10-01','2026-10-01'),
	('i3','org','workspace','archived',1,'r3',1,'archived','doc','T','user','u','2026-10-01','user','u','2026-10-01','2026-10-01'),
	('i4','other','workspace','foreign',1,'r4',1,'active','doc','T','user','u','2026-10-01','user','u','2026-10-01','2026-10-01');
	`);
	return { engine, db };
}
const identity = {
	organizationId: "org",
	principalId: "agent",
	sessionId: "session",
};
it("binds lifecycle writes to the exact live Attempt and external session", async () => {
	const { db } = await fixture();
	for (const endpoint of [
		"workItems/addComment",
		"workItems/heartbeatAttempt",
		"workItems/issueAttemptProviderCredential",
		"workItems/appendAttemptSteps",
		"workItems/settleAttempt",
		"externalAgentIdentity/recordKnowledgeCheckpoint",
	]) {
		const args = {
			id: "work",
			workItemId: "work",
			attemptId: "attempt",
			principalId: "agent",
			sessionId: "session",
			organizationId: "org",
		};
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				endpoint,
				args,
			}),
		).toBe(true);
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				endpoint,
				args: { ...args, id: "other", workItemId: "other" },
			}),
		).toBe(false);
	}
	for (const patch of [
		"UPDATE work_attempts SET expires_at='2000-01-01'",
		"UPDATE work_attempts SET runtime_state='finished', outcome='succeeded', finished_at='2026-10-02'",
		"UPDATE work_attempts SET external_session_key='codex:other'",
		"UPDATE work_items SET disposition='completed'",
		"UPDATE work_attempts SET executor_session_id='other'",
		"UPDATE external_agent_sessions SET status='ended', ended_at='2026-10-02'",
		"UPDATE external_agent_principals SET status='suspended'",
	]) {
		const isolated = await fixture();
		await isolated.engine.exec(patch);
		expect(
			await resolveAgentLifecycleAuthorization(isolated.db, {
				...identity,
				endpoint: "workItems/addComment",
				args: { id: "work" },
			}),
		).toBe(false);
	}
	expect(
		await resolveAgentLifecycleAuthorization(db, {
			...identity,
			endpoint: "workItems/heartbeatAttempt",
			args: { id: "work", attemptId: "other" },
		}),
	).toBe(false);
	expect(
		await resolveAgentLifecycleAuthorization(db, {
			...identity,
			endpoint: "workItems/addComment",
			args: { id: "work", requestDelegation: true },
		}),
	).toBe(false);
	expect(
		await resolveAgentLifecycleAuthorization(db, {
			...identity,
			endpoint: "workItems/complete",
			args: { id: "work" },
		}),
	).toBe(false);
});
it("limits Outputs to a workspace linked to a project held by this session", async () => {
	const { db, engine } = await fixture();
	for (const [endpoint, args] of [
		["osWorkspaces/outputs/create", { workspaceId: "workspace" }],
		["osWorkspaces/outputs/revise", { outputId: "output" }],
	] as const) {
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				endpoint,
				args,
			}),
		).toBe(true);
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				principalId: "other",
				endpoint,
				args,
			}),
		).toBe(false);
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				organizationId: "other",
				endpoint,
				args,
			}),
		).toBe(false);
	}
	await engine.exec("UPDATE os_workspace_projects SET project_id='other'");
	expect(
		await resolveAgentLifecycleAuthorization(db, {
			...identity,
			endpoint: "osWorkspaces/outputs/create",
			args: { workspaceId: "workspace" },
		}),
	).toBe(false);
	expect(
		await resolveAgentLifecycleAuthorization(db, {
			...identity,
			endpoint: "osWorkspaces/outputs/create",
			args: {},
		}),
	).toBe(false);
});

it.each(["historical", "archived", "foreign", "missing"])(
	"refuses revision authority for %s output",
	async (outputId) => {
		const { db } = await fixture();
		expect(
			await resolveAgentLifecycleAuthorization(db, {
				...identity,
				endpoint: "osWorkspaces/outputs/revise",
				args: { outputId },
			}),
		).toBe(false);
	},
);
