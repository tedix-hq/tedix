import assert from "node:assert/strict";
import { memoryStorage, tediDo } from "../test/tedi-do";
import type { CronFirePayload } from "./cron-schedule";
import { CRON_OPEN_RUN_MAX_AGE_MS, openCronRun } from "./cron-fire";
import { CRON_EXPIRY_CALLBACK, type CronExpiryWake } from "./cron-expiry";

const existing = {
	id: "old-job",
	callback: "onCronFire",
	type: "interval",
	intervalSeconds: 3600,
	time: 1_900_000_000,
	payload: { name: "review", message: "Review the queue" },
};
const job = {
	name: "review",
	message: " Review the queue ",
	schedule: { kind: "every", everyMs: 3_600_000 },
};

{
	const calls: unknown[] = [];
	const expiryWakes: CronExpiryWake[] = [];
	let savedPayload: CronFirePayload | undefined;
	const agent = tediDo({
		state: { tediId: "tedi-example", budgets: { maxCronJobs: 1 } },
		async listSchedules() {
			return [existing];
		},
		async cronProtectionError(name: string, action: string) {
			calls.push([name, action]);
			return null;
		},
		async scheduleEvery(
			seconds: number,
			callback: string,
			payload: CronFirePayload,
			options: unknown,
		) {
			assert.equal(seconds, 3600);
			assert.equal(callback, "onCronFire");
			assert.equal(payload.message, "Review the queue");
			assert.equal(payload.sessionKey, "chat:example");
			assert.equal(payload.source, "tool");
			assert.ok(payload.expiresAtMs! > Date.now());
			assert.deepEqual(options, { _idempotent: false });
			savedPayload = payload;
			calls.push("created");
			return { id: "new-job" };
		},
		async schedule(at: Date, callback: string, wake: CronExpiryWake) {
			assert.equal(callback, CRON_EXPIRY_CALLBACK);
			assert.equal(
				at.getTime(),
				Math.ceil(
					(wake.expiresAtMs - (wake.phase === "warning" ? 7 * 86_400_000 : 0)) /
						1000,
				) * 1000,
			);
			expiryWakes.push(wake);
			return { id: wake.phase };
		},
		async cancelSchedule(id: string) {
			calls.push(["cancel", id]);
			return true;
		},
		async getScheduleById(id: string) {
			return { ...existing, id, payload: savedPayload };
		},
	});
	const receipt = await agent.cronTool({ action: "add", job }, "chat:example");
	assert.equal(receipt.ok, true, receipt.error);
	assert.equal(receipt.job.id, "new-job");
	assert.match(receipt.job.stopNotice, /^Stops on \d+ \w+/);
	assert.deepEqual(
		expiryWakes.map((wake) => wake.phase),
		["stopped", "warning"],
	);
	assert.deepEqual(calls, [
		["review", "replace"],
		"created",
		["cancel", "old-job"],
	]);
	agent.scheduleEvery = async () => {
		throw new Error("scheduler unavailable");
	};
	const failed = await agent.cronTool({ action: "add", job });
	assert.equal(failed.ok, false);
	assert.match(failed.error, /scheduler unavailable/);
}

{
	const agent = tediDo({
		state: { tediId: "tedi-example" },
		async listSchedules() {
			return [
				existing,
				{ ...existing, id: "maintenance", callback: "onDailyLogFlush" },
			];
		},
		async getScheduleById() {
			return existing;
		},
		async cronProtectionError() {
			return "protected by policy";
		},
		async cancelSchedule() {
			assert.fail("protected schedule must not be removed");
		},
		async scheduleEvery() {
			assert.fail("protected schedule must not be replaced");
		},
	});
	const status = await agent.cronTool({ action: "status" });
	assert.equal(status.count, 1);
	assert.equal(status.jobs[0].id, "old-job");
	assert.deepEqual(await agent.cronTool({ action: "add", job }), {
		ok: false,
		error: "protected by policy",
	});
	assert.deepEqual(
		await agent.cronTool({ action: "remove", jobId: "old-job" }),
		{
			ok: false,
			error: "protected by policy",
			protected: true,
			notApplied: true,
		},
	);
}

{
	const agent = tediDo({
		state: { tediId: null },
		async listSchedules() {
			return [existing];
		},
		async getScheduleById() {
			return existing;
		},
		async cancelSchedule() {
			assert.fail("unresolved identity must not allow cron removal");
		},
		async scheduleEvery() {
			assert.fail("unresolved identity must not allow cron replacement");
		},
	});
	const removal = await agent.cronTool({ action: "remove", jobId: "old-job" });
	assert.equal(removal.ok, false);
	assert.match(removal.error, /retry the remove shortly/);
	const replacement = await agent.cronTool({ action: "add", job });
	assert.equal(replacement.ok, false);
	assert.match(replacement.error, /retry the replace shortly/);
}

{
	const agent = tediDo({
		async getScheduleById() {
			return existing;
		},
		async onCronFire(payload: unknown, row: { id: string; time: number }) {
			assert.deepEqual(payload, existing.payload);
			assert.equal(row.id, existing.id);
			assert.ok(row.time >= startedAt && row.time <= Date.now());
			return { status: "dispatched", runId: "run-example" };
		},
	});
	const startedAt = Date.now();
	assert.deepEqual(await agent.cronTool({ action: "run", id: "old-job" }), {
		ok: true,
		fired: "old-job",
		outcome: { status: "dispatched", runId: "run-example" },
	});
	agent.getScheduleById = async () => ({
		...existing,
		callback: "onDailyLogFlush",
	});
	assert.equal(
		(await agent.cronTool({ action: "run", id: "old-job" })).ok,
		false,
	);
}

// A recurring fire is held back only by an open run of the same schedule.
{
	const now = 1_900_000_000_000;
	const storage = memoryStorage({
		"wfctx:cron_job-a_1900000000": { admittedAt: now - 200_000 },
		"wfctx:cron_job-a_other_1900000000": { admittedAt: now },
		"wfctx:cron_job-c_1900000000": {
			admittedAt: now - CRON_OPEN_RUN_MAX_AGE_MS - 1,
		},
	});
	assert.deepEqual(
		await openCronRun(storage, "job-a", "cron_job-a_1900000180", now),
		{ workflowInstanceId: "cron_job-a_1900000000", openForMs: 200_000 },
	);
	assert.equal(
		await openCronRun(storage, "job-a", "cron_job-a_1900000000", now),
		null,
		"a re-fired alarm does not block its own run",
	);
	assert.equal(
		await openCronRun(storage, "job-c", "cron_job-c_1900003700", now),
		null,
		"a record that outlived the bound no longer holds back the task",
	);
}
