import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { configureLogStore, createDbClient } from "@tedix/db/client";
import { listWorkAttemptSteps } from "@tedix/db/queries/work-items/attempt-steps";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { workAttemptSteps } from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { installOrganizationLogFixture } from "../../../../test/organization-log-fixture";
import type { BaseContext } from "../../orpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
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
}));

vi.mock("@tedix/db/queries/workstations", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getWorkstationInspectionAuthority: native.lease,
}));
vi.mock("@tedix/db/queries/kernel-runtime-runs", async (original) => ({
	...(await original<Record<string, unknown>>()),
	findKernelRuntimeRunByChild: native.findRun,
}));
vi.mock("../kernel-runtime/run-steering", async (original) => ({
	...(await original<Record<string, unknown>>()),
	controlHomeRunSteering: native.steer,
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

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seeds write a running Attempt directly; admission is not under test here.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const expiresAt = new Date(Date.now() + 300_000).toISOString();
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example'),('${otherOrg}','Other','other');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m1','${org}','owner-subject','owner','owner@example.test','owner','active'),
			('m2','${org}','member-subject','member','member@example.test','member','active'),
			('m3','${otherOrg}','outsider-subject','outsider','outsider@example.test','owner','active');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES
			('runner','${org}','Runner','runner'),
			('steward','${org}','Steward','steward'),
			('bystander','${org}','Bystander','bystander');
		INSERT INTO work_items(id,org_id,title,disposition,steward_type,steward_id,created_at,admission_spec_revision) VALUES('${work}','${org}','Steered task','accepted','tedi','steward','2026-10-19T00:00:00.000Z','test');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES('${attempt}','${work}','${org}','tedi','runner','running',1,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z','${expiresAt}','{"lane":true}');`);
	const db = createDbClient(createD1Facade(sqlite));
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
	return { sqlite, person, tedi, expiresAt };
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
	function workstationFixture() {
		const { sqlite, person } = fixture();
		const homeRun = {
			id: "home-run",
			organizationId: org,
			delegatedTediId: "runner",
			childRunId: "runner:run",
			childConversationId: "runner-conversation",
			metadata: { workItemId: work },
		};
		sqlite
			.prepare(
				"UPDATE work_attempts SET run_id = ?, metadata = '{}', version = version + 1 WHERE id = ?",
			)
			.run(homeRun.childRunId, attempt);
		native.lease.mockResolvedValue({ workstationLease: { id: "lease" } });
		native.findRun.mockResolvedValue(homeRun);
		const owner = {
			...person("owner-subject"),
			userRole: "owner",
			env: { TEDI_SERVICE: {} },
		} as BaseContext;
		return { sqlite, owner, person, homeRun };
	}

	const feedback = {
		id: work,
		attemptId: attempt,
		repositoryFeedbackRequestId: "55555555-5555-4555-8555-555555555555",
		body: "In src/guide.ts:12, handle the empty result.",
	};

	it("shows queued repository feedback once and applies it only on the exact native receipt", async () => {
		const { owner, homeRun, sqlite } = workstationFixture();
		const receipt = {
			id: `work-feedback:${feedback.repositoryFeedbackRequestId}`,
			content: feedback.body,
			status: "queued",
		};
		native.steer.mockResolvedValue([receipt]);
		await expect(
			call(listAttemptStepsProcedure, owner, { id: work, attemptId: attempt }),
		).resolves.toMatchObject({ capabilities: { repositoryFeedback: true } });
		const sent = await call(sendAttemptMessageProcedure, owner, feedback);
		expect(sent).toMatchObject({
			id: feedback.repositoryFeedbackRequestId,
			body: feedback.body,
			appliedAt: null,
		});
		expect(sent.deliveredAt).not.toBeNull();
		expect(native.lease).toHaveBeenCalledWith(owner.db, {
			orgId: org,
			workItemId: work,
			attemptId: attempt,
			tediId: "runner",
		});
		expect(native.findRun).toHaveBeenCalledWith(owner.db, {
			organizationId: org,
			delegatedTediId: "runner",
			childRunId: homeRun.childRunId,
		});
		expect(native.steer).toHaveBeenCalledWith(owner, homeRun, {
			action: "enqueue",
			id: receipt.id,
			content: receipt.content,
		});

		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).resolves.toEqual(sent);
		expect(
			sqlite
				.prepare("SELECT count(*) AS count FROM work_attempt_messages")
				.get()?.count,
		).toBe(1);
		native.steer.mockResolvedValue([
			{ ...receipt, status: "read", content: "other body" },
		]);
		await expect(
			call(listAttemptStepsProcedure, owner, { id: work, attemptId: attempt }),
		).resolves.toMatchObject({ messages: [sent] });

		native.steer.mockResolvedValue([
			{ ...receipt, status: "read" },
			{ id: "unrelated", content: "private native steer", status: "read" },
		]);
		sqlite.exec(
			"UPDATE work_attempts SET outcome = 'succeeded', runtime_state = 'finished', finished_at = '2026-10-19T00:01:00.000Z', version = version + 1",
		);
		const finished = await call(listAttemptStepsProcedure, owner, {
			id: work,
			attemptId: attempt,
		});
		expect(finished.capabilities?.repositoryFeedback).toBeUndefined();
		expect(finished.messages).toEqual([
			{ ...sent, appliedAt: expect.any(String) },
		]);
		expect(
			sqlite.prepare("SELECT applied_at FROM work_attempt_messages").get()
				?.applied_at,
		).toBe(finished.messages[0]?.appliedAt);
	});

	it("does not forward feedback for stale or mismatched attempts and refuses ordinary follow-ups no runner collects", async () => {
		const { owner, homeRun, sqlite } = workstationFixture();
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
			sqlite
				.prepare("SELECT count(*) AS count FROM work_attempt_messages")
				.get()?.count,
		).toBe(0);
	});

	it("refuses native delivery when the Attempt settles after the receipt row is stored", async () => {
		const { owner, sqlite } = workstationFixture();
		sqlite.exec(`
			CREATE TRIGGER settle_attempt_after_queue AFTER INSERT ON work_attempt_messages
			BEGIN
				UPDATE work_attempts SET outcome = 'succeeded', runtime_state = 'finished',
					finished_at = '2026-10-19T00:01:00.000Z', version = version + 1
				WHERE id = NEW.attempt_id;
			END;
		`);
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(native.steer).not.toHaveBeenCalled();
	});

	it("retains the same draft id when native feedback delivery is unconfirmed", async () => {
		const { owner, sqlite, person } = workstationFixture();
		const receipt = {
			id: `work-feedback:${feedback.repositoryFeedbackRequestId}`,
			content: feedback.body,
			status: "queued",
		};
		await expect(
			call(sendAttemptMessageProcedure, person("member-subject"), feedback),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		native.steer
			.mockRejectedValueOnce(new Error("transport was interrupted"))
			.mockResolvedValue([receipt]);
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sqlite
				.prepare("SELECT delivered_at, applied_at FROM work_attempt_messages")
				.get(),
		).toMatchObject({ delivered_at: null, applied_at: null });
		await expect(
			call(sendAttemptMessageProcedure, owner, feedback),
		).resolves.toMatchObject({
			id: feedback.repositoryFeedbackRequestId,
			deliveredAt: expect.any(String),
			appliedAt: null,
		});
		expect(
			sqlite
				.prepare("SELECT count(*) AS count FROM work_attempt_messages")
				.get()?.count,
		).toBe(1);
	});

	it("delivers an owner's follow-up to the runner and shows it in the log", async () => {
		const { person, tedi } = fixture();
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

	it("tells the runner which follow-up should interrupt the current turn", async () => {
		const { person, tedi } = fixture();
		const urgent = await call(
			sendAttemptMessageProcedure,
			person("owner-subject"),
			{ id: work, body: "Stop, use the other branch", interrupt: true },
		);
		const stop = await call(stopAttemptProcedure, person("owner-subject"), {
			id: work,
		});
		expect(urgent.interrupt).toBe(true);
		const report = await call(appendAttemptStepsProcedure, tedi("runner"), {
			id: work,
			attemptId: attempt,
			steps: [],
		});
		// Both were sent within the same millisecond, so their order is by id.
		expect(
			Object.fromEntries(
				report.pending.map((message) => [message.id, message.interrupt]),
			),
		).toEqual({ [urgent.id]: true, [stop.id]: false });
	});

	it("refuses question steps so asks use the canonical Interaction", async () => {
		const { person, tedi } = fixture();
		await expect(
			call(appendAttemptStepsProcedure, tedi("runner"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "question", text: "Which table?" }],
			}),
		).rejects.toThrow("canonical Work Interaction");
		expect(
			(
				await call(listAttemptStepsProcedure, person("owner-subject"), {
					id: work,
				})
			).steps,
		).toEqual([]);
	});

	it("lets only the Work Item's owner or steward send or stop", async () => {
		const { person, tedi } = fixture();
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
		await expect(
			call(stopAttemptProcedure, tedi("steward"), { id: work }),
		).resolves.toMatchObject({
			kind: "stop",
			body: "",
			senderType: "tedi",
			senderId: "steward",
		});
	});

	it("records a tedi's steering in the change ledger, without the message", async () => {
		const { person, tedi } = fixture();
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
		const { tedi } = fixture();
		await expect(
			call(appendAttemptStepsProcedure, tedi("bystander"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "message", text: "not mine" }],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("answers CONFLICT when no run is in progress", async () => {
		const { sqlite, person } = fixture();
		sqlite.exec(
			"UPDATE work_attempts SET runtime_state='finished', outcome='succeeded', finished_at='2026-10-19T00:01:00.000Z', version=version+1",
		);
		for (const attemptCall of [
			call(sendAttemptMessageProcedure, person("owner-subject"), {
				id: work,
				body: "Hi",
			}),
			call(stopAttemptProcedure, person("owner-subject"), { id: work }),
		])
			await expect(attemptCall).rejects.toMatchObject({
				code: "CONFLICT",
			});
	});

	it("preserves historical question steps", async () => {
		const { person } = fixture();
		const owner = person("owner-subject");
		await owner.db.insert(workAttemptSteps).values({
			id: "historical-question",
			orgId: org,
			workItemId: work,
			attemptId: attempt,
			seq: 0,
			at: 1,
			kind: "question",
			text: "Which table?",
		});
		await settleWorkItemAttempt(owner.db, {
			orgId: org,
			workItemId: work,
			attemptId: attempt,
			executor: { type: "tedi", id: "runner" },
			outcome: "cancelled",
		});
		expect(
			await call(listAttemptStepsProcedure, owner, { id: work }),
		).toMatchObject({
			live: false,
			steps: [{ kind: "question", text: "Which table?" }],
		});
	});

	it("returns runner info and explicit step/steering capabilities per harness", async () => {
		const { sqlite, person } = fixture();
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const cases = [
			{
				id: "00000000-0000-4000-8000-000000000201",
				executorType: "external_agent",
				sessionKey: "opencode:ses_test",
				metadata: {
					lane: true,
					agentHarness: "opencode",
					harnessVersion: "2.4.2",
					machineName: "MacBook",
					routing: {
						executor: "opencode",
						model: "gemini-4-neon",
						modelProvider: "google-vertex",
					},
				},
				expected: {
					runner: {
						harness: "opencode",
						harnessVersion: "2.4.2",
						model: "gemini-4-neon",
						modelProvider: "google-vertex",
						machine: "MacBook",
					},
					capabilities: {
						steps: "live",
						followUp: true,
						interrupt: false,
						stop: true,
					},
				},
			},
			{
				id: "00000000-0000-4000-8000-000000000202",
				executorType: "external_agent",
				sessionKey: "devin:quiet-river",
				metadata: {
					lane: true,
					agentHarness: "devin",
					harnessVersion: "3000.15.14",
					machineName: "MacBook",
					routing: { executor: "devin", model: "opus", modelProvider: "devin" },
				},
				expected: {
					runner: {
						harness: "devin",
						harnessVersion: "3000.15.14",
						model: "opus",
						modelProvider: "devin",
						machine: "MacBook",
					},
					capabilities: {
						steps: "live",
						followUp: false,
						interrupt: false,
						stop: true,
					},
				},
			},
			{
				id: "00000000-0000-4000-8000-000000000203",
				executorType: "tedi",
				sessionKey: null,
				metadata: {
					lane: true,
					machineName: "MacBook",
					routing: { executor: "tedi", model: "cto", modelProvider: "tedix" },
				},
				expected: {
					runner: {
						harness: "tedi",
						harnessVersion: null,
						model: "cto",
						modelProvider: "tedix",
						machine: "MacBook",
					},
					capabilities: {
						steps: "live",
						followUp: true,
						interrupt: false,
						stop: true,
					},
				},
			},
		];
		for (let i = 0; i < cases.length; i++) {
			const c = cases[i]!;
			sqlite
				.prepare(
					"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at,metadata) VALUES(?,?,?,?,?,?,?,'finished','succeeded',?, '2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z','2026-10-19T00:01:00.000Z',?,?)",
				)
				.run(
					c.id,
					work,
					org,
					c.executorType,
					"runner",
					c.sessionKey ? "session" : null,
					c.sessionKey,
					i + 2,
					expiresAt,
					JSON.stringify(c.metadata),
				);
			const result = await call(
				listAttemptStepsProcedure,
				person("owner-subject"),
				{ id: work, attemptId: c.id, limit: 200 },
			);
			expect(result.runner).toEqual(c.expected.runner);
			expect(result.capabilities).toMatchObject(c.expected.capabilities);
		}
	});

	it("supports idempotent follow-up retry and rejects replaced Attempts or mismatched retries", async () => {
		const { person, sqlite, expiresAt } = fixture();
		const owner = person("owner-subject");
		const requestId = "00000000-0000-4000-8000-000000000301";
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				id: work,
				clientRequestId: requestId,
				body: "Missing attempt id",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		const first = await call(sendAttemptMessageProcedure, owner, {
			id: work,
			attemptId: attempt,
			clientRequestId: requestId,
			body: "Keep the retry idempotent",
		});
		const duplicate = await call(sendAttemptMessageProcedure, owner, {
			id: work,
			attemptId: attempt,
			clientRequestId: requestId,
			body: "Keep the retry idempotent",
		});
		expect(duplicate.id).toBe(first.id);
		expect(duplicate.id).toBe(requestId);

		// Reusing the same clientRequestId with a different body is refused.
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				id: work,
				attemptId: attempt,
				clientRequestId: requestId,
				body: "Different body",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// Replacing the Attempt rejects new sends targeting the old Attempt.
		const replacement = "00000000-0000-4000-8000-000000000302";
		sqlite
			.prepare(
				"UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='2026-10-19T00:00:30.000Z', version=version+1 WHERE id=?",
			)
			.run(attempt);
		sqlite
			.prepare(
				"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES(?,?,?,'external_agent','runner','session-next','codex:next','running',2,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z',?)",
			)
			.run(replacement, work, org, expiresAt);
		await expect(
			call(sendAttemptMessageProcedure, owner, {
				id: work,
				attemptId: attempt,
				clientRequestId: "00000000-0000-4000-8000-000000000303",
				body: "Stale attempt follow-up",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("recovers from an invalid afterSeq cursor with a bounded snapshot", async () => {
		const { person, sqlite } = fixture();
		for (const seq of [0, 1, 2, 3]) {
			sqlite
				.prepare(
					"INSERT INTO work_attempt_steps(id,org_id,work_item_id,attempt_id,seq,at,kind,text) VALUES(?,?,?,?,?,?,'message',?)",
				)
				.run(`step-${seq}`, org, work, attempt, seq, 1000 + seq, `step ${seq}`);
		}
		const recovered = await call(
			listAttemptStepsProcedure,
			person("owner-subject"),
			{ id: work, attemptId: attempt, afterSeq: 50, limit: 2 },
		);
		expect(recovered.cursorReset).toBe(true);
		expect(recovered.replayMode).toBe("snapshot");
		expect(recovered.latestSeq).toBe(3);
		expect(recovered.hasMore).toBe(true);
		expect(recovered.steps.map((step) => step.seq)).toEqual([2, 3]);
	});

	it("keeps closed history and cursors identical across a paged copy and retry", async () => {
		const { person, tedi, sqlite } = fixture();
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
		configureLogStore(owner.db, { LOGS_DB_1: binding });
		await expect(copy()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		configureLogStore(owner.db, { LOGS_DB: binding });
		await expect(copy()).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(appendAttemptStepsProcedure, tedi("runner"), {
				id: work,
				attemptId: attempt,
				steps: [{ seq: 0, at: 1, kind: "started", text: "codex" }],
			}),
		).resolves.toMatchObject({ accepted: 1 });
		expect(await logs.select().from(workAttemptSteps)).toEqual([]);
		const insert = sqlite.prepare(
			"INSERT INTO work_attempt_steps (id,org_id,work_item_id,attempt_id,seq,at,kind,text,choices) VALUES (?,?,?,?,?,?,?,?,?)",
		);
		for (let seq = 1; seq <= 101; seq++) {
			insert.run(
				`step-${seq}`,
				org,
				work,
				attempt,
				seq,
				seq + 1,
				seq === 100 ? "question" : "message",
				`step ${seq}`,
				seq === 100 ? '["Keep","Rotate"]' : null,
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
		const baselineRows = (await listWorkAttemptSteps(owner.db, scope)).steps;
		expect(baseline[0]).toMatchObject({
			live: false,
			earliestSeq: 0,
			latestSeq: 101,
			hasMore: false,
		});
		expect(baseline[1]).toMatchObject({ latestSeq: 101, hasMore: true });
		expect(baseline[3]).toMatchObject({ cursorReset: true });
		expect(baseline[0]?.steps).toHaveLength(102);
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
		expect(await readHistory()).toEqual(baseline);
		await expect(copy(99)).resolves.toEqual({
			verifiedRows: 2,
			nextAfterSeq: null,
		});
		expect(await readHistory()).toEqual(baseline);
		expect(await owner.db.select().from(workAttemptSteps)).toHaveLength(102);
		expect(baseline[0]?.steps[100]?.choices).toEqual(["Keep", "Rotate"]);

		// Remove part of the fixture's core history to exercise archive-only
		// rows and overlap in the same page. Production copy keeps all rows.
		sqlite.exec("DELETE FROM work_attempt_steps WHERE seq % 2 = 0");
		expect(await readHistory()).toEqual(baseline);
		expect((await listWorkAttemptSteps(owner.db, scope)).steps).toEqual(
			baselineRows,
		);
		await expect(
			call(listAttemptStepsProcedure, person("outsider-subject", otherOrg), {
				id: work,
				attemptId: attempt,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		archive.exec(
			"UPDATE work_attempt_steps SET text = 'divergent' WHERE seq = 101",
		);
		await expect(copy(100)).rejects.toThrow("differ from the core page");
	});

	it("keeps another organization out of the log and the controls", async () => {
		const { person } = fixture();
		const outsider = person("outsider-subject", otherOrg);
		await expect(
			call(listAttemptStepsProcedure, outsider, { id: work, limit: 200 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			call(sendAttemptMessageProcedure, outsider, { id: work, body: "Hi" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			call(stopAttemptProcedure, outsider, { id: work }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			call(appendAttemptStepsProcedure, outsider, {
				id: work,
				attemptId: attempt,
				steps: [],
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
