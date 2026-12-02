/**
 * The service-binding policy-cron reconciliation route: Worker-edge auth,
 * forwarding to the tedi's DO, and the DO's awaited, serialized reconcile.
 */
import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";

// --- edge: the internal path is never public; the alias forwards ---
{
	const direct = await edgeFetch(
		tediRequest("/__internal/cron/sync", {
			method: "POST",
			serviceBinding: true,
		}),
	);
	assert.equal(direct.response.status, 404);
	assert.equal(direct.forwarded.length, 0);

	const publicCaller = await edgeFetch(
		tediRequest("/api/cron/sync", { method: "POST" }),
	);
	assert.equal(publicCaller.response.status, 403);
	assert.equal(publicCaller.forwarded.length, 0);

	const forwarded = await edgeFetch(
		tediRequest("/api/cron/sync?forceUpdate=true", {
			method: "POST",
			serviceBinding: true,
		}),
	);
	assert.equal(forwarded.response.status, 200);
	assert.deepEqual(forwarded.doNames, [EDGE_TEDI.isolateAgentId]);
	const [toDo] = forwarded.forwarded;
	assert.ok(toDo);
	const toDoUrl = new URL(toDo.url);
	assert.equal(toDoUrl.pathname, "/__internal/cron/sync");
	assert.equal(toDoUrl.searchParams.get("forceUpdate"), "true");
	assert.equal(toDo.method, "POST");
	assert.equal(toDo.headers.get("X-Tedi-Id"), EDGE_TEDI.id);
	assert.equal(toDo.headers.get("X-Tedi-Slug"), EDGE_TEDI.slug);
}

// --- DO route: suppress the implicit reconcile, await one forced pass ---
const cronSync = (search = "") =>
	new Request(`https://do.internal/__internal/cron/sync${search}`, {
		method: "POST",
		headers: {
			"X-Service-Binding": "true",
			"X-Tedi-Id": "tedi-1",
			"X-Tedi-Slug": "acme",
		},
	});

{
	const seen: { doneDuringIdentity?: boolean; options?: unknown } = {};
	const agent = tediDo({
		env: {},
		cronReconcileDone: false,
		async ensureIdentity(hints: { tediId?: string }) {
			assert.equal(hints.tediId, "tedi-1");
			seen.doneDuringIdentity = agent.cronReconcileDone;
		},
		async reconcilePolicyPackCrons(options: unknown) {
			seen.options = options;
			return { ok: true, appliedCount: 1 };
		},
	});
	const response = await agent.onRequest(cronSync("?forceUpdate=true"));
	assert.equal(
		seen.doneDuringIdentity,
		true,
		"identity resolution must not launch a racing implicit reconcile",
	);
	assert.deepEqual(seen.options, { forceUpdate: true });
	assert.deepEqual(await response.json(), {
		success: true,
		cronBootstrap: { ok: true, appliedCount: 1 },
	});
	assert.equal(agent.cronReconcileDone, true);
}

{
	const agent = tediDo({
		env: {},
		cronReconcileDone: false,
		async ensureIdentity() {},
		async reconcilePolicyPackCrons() {
			return { ok: false, errors: ["policy_read:d1 down"] };
		},
	});
	const response = await agent.onRequest(cronSync());
	assert.deepEqual(await response.json(), {
		success: false,
		cronBootstrap: { ok: false, errors: ["policy_read:d1 down"] },
	});
	assert.equal(
		agent.cronReconcileDone,
		false,
		"a failed pass must leave the implicit reconcile armed for retry",
	);
}

{
	const agent = tediDo({
		env: {},
		cronReconcileDone: false,
		async ensureIdentity() {
			throw new Error("identity unavailable");
		},
	});
	await assert.rejects(agent.onRequest(cronSync()), /identity unavailable/);
	assert.equal(agent.cronReconcileDone, false);
}

// --- a failed startup pass retries on the next wake, without parallel passes ---
{
	let passes = 0;
	let finish!: (receipt: { ok: boolean }) => void;
	const agent = tediDo({
		state: { tediId: "tedi-1" },
		cronReconcileDone: false,
		reconcilePolicyPackCrons() {
			passes++;
			return new Promise((resolve) => {
				finish = resolve;
			});
		},
	});
	agent.maybeReconcileCrons();
	agent.maybeReconcileCrons();
	assert.equal(passes, 1);
	finish({ ok: false });
	await Promise.resolve();
	assert.equal(agent.cronReconcileDone, false);
	agent.maybeReconcileCrons();
	assert.equal(passes, 2);
	finish({ ok: true });
	await Promise.resolve();
	agent.maybeReconcileCrons();
	assert.equal(passes, 2);
	assert.equal(agent.cronReconcileDone, true);
}

// --- reconcile passes serialize through one per-DO queue ---
{
	const events: string[] = [];
	let releaseFirst!: () => void;
	const agent = tediDo({
		cronReconcileQueue: Promise.resolve(),
		reconcilePolicyPackCronsNow(options: { forceUpdate?: boolean }) {
			const label = options.forceUpdate ? "forced" : "startup";
			events.push(`start:${label}`);
			if (label === "startup") {
				return new Promise((resolve) => {
					releaseFirst = () => {
						events.push(`end:${label}`);
						resolve({ ok: true });
					};
				});
			}
			events.push(`end:${label}`);
			return Promise.resolve({ ok: true });
		},
	});
	const first = agent.reconcilePolicyPackCrons();
	const second = agent.reconcilePolicyPackCrons({ forceUpdate: true });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(events, ["start:startup"]);
	releaseFirst();
	await Promise.all([first, second]);
	assert.deepEqual(events, [
		"start:startup",
		"end:startup",
		"start:forced",
		"end:forced",
	]);
}

