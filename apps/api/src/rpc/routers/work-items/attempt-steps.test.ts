import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import { configureLogStore } from "@tedix/db/log-stores";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { workAttemptSteps } from "@tedix/db/schema/work-attempt-activity";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { migratedCoreFixture } from "../../../../test/core-postgres";
import { installOrganizationLogFixture } from "../../../../test/organization-log-fixture";
import { buildDecisionCommentInput } from "../../../services/decision-answer-board-inputs";
import { deliverWorkAttemptStepPush } from "../../../services/work-coding-push";
import type { BaseContext } from "../../orpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	listEventsProcedure,
	listEvidenceProcedure,
} from "./work-item-evidence";
import { listAttemptProjectionProcedure } from "./factory-projections";
import { getReadinessProcedure } from "./work-item-readiness";
import {
	appendAttemptStepsProcedure,
	copySettledAttemptStepsProcedure,
	listAttemptStepsProcedure,
	sendAttemptMessageProcedure,
	stopAttemptProcedure,
} from "./attempt-steps";

const native = vi.hoisted(() => ({
	lease: vi.fn(),
	findRun: vi.fn(),
	steer: vi.fn(),
	stop: vi.fn(),
}));

vi.mock("@tedix/db/queries/workstation-lease-bundle", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getWorkstationInspectionAuthority: native.lease,
}));
vi.mock("@tedix/db/queries/kernel-run-reads", async (original) => ({
	...(await original<Record<string, unknown>>()),
	findKernelRuntimeRunByChild: native.findRun,
}));
vi.mock("../kernel-runtime/run-steering", async (original) => ({
	...(await original<Record<string, unknown>>()),
	controlHomeRunSteering: native.steer,
}));
vi.mock("../kernel-runtime/delegation-runners", async (original) => ({
	...(await original<Record<string, unknown>>()),
	kernelChildStopper: native.stop,
}));
vi.mock("../../../services/work-coding-push", () => ({
	deliverWorkAttemptStepPush: vi.fn(),
}));

const org = "11111111-1111-4111-8111-111111111111";
const otherOrg = "22222222-2222-4222-8222-222222222222";
const work = "33333333-3333-4333-8333-333333333333";
const attempt = "44444444-4444-4444-8444-444444444444";
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	vi.resetAllMocks();
});

