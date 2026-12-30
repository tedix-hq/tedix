import assert from "node:assert/strict";
import { manageAgentState } from "./request-admin";

const calls: Array<{ input: unknown; session?: string }> = [];
const rows: Array<Record<string, unknown>> = [
	{
		id: "guest",
		callback: "onCronFire",
		type: "scheduled",
		time: 2_000_000_000,
		payload: {
			name: "chat-reminder-1",
			message: "hi",
			sessionKey: "workspace-reminder:chat",
			guestReminder: { userId: "u", text: "hi" },
		},
	},
	{
		id: "ownerless-guest",
		callback: "onCronFire",
		type: "scheduled",
		payload: { sessionKey: "workspace-reminder:chat" },
	},
	{
		id: "wake",
		callback: "onCronFire",
		type: "cron",
		cron: "*/30 * * * *",
		payload: { name: "supervise", message: "check", sessionKey: "main" },
	},
];
const host = {
	ensureIdentity: async () => {},
	unknownRecord: (value: unknown) =>
		value && typeof value === "object"
			? (value as Record<string, unknown>)
			: null,
	listSchedules: async () => rows,
	cronTool: async (input: { action: string }, session?: string) => {
		calls.push({ input, session });
		if (input.action === "remove") return { removed: true };
		if (input.action === "run")
			return { ok: true, outcome: { status: "dispatched" } };
		return { ok: true, job: { id: "wake" } };
	},
	ctx: {
		storage: {
			list: async () =>
				new Map([
					[
						"editable-cron:saved",
						{
							id: "saved",
							schedule: {
								kind: "cron",
								expr: "0 9 * * 1",
								tz: "Europe/Berlin",
							},
							payload: { name: "weekly", message: "check", sessionKey: "main" },
							paused: true,
						},
					],
				]),
		},
	},
};

async function post(path: string, body: unknown) {
	const url = new URL(`https://tedi.test${path}`);
	const response = await manageAgentState(
		host as never,
		new Request(url, { method: "POST", body: JSON.stringify(body) }),
		url,
		{} as never,
		async () => true,
	);
	return { status: response.status, body: await response.json() };
}

const cancel = "/__admin/schedules/cancel";
assert.equal(
	(await post(cancel, { id: "guest", userId: "other", ownsTedi: true })).status,
	404,
);
assert.equal(
	(
		await post(cancel, {
			id: "ownerless-guest",
			userId: "u",
			ownsTedi: true,
			legacySessionTargets: ["workspace-reminder:chat"],
		})
	).status,
	404,
);
assert.equal(calls.length, 0);
assert.deepEqual(
	await post(cancel, { id: "guest", userId: "u", ownsTedi: false }),
	{ status: 200, body: { removed: true } },
);
assert.deepEqual(calls.pop()?.input, { action: "remove", id: "guest" });

// A job lives in the editable store, not in the object's own alarm list.
assert.deepEqual(
	await post(cancel, { id: "saved", userId: "u", ownsTedi: true }),
	{ status: 200, body: { removed: true } },
);
assert.deepEqual(calls.pop()?.input, { action: "remove", id: "saved" });

const control = "/__admin/schedules/control";
const operator = { id: "wake", userId: "u", ownsTedi: true };
assert.equal(
	(await post(control, { ...operator, action: "pause", ownsTedi: false }))
		.status,
	404,
);
assert.equal(
	(await post(control, { ...operator, action: "run_now", id: "guest" })).status,
	404,
);
assert.equal(
	(await post(control, { ...operator, action: "remove" })).status,
	400,
);
assert.equal(calls.length, 0);
for (const [action, clockAction] of [
	["pause", "pause"],
	["resume", "resume"],
	["run_now", "run"],
]) {
	assert.deepEqual(await post(control, { ...operator, action }), {
		status: 200,
		body: { ok: true },
	});
	assert.deepEqual(calls.pop()?.input, { action: clockAction, id: "wake" });
}

const job = {
	name: "supervise",
	message: "check the board",
	schedule: { kind: "cron", expr: "*/30 * * * *" },
};

assert.equal(
	(await post("/__admin/schedules/create", { job, sessionKey: "main" })).status,
	200,
);
assert.deepEqual(calls.pop(), {
	input: { action: "add", job },
	session: "main",
});

assert.equal(
	(
		await post("/__admin/schedules/create", {
			job: { ...job, name: "chat-reminder-x" },
		})
	).status,
	400,
);

const edited = await post("/__admin/schedules/update", {
	id: "wake",
	job: { message: "new" },
	sessionKey: "ops",
});
assert.equal(edited.status, 200);
assert.deepEqual(calls.pop(), {
	input: {
		action: "edit",
		id: "wake",
		job: { message: "new", sessionTarget: "ops" },
	},
	session: "ops",
});

await post("/__admin/schedules/update", {
	id: "wake",
	job: { message: "new" },
});
assert.deepEqual(calls.pop()?.input, {
	action: "edit",
	id: "wake",
	job: { message: "new" },
});

assert.equal(
	(
		await post("/__admin/schedules/update", {
			id: "guest",
			job: { message: "x" },
		})
	).status,
	404,
);
assert.equal(
	(
		await post("/__admin/schedules/update", {
			id: "missing",
			job: { message: "x" },
		})
	).status,
	404,
);
assert.equal(
	(await post("/__admin/schedules/update", { job: {} })).status,
	400,
);
assert.equal(calls.length, 0);

// Keep going names only the job; there are no fields to change.
assert.equal(
	(
		await post("/__admin/schedules/update", {
			id: "wake",
			keepGoing: true,
			scheduledBy: "u",
		})
	).status,
	200,
);
assert.deepEqual(calls.pop()?.input, {
	action: "renew",
	id: "wake",
	job: undefined,
});
