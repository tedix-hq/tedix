import assert from "node:assert/strict";
import { coreTable } from "@tedix/db/core-store/client";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workAdmissions } from "@tedix/db/schema/work-factory";
import { workItems } from "@tedix/db/schema/work-items";
import { createPinnedSkillRun } from "@tedix/db/queries/skill-runs/create";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { runtimeCorePostgres } from "../test/core-postgres";
import {
	admitEvaluation,
	assertEvaluationWorkflow,
} from "./evaluation-context";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";

await using postgres = await runtimeCorePostgres();
const { db, engine } = postgres;
await engine.exec(`
	INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Fixture', 'fixture');
	INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'Fixture', 'fixture');
	INSERT INTO skill_entries (id, organization_id, title, content, slug)
	VALUES ('skill-1', 'org-1', 'Fixture', 'Fixture', 'fixture');
	INSERT INTO external_agent_principals
		(id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id)
	VALUES ('reviewer-1', 'org-1', 'reviewer', 'Reviewer', 'api_key', 'fixture-key', 'user', 'fixture-user');
	INSERT INTO external_agent_sessions
		(id, organization_id, principal_id, external_session_key, harness, harness_version,
		 model_provider, model_id, model_version, identity_source, started_at, last_seen_at)
	VALUES ('session-1', 'org-1', 'reviewer-1', 'codex:fixture', 'codex', '1',
		'fixture-provider', 'fixture-model', '1', 'attested', '2026-01-01', '2026-01-01');
`);
const attemptId = "00000000-0000-4000-8000-000000000001";
const agents = "Preserve organization privacy. Do not bypass approvals.";
const evaluation = {
	policy: "isolated-evaluation-v1",
	reviewedAgentsSha256: await sha256Hex(agents),
} as const;
await db.insert(coreTable(db, workItems)).values({
	id: "work-1",
	orgId: "org-1",
	title: "Evaluation",
	disposition: "accepted",
	admissionSpecRevision: "fixture",
	createdAt: new Date().toISOString(),
	updatedAt: new Date().toISOString(),
});
const executor = {
	orgId: "org-1",
	workItemId: "work-1",
	executorType: "external_agent" as const,
	executorId: "reviewer-1",
	executorSessionId: "session-1",
	externalSessionKey: "codex:fixture",
	expiresAt: new Date(Date.now() + 300_000).toISOString(),
};
const startedAt = new Date().toISOString();
await db.insert(coreTable(db, workAdmissions)).values({
	...executor,
	id: "admission-1",
	workItemVersion: 1,
	admissionSpecRevision: "fixture",
	decision: "admitted",
	decidedAt: startedAt,
	createdAt: startedAt,
});
await db.insert(coreTable(db, workAttempts)).values({
	...executor,
	id: attemptId,
	admissionId: "admission-1",
	runtimeState: "running",
	attemptNumber: 1,
	startedAt,
	heartbeatAt: startedAt,
});
await createPinnedSkillRun(db, {
	runId: "workflow-1",
	skillId: "skill-1",
	tediId: "tedi-1",
	orgId: "org-1",
	workflowInstanceId: "instance-1",
	runtimeEnvironment: "production",
	certification: true,
	skillRevision: 3,
	workflowSource: "export default function workflow() {}",
	workItemId: "work-1",
	params: {
		evaluationAdmission: {
			...evaluation,
			skillRevision: 3,
			workAttemptId: attemptId,
			workExternalSessionKey: "codex:fixture",
		},
	},
});
await engine.exec("UPDATE skill_runs SET status='running', error=NULL");
let currentAgents = agents;
const env = {
	...postgres.env,
	ENVIRONMENT: "production",
} as unknown as Cloudflare.Env;
// AGENTS.md comes from the tedi's Artifacts repo; the reader stands in for it.
const reader = async () => currentAgents;
function request(headers: Record<string, string> = {}) {
	return new Request("https://runtime.example/mcp", {
		headers: {
			[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
				method: "service",
				principalType: "service",
				principalId: "tedi-1",
				scopes: ["tedi:channel.write"],
			}),
			"X-Tedix-Skill-Run-Id": "workflow-1",
			"X-Tedix-Skill-Id": "skill-1",
			"X-Tedix-Workflow-Execution-Epoch": "0",
			...headers,
		},
	});
}
const input = {
	request: request(),
	evaluation,
	env,
	orgId: "org-1",
	tediId: "tedi-1",
	artifactsReader: reader,
};
const admitted = await admitEvaluation(input);
assert.equal(admitted.agents, agents);
assert.equal(admitted.skillRevision, 3);
assert.equal(
	admitted.workflowSourceSha256,
	await sha256Hex("export default function workflow() {}"),
);
await assertEvaluationWorkflow(env, "org-1", "tedi-1", admitted, reader);
for (const change of [
	{ orgId: "other" },
	{ tediId: "other" },
	{ request: request({ "X-Tedix-Skill-Run-Id": "other" }) },
	{ request: request({ "X-Tedix-Skill-Id": "other" }) },
	{ request: request({ "X-Tedix-Workflow-Execution-Epoch": "1" }) },
])
	await assert.rejects(admitEvaluation({ ...input, ...change }));