// --- a policy read that fails never resurrects opted-out defaults ---
const policyDb = (first: () => Promise<unknown>) => ({
	prepare: () => ({
		bind: () => ({
			first,
			all: async () => {
				const row = await first();
				return { results: row ? [row] : [], success: true, meta: {} };
			},
		}),
	}),
});

// An empty policy stays idle; a custom cognitive template runs only as configured.
{
	const custom = {
		name: "brain-reflection",
		schedule: "0 9 * * 1",
		message: "Review the team's notes",
	};
	for (const templates of [[], [custom]]) {
		const agent = tediDo({
			env: {
				DB: policyDb(async () => ({
					definition: JSON.stringify({
						cronPolicy: { cronTemplates: templates },
					}),
					runtimeOverrides: null,
				})),
			},
		});
		assert.deepEqual(await agent.loadPolicyPackCronTemplates("tedi-1"), {
			ok: true,
			templates,
		});
	}
}

{
	const failure = new Error("d1 down", {
		cause: new Error("D1_ERROR: database is overloaded: 7429"),
	});
	const agent = tediDo({
		env: {
			DB: policyDb(async () => {
				throw failure;
			}),
		},
	});
	const warnings: unknown[][] = [];
	const errors: unknown[][] = [];
	const originalWarn = console.warn;
	const originalError = console.error;
	console.warn = (...args) => warnings.push(args);
	console.error = (...args) => errors.push(args);
	try {
		const load = await agent.loadPolicyPackCronTemplates("tedi-1");
		assert.equal(load.ok, false);
		assert.deepEqual(load.templates, []);
		assert.match(load.error ?? "", /Failed query:/);
		const governance = await agent.loadTediGovernance("tedi-1");
		assert.equal(governance.budgets.browserBudgetDaily, 0);
		assert.equal(governance.toolPolicy.browser, "always-approve");
		const dbQueryErrors = errors.filter(
			([entry]) =>
				typeof entry === "object" &&
				entry !== null &&
				(entry as { event?: unknown }).event === "db.query.failed",
		);
		const governanceErrors = errors.filter(
			([entry]) => typeof entry === "string",
		);
		assert.equal(dbQueryErrors.length, 2);
		for (const call of dbQueryErrors) {
			assert.partialDeepStrictEqual(call[0], {
				component: "db.query",
				event: "db.query.failed",
				dbCode: "D1_ERROR",
			});
		}
		assert.equal(errors.length, dbQueryErrors.length + governanceErrors.length);
		assert.equal(warnings.length, 1);
		assert.equal(governanceErrors.length, 1);
		assert.equal(
			warnings[0]?.[0],
			"[isolate.cron-reconcile] load templates failed for tedi-1",
		);
		assert.equal(
			governanceErrors[0]?.[0],
			"[isolate.governance] failed to load policy/budgets for tedi-1; using fail-safe defaults",
		);
		for (const call of [warnings[0], governanceErrors[0]]) {
			assert.partialDeepStrictEqual(call?.[1], {
				exception: {
					type: "DrizzleQueryError",
					cause: {
						type: "Error",
						message: "d1 down",
						cause: {
							type: "Error",
							message: "D1_ERROR: database is overloaded: 7429",
						},
					},
				},
			});
		}
	} finally {
		console.warn = originalWarn;
		console.error = originalError;
	}
}

// --- an update mints a fresh schedule id (opts out of cron idempotency) ---
{
	const scheduled: Array<{ callback: string; options: unknown }> = [];
	const cancelled: string[] = [];
	const definition = JSON.stringify({
		cronPolicy: {
			disableCognitiveDefaults: true,
			cronTemplates: [
				{ name: "digest", schedule: "0 9 * * *", message: "new text" },
			],
		},
	});
	const agent = tediDo({
		state: { tediId: "tedi-1", slug: "acme" },
		env: {
			DB: policyDb(async () => ({ definition, runtimeOverrides: null })),
		},
		async listSchedules() {
			return [
				{
					id: "old-id",
					callback: "onCronFire",
					type: "cron",
					cron: "0 9 * * *",
					payload: {
						name: "digest",
						message: "old text",
						source: "template",
					},
				},
			];
		},
		async schedule(
			_expr: string,
			callback: string,
			_payload: unknown,
			options: unknown,
		) {
			scheduled.push({ callback, options });
			return { id: "new-id" };
		},
		async cancelSchedule(id: string) {
			cancelled.push(id);
			return true;
		},
	});
	const receipt = await agent.reconcilePolicyPackCronsNow({});
	assert.equal(receipt.ok, true);
	assert.deepEqual(receipt.actions, [{ op: "update", name: "digest" }]);
	assert.deepEqual(scheduled, [
		{ callback: "onCronFire", options: { idempotent: false } },
	]);
	assert.deepEqual(cancelled, ["old-id"]);
}

console.log("cron-sync-route OK");
