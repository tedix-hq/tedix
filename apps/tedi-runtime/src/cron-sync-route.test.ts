import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";

for (const [path, serviceBinding, status] of [
	["/__internal/cron/sync", true, 404],
	["/api/cron/sync", false, 403],
] as const) {
	const { response, forwarded } = await edgeFetch(
		tediRequest(path, { method: "POST", serviceBinding }),
	);
	assert.equal(response.status, status);
	assert.equal(forwarded.length, 0);
}

const template = {
	name: "brain-reflection",
	schedule: "0 9 * * 1",
	message: "Review the team's notes",
};

function cronRuntime(readPolicy: () => unknown) {
	let reads = 0;
	const mutations: unknown[] = [];
	const agent = tediDo({
		state: { tediId: EDGE_TEDI.id, slug: EDGE_TEDI.slug },
		cronReconcileQueue: Promise.resolve(),
		cronReconcileDone: false,
		cronReconcileRetryAt: 0,
		env: {
			DB: {
				prepare: () => ({
					bind: () => ({
						all: async () => {
							reads++;
							return { results: [readPolicy()], success: true, meta: {} };
						},
					}),
				}),
			},
		},
		async ensureIdentity() {
			agent.maybeReconcileCrons();
		},
		async listSchedules() {
			return [
				{
					id: "old-id",
					callback: "onCronFire",
					type: "cron",
					cron: template.schedule,
					payload: {
						name: template.name,
						message: template.message,
						source: "template",
					},
				},
			];
		},
		async schedule(
			expr: string,
			callback: string,
			_payload: unknown,
			options: unknown,
		) {
			mutations.push({ expr, callback, options });
			return { id: "new-id" };
		},
		async cancelSchedule(id: string) {
			mutations.push({ cancel: id });
			return true;
		},
	});
	const sync = async (search = "") => {
		const { response } = await edgeFetch(
			tediRequest(`/api/cron/sync${search}`, {
				method: "POST",
				serviceBinding: true,
			}),
			{ doResponse: (request) => agent.onRequest(request) },
		);
		return (await response.json()) as {
			success: boolean;
			cronBootstrap: { errors: string[] };
		};
	};
	return { agent, sync, mutations, policyReads: () => reads };
}

// Force replaces an unchanged schedule once, without an implicit startup pass.
{
	const runtime = cronRuntime(() => ({
		definition: JSON.stringify({ cronPolicy: { cronTemplates: [template] } }),
		runtimeOverrides: null,
	}));
	assert.partialDeepStrictEqual(await runtime.sync("?forceUpdate=true"), {
		success: true,
		cronBootstrap: { appliedCount: 1 },
	});
	runtime.agent.maybeReconcileCrons();
	await runtime.agent.cronReconcileQueue;
	assert.equal(runtime.policyReads(), 1);
	assert.deepEqual(runtime.mutations, [
		{
			expr: template.schedule,
			callback: "onCronFire",
			options: { idempotent: false },
		},
		{ cancel: "old-id" },
	]);
}

// An explicitly empty policy retires the old template without adding defaults.
{
	const runtime = cronRuntime(() => ({
		definition: JSON.stringify({ cronPolicy: { cronTemplates: [] } }),
		runtimeOverrides: null,
	}));
	assert.equal((await runtime.sync()).success, true);
	assert.deepEqual(runtime.mutations, [{ cancel: "old-id" }]);
}

// An unreadable policy leaves existing schedules intact and allows startup to retry.
{
	const runtime = cronRuntime(() => {
		throw new Error("D1_ERROR: database is overloaded: 7429");
	});
	const { warn, error } = console;
	console.warn = () => {};
	console.error = () => {};
	try {
		const result = await runtime.sync();
		assert.equal(result.success, false);
		assert.match(result.cronBootstrap.errors.join("\n"), /^policy_read:/);
		assert.deepEqual(runtime.mutations, []);
		assert.equal(runtime.agent.cronReconcileDone, false);

		const governance = await runtime.agent.loadTediGovernance(EDGE_TEDI.id);
		assert.equal(governance.budgets.browserBudgetDaily, 0);
		assert.equal(governance.toolPolicy.browser, "always-approve");
	} finally {
		console.warn = warn;
		console.error = error;
	}
}

// An unsuccessful receipt and a rejection both delay startup retry.
for (const rejects of [false, true]) {
	const originalNow = Date.now;
	let now = 100_000;
	Date.now = () => now;
	try {
		const first = Promise.withResolvers<{ ok: boolean }>();
		let passes = 0;
		const agent = tediDo({
			cronReconcileDone: false,
			cronReconcileRetryAt: 0,
			reconcilePolicyPackCrons() {
				passes++;
				return passes === 1 ? first.promise : Promise.resolve({ ok: true });
			},
		});
		agent.maybeReconcileCrons();
		agent.maybeReconcileCrons();
		assert.equal(passes, 1);

		now += 5_000;
		if (rejects) first.reject(new Error("reconcile failed"));
		else first.resolve({ ok: false });
		await Promise.resolve();

		now += 59_999;
		agent.maybeReconcileCrons();
		assert.equal(passes, 1);

		now += 1;
		agent.maybeReconcileCrons();
		assert.equal(passes, 2);

		await Promise.resolve();
		now += 60_000;
		agent.maybeReconcileCrons();
		assert.equal(passes, 2);
	} finally {
		Date.now = originalNow;
	}
}

// A forced pass must wait for an already-running startup pass.
{
	const startup = Promise.withResolvers<{ ok: boolean }>();
	const passes: string[] = [];
	const agent = tediDo({
		cronReconcileQueue: Promise.resolve(),
		reconcilePolicyPackCronsNow({ forceUpdate = false } = {}) {
			passes.push(forceUpdate ? "forced" : "startup");
			return forceUpdate ? Promise.resolve({ ok: true }) : startup.promise;
		},
	});
	const first = agent.reconcilePolicyPackCrons();
	const second = agent.reconcilePolicyPackCrons({ forceUpdate: true });
	await Promise.resolve();
	assert.deepEqual(passes, ["startup"]);
	startup.resolve({ ok: true });
	await Promise.all([first, second]);
	assert.deepEqual(passes, ["startup", "forced"]);
}