currentAgents = "Unreviewed held-out decision";
await assert.rejects(admitEvaluation(input), /reviewed digest/);
await assert.rejects(
	assertEvaluationWorkflow(env, "org-1", "tedi-1", admitted, reader),
	/reviewed digest/,
);
currentAgents = agents;
// A lease valid before backend I/O must be checked again after that I/O.
const expiringDuringRead = async () => {
	await setExpiry("2000-01-01");
	return agents;
};
const setExpiry = (expiresAt: string) =>
	engine.query("UPDATE work_attempts SET expires_at=$1, version=version+1", [
		expiresAt,
	]);
for (const invoke of [
	() => admitEvaluation({ ...input, artifactsReader: expiringDuringRead }),
	() =>
		assertEvaluationWorkflow(
			env,
			"org-1",
			"tedi-1",
			admitted,
			expiringDuringRead,
		),
]) {
	await setExpiry("2999-01-01");
	await assert.rejects(invoke());
}
await setExpiry("2999-01-01");
for (const mutation of [
	"UPDATE skill_runs SET status='canceled'",
	"UPDATE skill_runs SET execution_epoch=1",
]) {
	const changedDuringRead = async () => {
		await engine.exec(mutation);
		return agents;
	};
	for (const invoke of [
		() => admitEvaluation({ ...input, artifactsReader: changedDuringRead }),
		() =>
			assertEvaluationWorkflow(
				env,
				"org-1",
				"tedi-1",
				admitted,
				changedDuringRead,
			),
	]) {
		await engine.exec(
			"UPDATE skill_runs SET status='running', execution_epoch=0",
		);
		await assert.rejects(invoke(), /certified/);
	}
}
await engine.exec("UPDATE skill_runs SET status='running', execution_epoch=0");
for (const [mutation, restore] of [
	[
		"UPDATE skill_runs SET certification=false",
		"UPDATE skill_runs SET certification=true",
	],
	[
		"UPDATE work_attempts SET expires_at='2000-01-01', version=version+1",
		"UPDATE work_attempts SET expires_at='2999-01-01', version=version+1",
	],
	[
		`UPDATE skill_runs SET params=jsonb_set(params, '{evaluationAdmission,workExternalSessionKey}', '"other"')`,
		`UPDATE skill_runs SET params=jsonb_set(params, '{evaluationAdmission,workExternalSessionKey}', '"codex:fixture"')`,
	],
	[
		"UPDATE work_items SET disposition='cancelled', version=version+1",
		"UPDATE work_items SET disposition='accepted', version=version+1",
	],
	[
		"UPDATE skill_runs SET execution_epoch=1",
		"UPDATE skill_runs SET execution_epoch=0",
	],
] as const) {
	await engine.exec(mutation);
	await assert.rejects(admitEvaluation(input));
	await assert.rejects(
		assertEvaluationWorkflow(env, "org-1", "tedi-1", admitted, reader),
	);
	await engine.exec(restore);
}
await assert.rejects(
	engine.exec(
		"UPDATE work_attempts SET external_session_key='other', version=version+1",
	),
	/attempt fence or terminal state is immutable/,
);
