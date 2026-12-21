import { createRouterClient } from "@orpc/server";
import { WORK_RUN_STEER_SCOPE } from "@tedix/api-contract/schemas/work-attempt-steps";
import { AGENT_RUN_SCREENSHOT_CLAIM } from "@tedix/api-contract/schemas/work-agent-runs";
import { migratedCoreFixture } from "../../../../test/core-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import { TEDI_RUNTIME_SERVICE_BINDING_SCOPES } from "../../../../../tedi-runtime/src/platform-client-factory";
import type { BaseContext } from "../../orpc";
import {
	appendAttemptStepsProcedure,
	listAttemptStepsProcedure,
	sendAttemptMessageProcedure,
	stopAttemptProcedure,
} from "./attempt-steps";
import {
	listAgentRunsProcedure,
	tellPersonAboutAgentRunProcedure,
} from "./agent-runs";
import { listCliProjectionProcedure } from "./work-cli-projections";
import { createProcedure } from "./work-item-create";
import { acceptProcedure } from "./work-item-accept";
import { updateSpecificationProcedure } from "./work-item-update-specification";
import { getReadinessProcedure } from "./work-item-readiness";
import { previewEvidenceProcedure } from "./work-item-evidence";
import {
	acceptTriageProcedure,
	listTriageProcedure,
	markDuplicateProcedure,
} from "./triage";

const ORG_ID = "00000000-0000-4000-8000-000000000301";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000302";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000303";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000304";
const PROJECT_ID = "00000000-0000-4000-8000-000000000305";
const STARTER_TEDI_ID = "00000000-0000-4000-8000-000000000306";
const DUPLICATE_ID = "00000000-0000-4000-8000-000000000307";
const BYSTANDER_TEDI_ID = "bystander-tedi-id";
const OUTSIDER_TEDI_ID = "other-org-tedi-id";

const router = {
	create: createProcedure,
	accept: acceptProcedure,
	acceptTriage: acceptTriageProcedure,
	getReadiness: getReadinessProcedure,
	updateSpecification: updateSpecificationProcedure,
	listTriage: listTriageProcedure,
	markDuplicate: markDuplicateProcedure,
	listAttemptSteps: listAttemptStepsProcedure,
	previewEvidence: previewEvidenceProcedure,
	sendAttemptMessage: sendAttemptMessageProcedure,
	stopAttempt: stopAttemptProcedure,
	appendAttemptSteps: appendAttemptStepsProcedure,
	listCliProjection: listCliProjectionProcedure,
	listAgentRuns: listAgentRunsProcedure,
	tellPersonAboutAgentRun: tellPersonAboutAgentRunProcedure,
};

const chat = vi.hoisted(() => ({
	tedi: vi.fn(async () => ({ status: "queued" })),
	home: vi.fn(async () => ({ status: "queued" })),
}));
vi.mock("../../../services/agent-run-ended-notice", () => ({
	enqueueTediMessage: chat.tedi,
	enqueueHomeMessage: chat.home,
}));

