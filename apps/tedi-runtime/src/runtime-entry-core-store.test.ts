import assert from "node:assert/strict";
import {
	coreQueryDb,
	UNTRACKED_CLOSE_DELAY_MS,
	withCoreStore,
} from "@tedix/db/core-store/scope";
import type { MaintenancePayload } from "./pi-parent-maintenance";
import { tediDo } from "../test/tedi-do";

import runtimeWorker from "./index";

const livenessEnv = {
	GIT_SHA: "fixture-release",
	get CORE_STORE() {
		throw new Error("Liveness accessed the core store");
	},
	get D1_REQUESTS() {
		throw new Error("Liveness accessed the D1 ledger");
	},
} as unknown as Cloudflare.Env;
for (const path of ["/", "/health"]) {
	const response = await runtimeWorker.fetch(
		new Request(`http://tedi-runtime${path}`),
		livenessEnv,
	);
	assert.equal(response.status, 200);
	const body = (await response.json()) as { deployedSha: string };
	assert.equal(body.deployedSha, "fixture-release");
}

// Exercise the real entry methods and scope. Database and provider execution
// remain the DB session's integration check; postgres.js opens lazily here.
const originalSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
	if (args[1] === UNTRACKED_CLOSE_DELAY_MS) args[1] = 0;
	return originalSetTimeout(...args);
}) as typeof setTimeout;

try {
	for (const CORE_STORE of [undefined, "postgres"]) {
		const env = {
			CORE_STORE,
			DB: {} as D1Database,
			CORE_HYPERDRIVE: {
				connectionString: "postgres://127.0.0.1:1/fixture",
			},
		};
		const scheduled: Promise<unknown>[] = [];
		const reads: object[] = [];
		const digest = Promise.withResolvers<void>();
		let digestCompleted = false;
		let keepAliveReleased = false;
		const read = async () => {
			await Promise.resolve();
			const db = coreQueryDb(env);
			reads.push(db);
		};
		const agent = tediDo({
			env,
			state: { tediId: "fixture-tedi", orgId: "fixture-org" },
			ctx: {
				waitUntil: (promise: Promise<unknown>) => scheduled.push(promise),
			},
			ensureIdentity: read,
			keepAlive: async () => () => {
				keepAliveReleased = true;
			},
			retry: (run: () => Promise<void>) => run(),
			maintenance: {
				ensure: async () => true,
				run: async (payload: MaintenancePayload) => {
					if (payload.taskId === "isolate-brain-digest") {
						await digest.promise;
						await read();
						digestCompleted = true;
					} else {
						await read();
					}
				},
			},
			eventOutbox: { ensureRedrive: read },
			nativeTelegram: async () => null,
			poppy: { recover: read },
			hintsFromHeaders: () => ({}),
			subAgent: async () => ({
				historyMessages: async () => {
					await read();
					return [{ id: "fixture-message" }];
				},
			}),
		});

		await agent.onStart();
		while (scheduled.length) await Promise.all(scheduled.splice(0));
		assert.equal(reads.length, 3, "startup and its background work can read");
		{
			assert.equal(
				new Set(reads).size,
				2,
				"recovery has its own scoped client",
			);
			assert.throws(() => coreQueryDb(env), /requires a withCoreStore scope/);
		}
		reads.length = 0;

		// A new tedi's first RPC starts the lifecycle from inside its own scope.
		// Reusing that scope's client behind the start-up gate hangs for 30 s.
		let callerClient: object | undefined;
		await withCoreStore(
			env,
			async () => {
				callerClient = coreQueryDb(env);
				await agent.onStart();
			},
			(promise) => scheduled.push(promise),
		);
		assert.notEqual(
			reads[0],
			callerClient,
			"start-up opens its own client inside a caller's scope",
		);
		while (scheduled.length) await Promise.all(scheduled.splice(0));
		reads.length = 0;

		const response = await agent.onRequest(
			new Request("https://fixture.invalid/get-messages", {
				headers: {
					"X-Tedi-Auth-Subject": "fixture-user",
					"X-Tedi-Auth-TediId": "fixture-tedi",
				},
			}),
		);
		assert.equal(response.status, 200);
		assert.equal(reads.length, 2, "request identity and history can read");
		{
			assert.equal(new Set(reads).size, 1, "request shares one scoped client");
			assert.equal(scheduled.length, 1, "request close uses waitUntil");
			assert.throws(() => coreQueryDb(env), /requires a withCoreStore scope/);
		}
		await Promise.all(scheduled.splice(0));
		const payload: MaintenancePayload = { taskId: "isolate-brain-digest" };
		const dispatch = agent.onParentMaintenance(payload, {
			callback: "onParentMaintenance",
			id: "fixture-digest",
			payload,
		});
		const deadline = originalSetTimeout(() => digest.resolve(), 1_000);
		try {
			await dispatch;
			assert.equal(digestCompleted, false, "dispatch returns before inference");
			assert.equal(
				keepAliveReleased,
				false,
				"pending digest keeps the DO alive",
			);
		} finally {
			clearTimeout(deadline);
			digest.resolve();
			while (scheduled.length) await Promise.all(scheduled.splice(0));
		}
		assert.equal(
			digestCompleted,
			true,
			"background digest can read its core store",
		);
		assert.equal(
			keepAliveReleased,
			true,
			"the digest releases the DO on completion",
		);
	}
} finally {
	globalThis.setTimeout = originalSetTimeout;
}