async function fixture() {
	const core = await migratedCoreFixture();
	const sql = core.engine;
	// Seeds write a running Attempt directly; admission is not under test here.
	await sql.exec(
		"DROP TRIGGER work_attempt_admission_insert_guard ON work_attempts",
	);
	const expiresAt = new Date(Date.now() + 300_000).toISOString();
	await sql.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example'),('${otherOrg}','Other','other');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES
			('m1','${org}','owner','owner@example.test','owner','active'),
			('m2','${org}','member','member@example.test','member','active'),
			('m3','${otherOrg}','outsider','outsider@example.test','owner','active');
		${signInIdentities({ owner: "owner-subject", member: "member-subject", outsider: "outsider-subject" })}
		INSERT INTO tedis(id,organization_id,name,slug) VALUES
			('runner','${org}','Runner','runner'),
			('steward','${org}','Steward','steward'),
			('bystander','${org}','Bystander','bystander');
		INSERT INTO work_items(id,org_id,title,disposition,steward_type,steward_id,created_at,admission_spec_revision) VALUES('${work}','${org}','Steered task','accepted','tedi','steward','2026-10-19T00:00:00.000Z','test');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES('${attempt}','${work}','${org}','tedi','runner','running',1,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z','${expiresAt}','{"lane":true}');`);
	const db = core.db;
	const base = { db, organizationId: org, headers: new Headers() };
	const person = (sub: string, organizationId = org) =>
		({
			...base,
			organizationId,
			authType: "user",
			user: { sub },
		}) as BaseContext;
	const tedi = (tediId: string) =>
		({ ...base, authType: "tedi", tediId }) as BaseContext;
	return { sql, person, tedi, expiresAt };
}

function call<Input, Output>(
	procedure: {
		"~orpc": { handler?: (options: never) => Output | Promise<Output> };
	},
	context: BaseContext,
	input: Input,
) {
	return Promise.resolve().then(() =>
		procedure["~orpc"].handler!({
			context,
			input,
			path: [],
			procedure,
			signal: undefined,
			lastEventId: undefined,
		} as never),
	);
}

describe("run log and steering", () => {
	async function workstationFixture() {
		const { sql, person } = await fixture();
		const homeRun = {
			id: "home-run",
			organizationId: org,
			delegatedTediId: "runner",
			childRunId: "runner:run",
			childConversationId: "runner-conversation",
			metadata: { workItemId: work },
		};
		await sql.query(
			"UPDATE work_attempts SET run_id = $1, metadata = '{}', version = version + 1 WHERE id = $2",
			[homeRun.childRunId, attempt],
		);
		native.lease.mockResolvedValue({ workstationLease: { id: "lease" } });
		native.findRun.mockResolvedValue(homeRun);
		const owner = {
			...person("owner-subject"),
			userRole: "owner",
			env: { TEDI_SERVICE: {} },
		} as BaseContext;
		return { sql, owner, person, homeRun };
	}

	const feedback = {
		id: work,
		attemptId: attempt,
		repositoryFeedbackRequestId: "55555555-5555-4555-8555-555555555555",
		body: "In src/guide.ts:12, handle the empty result.",
	};
	const queuedReceipt = {
		id: `work-feedback:${feedback.repositoryFeedbackRequestId}`,
		content: feedback.body,
		status: "queued",
	};

	it("shows queued repository feedback once and applies it only on the exact native receipt", async () => {
		const { owner, sql } = await workstationFixture();
		const read = () =>
			call(listAttemptStepsProcedure, owner, { id: work, attemptId: attempt });
		native.steer.mockResolvedValue([queuedReceipt]);
		await expect(read()).resolves.toMatchObject({
			capabilities: { repositoryFeedback: true },
		});
		const sent = await call(sendAttemptMessageProcedure, owner, feedback);
		expect(sent).toMatchObject({
			id: feedback.repositoryFeedbackRequestId,
			body: feedback.body,
			deliveredAt: expect.any(String),
			appliedAt: null,
		});
		native.steer.mockResolvedValue([
			{ ...queuedReceipt, status: "read", content: "other body" },
		]);
		await expect(read()).resolves.toMatchObject({ messages: [sent] });

		native.steer.mockResolvedValue([
			{ ...queuedReceipt, status: "read" },
			{ id: "unrelated", content: "private native steer", status: "read" },
		]);
		await sql.exec(
			"UPDATE work_attempts SET outcome = 'succeeded', runtime_state = 'finished', finished_at = '2026-10-19T00:01:00.000Z', version = version + 1",
		);
		const finished = await read();
		expect(finished.capabilities?.repositoryFeedback).toBeUndefined();
		expect(finished.messages).toEqual([
			{ ...sent, appliedAt: expect.any(String) },
		]);
		expect(
			(await sql.query("SELECT applied_at FROM work_attempt_messages")).rows[0]
				?.applied_at,
		).toBe(finished.messages[0]?.appliedAt);
	});

	it("does not forward feedback for stale or mismatched attempts and refuses ordinary follow-ups no runner collects", async () => {
		const { owner, homeRun, sql } = await workstationFixture();
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				...feedback,
				attemptId: feedback.repositoryFeedbackRequestId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		native.findRun.mockResolvedValue({
			...homeRun,
			runtimeMetadata: { workItemId: otherOrg },
		});
		await expect(
			call(listAttemptStepsProcedure, owner, { id: work }),
		).resolves.not.toMatchObject({
			capabilities: { repositoryFeedback: true },
		});
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				id: work,
				body: "Ordinary follow-up",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(native.steer).not.toHaveBeenCalled();
		expect(
			(
				await sql.query(
					"SELECT count(*)::int AS count FROM work_attempt_messages",
				)
			).rows[0]?.count,
		).toBe(0);
	});

	it("refuses native delivery when the Attempt settles after the receipt row is stored", async () => {
		const { owner, sql } = await workstationFixture();
		await sql.exec(`
			CREATE FUNCTION settle_attempt_after_queue_fn() RETURNS trigger
			LANGUAGE plpgsql AS $$ BEGIN
				UPDATE work_attempts SET outcome = 'succeeded', runtime_state = 'finished',
					finished_at = '2026-10-19T00:01:00.000Z', version = version + 1
				WHERE id = NEW.attempt_id;
				RETURN NEW;
			END $$;
			CREATE TRIGGER settle_attempt_after_queue AFTER INSERT ON work_attempt_messages
			FOR EACH ROW EXECUTE FUNCTION settle_attempt_after_queue_fn();
		`);
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(native.steer).not.toHaveBeenCalled();
	});

	it("retains the same draft id when native feedback delivery is unconfirmed", async () => {
		const { owner, sql, person } = await workstationFixture();
		await expect(
			call(sendAttemptMessageProcedure, person("member-subject"), feedback),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		native.steer
			.mockRejectedValueOnce(new Error("transport was interrupted"))
			.mockResolvedValue([queuedReceipt]);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn).toHaveBeenCalledWith(
			"work_attempt_feedback_delivery_failed",
			expect.objectContaining({ error: "transport was interrupted" }),
		);
		const messages = async () =>
			(
				await sql.query(
					"SELECT id, delivered_at, applied_at FROM work_attempt_messages",
				)
			).rows;
		expect(await messages()).toMatchObject([
			{
				id: feedback.repositoryFeedbackRequestId,
				delivered_at: null,
				applied_at: null,
			},
		]);
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).resolves.toMatchObject({
			id: feedback.repositoryFeedbackRequestId,
			deliveredAt: expect.any(String),
			appliedAt: null,
		});
		expect(await messages()).toHaveLength(1);
	});

	it("warns when step push delivery fails without failing the append", async () => {
		const { sql, tedi } = await fixture();
		await sql.query(
			"UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'owner' WHERE id = $1",
			[work],
		);
		const error = new Error("push transport unavailable");
		vi.mocked(deliverWorkAttemptStepPush).mockRejectedValueOnce(error);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const background: Promise<unknown>[] = [];
		const context = {
			...tedi("runner"),
			waitUntil: (task: Promise<unknown>) => {
				background.push(task);
			},
		};

		await expect(
			call(appendAttemptStepsProcedure, context, {
				id: work,
				attemptId: attempt,
				steps: [
					{ seq: 0, at: 1, kind: "file_change", text: "Updated guide.md" },
				],
			}),
		).resolves.toMatchObject({ accepted: 1 });
		await Promise.all(background);
		expect(warn).toHaveBeenCalledWith("work_attempt_step_push_failed", {
			attemptId: attempt,
			error: error.message,
		});
	});

	it("delivers an owner's follow-up to the runner and shows it in the log", async () => {
		const { person, tedi } = await fixture();
		const sent = await call(
			sendAttemptMessageProcedure,
			person("owner-subject"),
			{
				id: work,
				body: "Also update the guide",
			},
		);
		expect(sent).toMatchObject({
			kind: "follow_up",
			senderType: "user",
			senderId: "owner",
			deliveredAt: null,
		});
		const report = await call(appendAttemptStepsProcedure, tedi("runner"), {
			id: work,
			attemptId: attempt,
			steps: [{ seq: 0, at: 1, kind: "started", text: "codex" }],
		});
		expect(report).toMatchObject({
			accepted: 1,
			pending: [{ id: sent.id, kind: "follow_up" }],
		});
		const log = await call(
			listAttemptStepsProcedure,
			person("member-subject"),
			{
				id: work,
				limit: 200,
			},
		);
		expect(log).toMatchObject({
			attemptId: attempt,
			live: true,
			steps: [{ seq: 0, at: 1, kind: "started", text: "codex" }],
			messages: [{ id: sent.id, appliedAt: null }],
		});
		expect(log.messages[0]?.deliveredAt).not.toBeNull();
	});

	it("hands a recorded decision answer to the runner and accepts its receipt", async () => {
		const { sql, tedi } = await fixture();
		await sql.query(
			"UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'owner' WHERE id = $1",
			[work],
		);
		const runner = tedi("runner");
		// Through the router, so the contract checks the input and the reply.
		const client = createRouterClient(
			{ appendAttemptSteps: appendAttemptStepsProcedure },
			{
				context: {
					...runner,
					env: {} as CloudflareEnv,
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": "runner",
					}),
					tediScopes: ["mcp:work.write"],
				},
			},
		);
		const answerId = "55555555-5555-4555-8555-555555555555";
		for (const questionId of [
			"66666666-6666-4666-8666-666666666666",
			`lane-failure-limit:${work}:3`,
		]) {
			const comment = await addWorkItemComment(
				runner.db,
				buildDecisionCommentInput(
					questionId,
					{
						kind: "answer",
						responseId: answerId,
						responseKind: "answer",
						body: "Run it again",
						at: new Date().toISOString(),
					},
					{
						orgId: org,
						workItemId: work,
						personId: "owner",
						sentence: "Run it again",
					},
				),
			);
			const report = { id: work, attemptId: attempt, steps: [] };
			await expect(client.appendAttemptSteps(report)).resolves.toMatchObject({
				pending: [{ id: comment.id, kind: "follow_up" }],
			});
			await expect(
				client.appendAttemptSteps({
					...report,
					appliedMessageIds: [comment.id],
				}),
			).resolves.toMatchObject({ pending: [] });
		}
	});

	it("refuses question steps so asks use the canonical Interaction", async () => {
		const { person, tedi } = await fixture();
		await expect(
			call(appendAttemptStepsProcedure, tedi("runner"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "question", text: "Which table?" }],
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("canonical Work Interaction"),
		});
		expect(
			(
				await call(listAttemptStepsProcedure, person("owner-subject"), {
					id: work,
				})
			).steps,
		).toEqual([]);
	});

	it("lets only the Work Item's owner or steward send or stop", async () => {
		const { person, tedi } = await fixture();
		for (const caller of [
			person("member-subject"),
			tedi("bystander"),
			// The agent doing the run cannot steer it.
			tedi("runner"),
		]) {
			await expect(
				call(sendAttemptMessageProcedure, caller, { id: work, body: "Hi" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				call(stopAttemptProcedure, caller, { id: work }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});

	it("fences chat stop to its selected Attempt and records only one stop", async () => {
		const { person } = await fixture();
		const caller = person("owner-subject");
		await expect(
			call(stopAttemptProcedure, caller, {
				id: work,
				attemptId: "55555555-5555-4555-8555-555555555555",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(stopAttemptProcedure, caller, { id: work, attemptId: attempt }),
		).resolves.toMatchObject({ kind: "stop", appliedAt: null });
		await expect(
			call(stopAttemptProcedure, caller, { id: work, attemptId: attempt }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const run = await call(listAttemptStepsProcedure, caller, { id: work });
		expect(run.messages.map((message) => message.kind)).toEqual(["stop"]);
	});

	it("stops the linked native tedi run, without exposing follow-ups or claiming an unconfirmed stop", async () => {
		const { sql, person } = await fixture();
		const caller = person("owner-subject");
		const target = { id: work, attemptId: attempt };
		const childRunId = "runner:mcp:task-turn";
		await sql.query(
			"UPDATE work_attempts SET run_id = $1, metadata = '{}', version = version + 1 WHERE id = $2",
			[childRunId, attempt],
		);
		const delegatedRun = {
			id: "home-run",
			organizationId: org,
			delegatedTediId: "runner",
			childRunId,
			childConversationId: "tedi-conversation",
		};
		expect(await call(listAttemptStepsProcedure, caller, target)).toMatchObject(
			{
				live: true,
				capabilities: { stop: true, followUp: false, interrupt: false },
			},
		);
		await expect(
			call(sendAttemptMessageProcedure, caller, { ...target, body: "Hi" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		native.findRun.mockResolvedValueOnce({
			...delegatedRun,
			metadata: { workItemId: otherOrg },
		});
		await expect(
			call(stopAttemptProcedure, caller, target),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(native.stop).not.toHaveBeenCalled();

		native.findRun.mockResolvedValue({
			...delegatedRun,
			metadata: { workItemId: work },
		});
		native.stop.mockResolvedValueOnce({ outcome: "failed" });
		await expect(
			call(stopAttemptProcedure, caller, target),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(await call(listAttemptStepsProcedure, caller, target)).toMatchObject(
			{
				live: true,
				messages: [],
			},
		);

		native.stop.mockResolvedValueOnce({ outcome: "succeeded" });
		await expect(
			call(stopAttemptProcedure, caller, target),
		).resolves.toMatchObject({ kind: "stop" });
		expect(native.stop).toHaveBeenLastCalledWith(
			expect.objectContaining({
				organizationId: org,
				delegatedTediId: "runner",
				childRunId,
				childConversationId: "tedi-conversation",
			}),
		);
		expect(await call(listAttemptStepsProcedure, caller, target)).toMatchObject(
			{
				live: false,
				messages: [expect.objectContaining({ kind: "stop" })],
			},
		);
		expect(
			(
				await sql.query("SELECT outcome FROM work_attempts WHERE id = $1", [
					attempt,
				])
			).rows,
		).toEqual([{ outcome: "cancelled" }]);
	});

	it("records a tedi's steering in the change ledger, without the message", async () => {
		const { person, tedi } = await fixture();
		const store = installOrganizationLogFixture();
		const secret = "sentinel-7f3a-do-not-store";
		const followUp = await call(sendAttemptMessageProcedure, tedi("steward"), {
			id: work,
			body: secret,
			interrupt: true,
		});
		const stop = await call(stopAttemptProcedure, tedi("steward"), {
			id: work,
		});
		// A member's steering is not recorded here.
		await call(sendAttemptMessageProcedure, person("owner-subject"), {
			id: work,
			body: "Hi",
		});
		const rows = store.records(org);
		expect(JSON.stringify(rows)).not.toContain(secret);
		expect(store.records(otherOrg)).toEqual([]);
		expect(rows).toMatchObject([
			{
				resource: `work_item:${work}`,
				operation: "steer_run",
				actor: { id: "steward", kind: "tedi", organizationId: org },
				source: { traceId: followUp.id },
				decision: { verdict: "allow", reason: "interrupt" },
				outcome: "applied",
			},
			{ source: { traceId: stop.id }, decision: { reason: "stop" } },
		]);
	});

	it("refuses steps from an executor that does not hold the Attempt", async () => {
		const { tedi } = await fixture();
		await expect(
			call(appendAttemptStepsProcedure, tedi("bystander"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "message", text: "not mine" }],
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "STALE_ATTEMPT", attemptId: attempt, retryable: false },
			message: expect.stringMatching(/no longer current.*stop.*do not retry/i),
		});
	});

	it("supports idempotent follow-up retry and rejects replaced Attempts or mismatched retries", async () => {
		const { person, sql, expiresAt, tedi } = await fixture();
		const owner = person("owner-subject");
		const requestId = "00000000-0000-4000-8000-000000000301";
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				id: work,
				clientRequestId: requestId,
				body: "Missing attempt id",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		const followUp = {
			id: work,
			attemptId: attempt,
			clientRequestId: requestId,
			body: "Keep the retry idempotent",
		};
		const first = await call(sendAttemptMessageProcedure, owner, followUp);
		expect(first.id).toBe(requestId);
		await expect(
			call(sendAttemptMessageProcedure, owner, followUp),
		).resolves.toEqual(first);

		// Reusing the same clientRequestId with a different body is refused.
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				...followUp,
				body: "Different body",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		const reconnect = (appliedMessageIds: string[] = []) =>
			call(appendAttemptStepsProcedure, tedi("runner"), {
				id: work,
				attemptId: attempt,
				steps: [],
				appliedMessageIds,
			});
		const delivered = await reconnect();
		expect(delivered.pending).toMatchObject([{ id: requestId }]);
		await expect(reconnect()).resolves.toEqual(delivered);
		await expect(reconnect([requestId])).resolves.toMatchObject({
			pending: [],
		});
		const receipt = async () =>
			(
				await sql.query(
					"SELECT applied_at FROM work_attempt_messages WHERE id=$1",
					[requestId],
				)
			).rows[0];
		const applied = await receipt();
		expect(applied).toMatchObject({ applied_at: expect.any(String) });
		await expect(reconnect([requestId])).resolves.toMatchObject({
			pending: [],
		});
		expect(await receipt()).toEqual(applied);

		// Replacing the Attempt rejects new sends targeting the old Attempt.
		const replacement = "00000000-0000-4000-8000-000000000302";
		await sql.query(
			"UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='2026-10-19T00:00:30.000Z', version=version+1 WHERE id=$1",
			[attempt],
		);
		await sql.query(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES($1,$2,$3,'external_agent','runner','session-next','codex:next','running',2,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z',$4)",
			[replacement, work, org, expiresAt],
		);
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				...followUp,
				clientRequestId: "00000000-0000-4000-8000-000000000303",
				body: "Stale attempt follow-up",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(await sql.query("SELECT id, attempt_id FROM work_attempt_messages"))
				.rows,
		).toEqual([{ id: requestId, attempt_id: attempt }]);
	});

	it("keeps closed history and cursors identical across a paged copy and retry", async () => {
		const { person, tedi, sql } = await fixture();
		const owner = person("owner-subject");
		const archive = new DatabaseSync(":memory:");
		databases.push(archive);
		archive.exec("PRAGMA foreign_keys=OFF");
		archive.exec(schemaDdl(workAttemptSteps));
		const binding = createD1Facade(archive);
		const logs = createDbClient(binding);
		const scope = { orgId: org, workItemId: work, attemptId: attempt };
		const operatorClient = (organizationId: string, tediScopes?: string[]) =>
			createRouterClient(
				{ copySettledAttemptSteps: copySettledAttemptStepsProcedure },
				{
					context: {
						db: owner.db,
						env: {} as CloudflareEnv,
						headers: new Headers({ "X-Service-Binding": "true" }),
						organizationId,
						tediScopes,
					},
				},
			);
		const target = { id: work, attemptId: attempt };
		const operator = operatorClient(org, ["platform:admin"]);
		const copy = (afterSeq?: number) =>
			operator.copySettledAttemptSteps({ ...target, afterSeq });

		// An old partition alone must never be used as a write target.
		const main = postgresClientView(owner.db);
		configureLogStore(owner.db, { LOGS_DB_1: binding }, [], main);
		await expect(copy()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		configureLogStore(owner.db, { LOGS_DB: binding }, [], main);
		await expect(copy()).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(appendAttemptStepsProcedure, tedi("runner"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "started", text: "codex" }],
			}),
		).resolves.toMatchObject({ accepted: 1 });
		expect(await logs.select().from(workAttemptSteps)).toEqual([]);
		for (let seq = 1; seq <= 101; seq++) {
			await sql.query(
				"INSERT INTO work_attempt_steps (id,org_id,work_item_id,attempt_id,seq,at,kind,text,choices) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
				[
					`step-${seq}`,
					org,
					work,
					attempt,
					seq,
					seq + 1,
					seq === 100 ? "question" : "message",
					`step ${seq}`,
					seq === 100 ? '["Keep","Rotate"]' : null,
				],
			);
		}
		await settleWorkItemAttempt(owner.db, {
			...scope,
			executor: { type: "tedi", id: "runner" },
			outcome: "cancelled",
		});
		const list = (
			options: { afterSeq?: number; mode?: "snapshot"; limit?: number } = {},
		) =>
			call(listAttemptStepsProcedure, owner, {
				id: work,
				attemptId: attempt,
				...options,
			});
		const readHistory = () =>
			Promise.all([
				list(),
				list({ afterSeq: 98, limit: 2 }),
				list({ mode: "snapshot", limit: 2 }),
				list({ afterSeq: 500, limit: 2 }),
			]);
		const baseline = await readHistory();
		expect(baseline[0]).toMatchObject({
			live: false,
			earliestSeq: 0,
			latestSeq: 101,
			hasMore: false,
		});
		expect(baseline[1]).toMatchObject({ latestSeq: 101, hasMore: true });
		expect(baseline[3]).toMatchObject({
			cursorReset: true,
			replayMode: "snapshot",
			latestSeq: 101,
			hasMore: true,
			steps: [
				{
					seq: 100,
					kind: "question",
					text: "step 100",
					choices: ["Keep", "Rotate"],
				},
				{ seq: 101 },
			],
		});
		await expect(
			operatorClient(org).copySettledAttemptSteps(target),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			operatorClient(otherOrg, ["platform:admin"]).copySettledAttemptSteps(
				target,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await logs.select().from(workAttemptSteps)).toEqual([]);

		const firstPage = await copy();
		expect(firstPage).toEqual({ verifiedRows: 100, nextAfterSeq: 99 });
		expect(await readHistory()).toEqual(baseline);
		await expect(copy()).resolves.toEqual(firstPage);
		await expect(copy(99)).resolves.toEqual({
			verifiedRows: 2,
			nextAfterSeq: null,
		});
		expect(await readHistory()).toEqual(baseline);
		expect(await owner.db.select().from(workAttemptSteps)).toHaveLength(102);

		// Remove part of the fixture's core history to exercise archive-only
		// rows and overlap in the same page. Production copy keeps all rows.
		await sql.exec("DELETE FROM work_attempt_steps WHERE seq % 2 = 0");
		expect(await readHistory()).toEqual(baseline);
		archive.exec(
			"UPDATE work_attempt_steps SET text = 'divergent' WHERE seq = 101",
		);
		await expect(copy(100)).rejects.toThrow("differ from the core page");
	});

	it("lists a live run with its last step for every member, without the command", async () => {
		const { sql, person } = await fixture();
		await sql.exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner' WHERE id='${work}';
			INSERT INTO work_attempt_steps(id,org_id,work_item_id,attempt_id,seq,at,kind,text) VALUES
				('s1','${org}','${work}','${attempt}',1,1000,'message','Reading the brief.'),
				('s2','${org}','${work}','${attempt}',2,2000,'command','cat private.txt');`);
		const member = { ...person("member-subject"), env: {} } as BaseContext;
		const live = await call(listAttemptProjectionProcedure, member, {
			live: true,
			includeLaneState: false,
			limit: 100,
		});
		expect(live.data).toMatchObject([
			{
				workItem: { id: work },
				lastStep: { at: 2000, kind: "command", text: null },
			},
		]);
	});

	it("keeps another organization out of the log and the controls", async () => {
		const { person } = await fixture();
		const outsider = person("outsider-subject", otherOrg);
		await expect(
			call(listAttemptStepsProcedure, outsider, { id: work, limit: 200 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			call(sendAttemptMessageProcedure, outsider, { id: work, body: "Hi" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			call(stopAttemptProcedure, outsider, { id: work }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			call(appendAttemptStepsProcedure, outsider, {
				id: work,
				attemptId: attempt,
				steps: [],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("Work id prefixes on the ledger reads", () => {
	const sibling = "33333333-aaaa-4aaa-8aaa-333333333333";
	const reads = [
		["listAttemptSteps", listAttemptStepsProcedure],
		["listEvidence", listEvidenceProcedure],
		["listEvents", listEventsProcedure],
		["getReadiness", getReadinessProcedure],
	] as const;

	it.each(reads)(
		"%s resolves a unique prefix and refuses ambiguous or unknown prefixes",
		async (_name, procedure) => {
			const { sql, person } = await fixture();
			const owner = person("owner-subject");
			const prefix = work.slice(0, 8).toUpperCase();
			const read = (id: string) =>
				call(procedure, owner, { id, limit: 100 }).then((result) => ({
					...result,
					derivedAt: undefined,
				}));
			await expect(read(prefix)).resolves.toEqual(await read(work));
			await sql.exec(
				`INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES('${sibling}','${org}','Sibling','accepted','2026-10-19T00:00:00.000Z','test')`,
			);
			await expect(read(prefix)).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining(sibling),
			});
			await expect(read("deadbeef")).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		},
	);
});