async function fixture({ unfiled = false } = {}) {
	const core = await migratedCoreFixture();
	const sql = core.engine;
	// Seed the running Attempt directly; admission is outside this suite.
	await sql.exec(
		"DROP TRIGGER work_attempt_admission_insert_guard ON work_attempts",
	);
	// What `start_agent_run` creates: the starting tedi owns and stewards the
	// task, and an agent on one of the organization's machines runs it.
	await sql.exec(`INSERT INTO organizations(id,name,slug) VALUES('${ORG_ID}','Example','example'),('${OTHER_ORG_ID}','Other','other');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES
			('${STARTER_TEDI_ID}','${ORG_ID}','Starter','starter','active','standard'),
			('${BYSTANDER_TEDI_ID}','${ORG_ID}','Bystander','bystander','active','standard'),
			('${OUTSIDER_TEDI_ID}','${OTHER_ORG_ID}','Elsewhere','elsewhere','active','standard');
		INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES('${PROJECT_ID}','${ORG_ID}','P','Project','active','{}','2026-11-19');`);
	await sql.query(
		`INSERT INTO work_items(id,org_id,project_id,title,description,work_kind,disposition,accountable_owner_type,accountable_owner_id,steward_type,steward_id,admission_spec_revision,created_at)
		VALUES('${WORK_ITEM_ID}','${ORG_ID}',$1,'Agent run','Fix the flaky test','coding','proposed',$2,$3,'tedi','${STARTER_TEDI_ID}','test','2026-11-19T00:00:00.000Z')`,
		[
			unfiled ? null : PROJECT_ID,
			unfiled ? null : "tedi",
			unfiled ? null : STARTER_TEDI_ID,
		],
	);
	const base = {
		db: core.db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		url: new URL("https://api.tedix.test/rpc/workItems"),
	};
	const runtimeClient = (
		tediId: string,
		organizationId = ORG_ID,
		scopes: readonly string[] = TEDI_RUNTIME_SERVICE_BINDING_SCOPES,
	) =>
		createRouterClient(router, {
			context: {
				...base,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": organizationId,
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Caller": "brain-bridge",
					"X-Tedix-Caller-Source": "http-platform-client",
					"X-Tedix-Tedi-Scopes": scopes.join(" "),
				}),
			} as BaseContext,
		});
	const startRun = () =>
		sql.exec(
			`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('${ATTEMPT_ID}','${WORK_ITEM_ID}','${ORG_ID}','external_agent','codex','session','codex:session','running',1,'2026-11-19T00:00:00.000Z','2026-11-19T00:00:00.000Z','${new Date(Date.now() + 300_000).toISOString()}')`,
		);
	const seedAgentRun = () =>
		sql.exec(
			`UPDATE work_items SET executor_type='external_agent', executor_id='codex', source_session_key='agent:main:chat-7', metadata='{"source":"tedi.start_agent_run"}', created_at='${new Date().toISOString()}' WHERE id='${WORK_ITEM_ID}'`,
		);
	const withoutScope = (scope: string) =>
		runtimeClient(
			STARTER_TEDI_ID,
			ORG_ID,
			TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter((held) => held !== scope),
		);
	return {
		sql,
		runtimeClient,
		startRun,
		seedAgentRun,
		withoutScope,
		starter: runtimeClient(STARTER_TEDI_ID),
		bystander: runtimeClient(BYSTANDER_TEDI_ID),
		outsider: runtimeClient(OUTSIDER_TEDI_ID, OTHER_ORG_ID),
		outsiderInOrg: runtimeClient(OUTSIDER_TEDI_ID),
	};
}

const acceptance = {
	id: WORK_ITEM_ID,
	acceptanceContract: { version: 1 as const, doneLooksLike: "The test passes" },
};
const run = { id: WORK_ITEM_ID };
const forbidden = { code: "FORBIDDEN" };

it("returns only the supervising tedi's current local result and scoped screenshots", async () => {
	const { sql, starter, bystander, startRun } = await fixture();
	await startRun();
	const deviceId = "00000000-0000-4000-8000-000000000310";
	const screenshotId = "00000000-0000-4000-8000-000000000311";
	const wrongWorkspaceId = "00000000-0000-4000-8000-000000000312";
	const resourceId = "00000000-0000-4000-8000-000000000313";
	const uri = `tedix://workspaces/${PROJECT_ID}/files/${resourceId}`;
	await sql.query(
		"UPDATE work_items SET executor_type = 'external_agent', metadata = $1 WHERE id = $2",
		[
			JSON.stringify({
				source: "tedi.start_agent_run",
				localDesktop: {
					machine: "Studio",
					deviceId,
					capability: "browser",
					workspaceId: PROJECT_ID,
				},
			}),
			WORK_ITEM_ID,
		],
	);
	const insert = (evidenceId: string, evidenceUri: string) =>
		sql.query(
			`INSERT INTO work_evidence
		(id, work_item_id, org_id, attempt_id, claim_key, kind, uri, submitted_by_type, submitted_by_id, submitted_at)
		VALUES ($1, '${WORK_ITEM_ID}', '${ORG_ID}', '${ATTEMPT_ID}', '${AGENT_RUN_SCREENSHOT_CLAIM}', 'screenshot', $2, 'external_agent', 'codex', '2026-11-19T00:00:00.000Z')`,
			[evidenceId, evidenceUri],
		);
	await insert(screenshotId, uri);
	await insert(
		wrongWorkspaceId,
		`tedix://workspaces/${OTHER_ORG_ID}/files/${resourceId}`,
	);
	await sql.query(
		`UPDATE work_attempts
			SET runtime_state = 'finished', outcome = 'succeeded', finished_at = $1,
				summary = $2, version = version + 1 WHERE id = $3`,
		[new Date().toISOString(), "Status page says Operational", ATTEMPT_ID],
	);
	await expect(starter.listAttemptSteps(run)).resolves.toMatchObject({
		desktopResult: {
			outcome: "succeeded",
			summary: "Status page says Operational",
			screenshots: [{ id: screenshotId, uri }],
		},
	});
	await expect(bystander.listAttemptSteps(run)).rejects.toMatchObject(
		forbidden,
	);
	const preview = { ...run, agentRunScreenshot: true };
	await expect(
		bystander.previewEvidence({ ...preview, evidenceId: screenshotId }),
	).rejects.toMatchObject(forbidden);
	await expect(
		starter.previewEvidence({ ...preview, evidenceId: wrongWorkspaceId }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("lets only the opted-in project lead route and resolve routine proposals", async () => {
	const { sql, runtimeClient } = await fixture({ unfiled: true });
	await sql.query("UPDATE projects SET lead_tedi_id = $1 WHERE id = $2", [
		STARTER_TEDI_ID,
		PROJECT_ID,
	]);
	const setTriageMetadata = (metadata: string) =>
		sql.query("UPDATE projects SET metadata = $1 WHERE id = $2", [
			metadata,
			PROJECT_ID,
		]);
	const grantExecutors = (executors: string[]) =>
		setTriageMetadata(
			JSON.stringify({
				workTriage: { version: 1, tediId: STARTER_TEDI_ID, executors },
			}),
		);
	await grantExecutors(["codex"]);
	const scopes = [
		...TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
			(scope) => scope !== "work:accept",
		),
		"mcp:work.read",
		"mcp:messaging.write",
	];
	const starter = runtimeClient(STARTER_TEDI_ID, ORG_ID, scopes);
	const bystander = runtimeClient(BYSTANDER_TEDI_ID, ORG_ID, scopes);
	const route = {
		id: WORK_ITEM_ID,
		projectId: PROJECT_ID,
		expectedWorkItemVersion: 1,
		executorReference: { type: "external_agent" as const, id: "codex" },
	};
	const triageAccept = {
		id: WORK_ITEM_ID,
		expectedWorkItemVersion: 2,
		doneLooksLike: "The test passes",
	};
	await expect(starter.listTriage({})).resolves.toMatchObject({
		routingProjects: [{ id: PROJECT_ID, executors: ["codex"] }],
	});
	await expect(bystander.listTriage({})).resolves.toMatchObject({
		routingProjects: [],
	});
	await expect(bystander.updateSpecification(route)).rejects.toMatchObject(
		forbidden,
	);
	await expect(
		starter.updateSpecification({
			...route,
			executorReference: { type: "external_agent", id: "devin" },
		}),
	).rejects.toMatchObject(forbidden);
	await expect(
		starter.updateSpecification({ ...route, riskLevel: "low" }),
	).rejects.toMatchObject(forbidden);
	await expect(starter.updateSpecification(route)).resolves.toMatchObject({
		projectId: PROJECT_ID,
		accountableOwnerId: STARTER_TEDI_ID,
		executorId: "codex",
	});
	await expect(bystander.acceptTriage(triageAccept)).rejects.toMatchObject(
		forbidden,
	);
	await setTriageMetadata("{}");
	await expect(starter.acceptTriage(triageAccept)).rejects.toMatchObject(
		forbidden,
	);
	await grantExecutors(["devin"]);
	await expect(starter.acceptTriage(triageAccept)).rejects.toMatchObject(
		forbidden,
	);
	await grantExecutors(["codex"]);
	await expect(
		starter.acceptTriage({ ...triageAccept, expectedWorkItemVersion: 1 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(starter.acceptTriage(triageAccept)).resolves.toMatchObject({
		disposition: "accepted",
	});

	const ownedBy = (id: string, owner: string) =>
		sql.query(
			"INSERT INTO work_items(id,org_id,project_id,title,work_kind,disposition,risk_level,accountable_owner_type,accountable_owner_id,executor_type,executor_id,admission_spec_revision,created_at) VALUES($1,$2,$3,$4,'coding','proposed','medium','user',$5,'external_agent','codex','test','2026-12-16')",
			[id, ORG_ID, PROJECT_ID, "Owner proposal", owner],
		);
	const ownerAccept = (id: string) => ({
		id,
		expectedWorkItemVersion: 1,
		doneLooksLike: "The test passes",
	});
	const OWNER_ITEM_ID = "00000000-0000-4000-8000-000000000320";
	const STRANGER_ITEM_ID = "00000000-0000-4000-8000-000000000321";
	await ownedBy(OWNER_ITEM_ID, "project-owner");
	await ownedBy(STRANGER_ITEM_ID, "someone-else");
	// Without a project owner the user-owned proposal stays out of reach.
	await expect(
		starter.acceptTriage(ownerAccept(OWNER_ITEM_ID)),
	).rejects.toMatchObject(forbidden);
	await sql.query("UPDATE projects SET owner_user_id = $1 WHERE id = $2", [
		"project-owner",
		PROJECT_ID,
	]);
	await expect(
		starter.acceptTriage(ownerAccept(STRANGER_ITEM_ID)),
	).rejects.toMatchObject(forbidden);
	await expect(
		starter.acceptTriage(ownerAccept(OWNER_ITEM_ID)),
	).resolves.toMatchObject({
		disposition: "accepted",
		accountableOwnerType: "user",
		accountableOwnerId: "project-owner",
	});

	await sql.query(
		"INSERT INTO work_items(id,org_id,title,work_kind,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision,created_at) VALUES($1,$2,$3,'coding','proposed','tedi',$4,'test','2026-11-28')",
		[DUPLICATE_ID, ORG_ID, "Same flaky test", BYSTANDER_TEDI_ID],
	);
	const duplicate = {
		id: DUPLICATE_ID,
		duplicateOfWorkItemId: WORK_ITEM_ID,
		reason: "Identical failing test and revision.",
	};
	await expect(starter.markDuplicate(duplicate)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await sql.query(
		"UPDATE work_items SET accountable_owner_id=NULL, accountable_owner_type=NULL WHERE id=$1",
		[DUPLICATE_ID],
	);
	await expect(starter.markDuplicate(duplicate)).resolves.toMatchObject({
		disposition: "cancelled",
	});

	// The original lives in an ungranted factory project. Closing the
	// duplicate must use its own project's grant and preserve the original.
	// The duplicate is fresh so the lead's 7-day stale-cancellation path
	// cannot close it instead.
	const factoryProjectId = "00000000-0000-4000-8000-000000000308";
	const filedDuplicateId = "00000000-0000-4000-8000-000000000309";
	await sql.exec(`
		INSERT INTO projects(id,org_id,key,name,status,metadata,created_at)
			VALUES('${factoryProjectId}','${ORG_ID}','FACTORY','Factory','active','{}','2026-11-19');
		UPDATE work_items SET project_id='${factoryProjectId}', disposition='completed', accountable_owner_id='${BYSTANDER_TEDI_ID}', admission_spec_revision='test-factory', version=version+1 WHERE id='${WORK_ITEM_ID}';
		INSERT INTO work_items(id,org_id,project_id,title,work_kind,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision,created_at)
			VALUES('${filedDuplicateId}','${ORG_ID}','${PROJECT_ID}','Duplicate factory report','coding','proposed','tedi','${STARTER_TEDI_ID}','test','${new Date().toISOString()}');
	`);
	const factoryDuplicate = { ...duplicate, id: filedDuplicateId };
	await expect(starter.markDuplicate(factoryDuplicate)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await sql.query("UPDATE work_items SET accountable_owner_id=$1 WHERE id=$2", [
		STARTER_TEDI_ID,
		WORK_ITEM_ID,
	]);
	await expect(starter.markDuplicate(factoryDuplicate)).resolves.toMatchObject({
		disposition: "cancelled",
		projectId: PROJECT_ID,
	});
	expect(
		(
			await sql.query(
				"SELECT disposition, project_id FROM work_items WHERE id=$1",
				[WORK_ITEM_ID],
			)
		).rows[0],
	).toEqual({ disposition: "completed", project_id: factoryProjectId });
});

describe("agent runs through the tedi runtime service binding", () => {
	it("lets the starting tedi accept its task and read back a follow-up", async () => {
		const { starter, startRun } = await fixture();
		await expect(starter.accept(acceptance)).resolves.toMatchObject({
			disposition: "accepted",
		});

		await startRun();
		await starter.sendAttemptMessage({ ...run, body: "Also update the guide" });
		await expect(starter.listAttemptSteps(run)).resolves.toMatchObject({
			attemptId: ATTEMPT_ID,
			live: true,
			messages: [
				{
					kind: "follow_up",
					body: "Also update the guide",
					senderType: "tedi",
					senderId: STARTER_TEDI_ID,
				},
			],
		});
	});

	it("starts a run from the turn of a tedi a person picked in the chat", async () => {
		const { sql, starter } = await fixture();
		// The task the chat made for this very turn, keyed by the turn's run id.
		await sql.exec(
			`INSERT INTO work_items(id,org_id,title,work_kind,disposition,accountable_owner_type,accountable_owner_id,steward_type,steward_id,source_session_key,source_intent_id,admission_spec_revision,created_at)
				VALUES('00000000-0000-4000-8000-000000000306','${ORG_ID}','Picked tedi turn','operations','accepted','tedi','${STARTER_TEDI_ID}','system','home','home:os:chat-7','turn-run-7','test','2026-11-19T00:00:00.000Z')`,
		);
		const start = (sourceIntentId: string) =>
			starter.create({
				title: "Fix the date filter",
				description: "The date filter drops the last day.",
				workKind: "coding",
				riskLevel: "medium",
				priority: "normal",
				accountableOwnerType: "tedi",
				accountableOwnerId: STARTER_TEDI_ID,
				stewardType: "tedi",
				stewardId: STARTER_TEDI_ID,
				workClass: "maintenance",
				purposeExceptionExpiresAt: new Date(
					Date.now() + 86_400_000,
				).toISOString(),
				projectId: PROJECT_ID,
				sourceSessionKey: "home:os:chat-7",
				sourceIntentId,
				executorReference: { type: "external_agent", id: "codex" },
				provenance: { source: "tedi.start_agent_run", runId: "turn-run-7" },
				metadata: {
					source: "tedi.start_agent_run",
					homeRunId: "turn-run-7",
					purposeContext: "tedi_task",
				},
			});

		// A key another task already holds is refused with a reason, not a 500.
		await expect(start("turn-run-7")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const created = await start("turn-run-7:start_agent_run:call-1");
		expect(created).toMatchObject({
			disposition: "proposed",
			executorType: "external_agent",
			executorId: "codex",
			dispatchState: "ready",
		});
		await expect(
			starter.accept({ ...acceptance, id: created.id }),
		).resolves.toMatchObject({ disposition: "accepted" });
	});

	it("refuses each call when the runtime's list loses the scope that call needs", async () => {
		const { withoutScope, startRun } = await fixture();
		await expect(
			withoutScope("work:accept").accept(acceptance),
		).rejects.toMatchObject({
			...forbidden,
			message: expect.stringContaining("work:accept"),
		});
		await startRun();
		const noSteer = withoutScope(WORK_RUN_STEER_SCOPE);
		for (const refused of [
			() => noSteer.listAttemptSteps(run),
			() => noSteer.sendAttemptMessage({ ...run, body: "Hi" }),
			() => noSteer.stopAttempt(run),
		]) {
			await expect(refused()).rejects.toMatchObject({
				...forbidden,
				message: expect.stringContaining("Delegated service-binding scope"),
			});
		}
	});

	it("keeps another organization's tedi out of the task and its run", async () => {
		const { outsider, outsiderInOrg, startRun } = await fixture();
		await startRun();
		await expect(outsider.listAttemptSteps(run)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		// Naming the task's organization does not grant the tedi membership.
		for (const [client, refusal] of [
			[outsider, { code: "NOT_FOUND" }],
			[outsiderInOrg, forbidden],
		] as const) {
			await expect(client.accept(acceptance)).rejects.toMatchObject(refusal);
			await expect(
				client.sendAttemptMessage({ ...run, body: "Hi" }),
			).rejects.toMatchObject(refusal);
			await expect(client.stopAttempt(run)).rejects.toMatchObject(refusal);
		}
	});

	it("lists a tedi's own runs with the reason one is not running, and no other tedi's", async () => {
		const {
			sql,
			starter,
			bystander,
			outsider,
			outsiderInOrg,
			withoutScope,
			seedAgentRun,
			startRun,
		} = await fixture();
		await seedAgentRun();
		const activeRuns = async () => (await starter.listAgentRuns({})).runs;
		const expectReason = async (code: string) =>
			expect(await activeRuns()).toMatchObject([{ reason: { code } }]);
		await expectReason("not_accepted");
		await starter.accept(acceptance);
		await expectReason("not_ready");
		await sql.exec(
			`UPDATE work_items SET work_class='maintenance', purpose_exception_expires_at='${new Date(Date.now() + 86_400_000).toISOString()}'`,
		);
		await expectReason("no_runner");
		const reportedAt = new Date().toISOString();
		await sql.exec(
			`INSERT INTO dispatcher_health_reports(org_id,reporter_id,executor,lane,running,observed_at,reported_at) VALUES('${ORG_ID}','machine','codex','lane',true,'${reportedAt}','${reportedAt}')`,
		);
		const skipReason = "Work has no ready coordinator selection";
		const storeSkips = (workItemId: string, observedAt: string) =>
			sql.query("UPDATE dispatcher_health_reports SET duty = $1", [
				JSON.stringify({
					skips: {
						observedAt,
						entries: [{ workItemId, reason: skipReason, since: reportedAt }],
					},
				}),
			]);
		await storeSkips(ATTEMPT_ID, reportedAt);
		await expectReason("queued");
		await storeSkips(
			WORK_ITEM_ID,
			new Date(Date.now() - 360_000).toISOString(),
		);
		await expectReason("queued");
		await storeSkips(WORK_ITEM_ID, reportedAt);
		await sql.exec("UPDATE dispatcher_health_reports SET executor='opencode'");
		await expectReason("no_runner");
		await sql.exec("UPDATE dispatcher_health_reports SET executor='any-local'");
		expect(await activeRuns()).toMatchObject([
			{
				reason: {
					code: "runner_skipped",
					detail: expect.stringContaining(skipReason),
				},
				unknown: null,
			},
		]);
		// A hold with its stored reason wins over everything else.
		await sql.exec(
			`UPDATE work_items SET dispatch_state='held', metadata=metadata || '{"laneDispatch":{"reason":"Needs the owner"}}'::jsonb`,
		);
		expect(await activeRuns()).toMatchObject([
			{ reason: { code: "held", detail: "Needs the owner" } },
		]);
		// Start from ready again so only the chat stop can create the hold.
		await sql.exec(
			"UPDATE work_items SET dispatch_state='ready', metadata=metadata - 'laneDispatch'",
		);
		await startRun();
		await starter.stopAttempt(run);
		expect(await activeRuns()).toMatchObject([
			{ state: "running", attemptId: ATTEMPT_ID, reason: null },
		]);
		await sql.exec(
			`UPDATE work_attempts SET runtime_state='cancelled', outcome='cancelled', finished_at='${reportedAt}', summary='Stopped', version=version+1`,
		);
		expect(await starter.getReadiness(run)).toMatchObject({
			ready: false,
			state: "evaluation_required",
			reasons: [{ detail: expect.stringContaining("asked to stop this run") }],
		});
		await expect(
			starter.updateSpecification({
				id: WORK_ITEM_ID,
				laneDispatch: { state: "ready" },
			}),
		).rejects.toThrow("A person must choose a new dispatch plan");
		expect(await activeRuns()).toEqual([]);
		expect(
			(await starter.listAgentRuns({ state: "ended" })).runs,
		).toMatchObject([
			{
				state: "ended",
				outcome: "cancelled",
				reason: {
					code: "stopped",
					detail: expect.stringContaining(STARTER_TEDI_ID),
				},
			},
		]);

		await expect(
			bystander.listAgentRuns({ state: "all", tediId: STARTER_TEDI_ID }),
		).resolves.toMatchObject({ runs: [] });
		await expect(
			outsider.listAgentRuns({ state: "all" }),
		).resolves.toMatchObject({ runs: [] });
		await expect(
			outsiderInOrg.listAgentRuns({ state: "all" }),
		).rejects.toMatchObject(forbidden);
		await expect(
			withoutScope(WORK_RUN_STEER_SCOPE).listAgentRuns({}),
		).rejects.toMatchObject(forbidden);
	});

	it("lets only the starting tedi tell the person about its run, once in five minutes", async () => {
		const {
			sql,
			starter,
			bystander,
			outsider,
			outsiderInOrg,
			withoutScope,
			seedAgentRun,
		} = await fixture();
		const update = { ...run, message: "The run waits for a machine." };
		// Not an agent run yet: a task the tedi merely stewards gets no update.
		await expect(starter.tellPersonAboutAgentRun(update)).rejects.toMatchObject(
			forbidden,
		);
		await seedAgentRun();
		await expect(
			outsider.tellPersonAboutAgentRun(update),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const client of [
			bystander,
			outsiderInOrg,
			withoutScope(WORK_RUN_STEER_SCOPE),
		]) {
			await expect(
				client.tellPersonAboutAgentRun(update),
			).rejects.toMatchObject(forbidden);
		}
		expect(chat.tedi).not.toHaveBeenCalled();
		expect(chat.home).not.toHaveBeenCalled();

		await starter.tellPersonAboutAgentRun(update);
		expect(chat.tedi.mock.calls[0]).toMatchObject([
			expect.anything(),
			{
				tediId: STARTER_TEDI_ID,
				conversationId: "agent:main:chat-7",
				content: expect.stringContaining(update.message),
			},
			"agent-run-update",
		]);
		await expect(
			starter.tellPersonAboutAgentRun(update),
		).resolves.toMatchObject({
			status: "too_soon",
		});
		expect(chat.tedi).toHaveBeenCalledTimes(1);

		// A run started by a tedi the person picked in the chat reports to Home
		// in that chat, the same way its end is reported.
		await sql.exec(
			`UPDATE work_items SET source_session_key='home:person:thread', metadata=metadata - 'agentRunUpdateAt'`,
		);
		await starter.tellPersonAboutAgentRun(update);
		expect(chat.home.mock.calls[0]).toMatchObject([
			expect.anything(),
			{ organizationId: ORG_ID, conversationId: "home:person:thread" },
			{ agentRunUpdate: true },
		]);
	});

	it("does not let the runtime report runner steps or read the CLI board", async () => {
		const { starter, startRun } = await fixture();
		await startRun();
		await expect(
			starter.appendAttemptSteps({
				...run,
				attemptId: ATTEMPT_ID,
				steps: [],
			}),
		).rejects.toMatchObject({
			...forbidden,
			message: expect.stringContaining("mcp:work.write"),
		});
		await expect(starter.listCliProjection({})).rejects.toMatchObject(
			forbidden,
		);
	});
});
