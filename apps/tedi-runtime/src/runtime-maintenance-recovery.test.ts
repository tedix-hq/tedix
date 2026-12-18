import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { constructedTediDo, tediDo } from "../test/tedi-do";
import { AgentTediDO } from "./do";
import { runtimeParentTurns } from "./runtime-parent-turns";
import type { ParentServiceOperation } from "./pi-parent-service-admission";
const operation: ParentServiceOperation = {
	operationId: "maintenance:fixture:1",
	kind: "maintenance",
	requestHash: "fixture",
	input: { taskId: "isolate-brain-digest" },
};
const rows = new Map<string, unknown>();
const effectKey = `tedix:pi:maintenance:effect:${operation.operationId}`;
rows.set(effectKey, { operation, stage: "uncertain" });
rows.set(`memory:maintenance:result:${operation.operationId}`, {
	task: "isolate-brain-digest",
	compiledAt: "2026-01-01T00:00:00Z",
});
let writes = 0;
const host: any = {
	ctx: {
		storage: {
			get: async (k: string) => structuredClone(rows.get(k)),
			put: async (k: string, v: unknown) => {
				rows.set(k, structuredClone(v));
			},
			kv: { get: (k: string) => rows.get(k) },
		},
	},
	parentServiceRunId: (op: ParentServiceOperation) => op.operationId,
	runtimeAdmission: () => ({
		assertOriginalClaim: async () => {},
		assertAcceptedTurn: async () => {},
	}),
	runtimeReceiptHash: async () => "a".repeat(64),
	onCompileBrainDigest: async () => {
		writes++;
	},
};
const receipt = await runtimeParentTurns.runMaintenanceEffects.call(
	host,
	"isolate-brain-digest",
	operation,
);
assert.equal(receipt.status, "acknowledged");
assert.equal(
	writes,
	0,
	"persisted digest completes the original uncertain operation without another inference",
);
rows.set(effectKey, { operation, stage: "uncertain" });
rows.delete(`memory:maintenance:result:${operation.operationId}`);
await runtimeParentTurns.runMaintenanceEffects.call(
	host,
	"isolate-brain-digest",
	operation,
);
assert.equal(
	writes,
	1,
	"missing local effect retries under original admitted run",
);
await runtimeParentTurns.runMaintenanceEffects.call(
	host,
	"isolate-brain-digest",
	operation,
);
assert.equal(
	writes,
	1,
	"effect journal acknowledgment prevents another replay",
);
await assert.rejects(
	runtimeParentTurns.runMaintenanceEffects.call(host, "isolate-brain-digest", {
		...operation,
		requestHash: "changed",
	}),
	/original effect changed/,
);

rows.set(effectKey, { operation, stage: "uncertain" });
const warnings: unknown[] = [];
const originalWarn = console.warn;
console.warn = (entry: unknown) => warnings.push(entry);
try {
	const failed = await runtimeParentTurns.runMaintenanceEffects.call(
		{
			...host,
			async onCompileBrainDigest() {
				throw new Error("Digest compilation failed");
			},
		},
		"isolate-brain-digest",
		operation,
	);
	assert.equal(failed.status, "uncertain");
} finally {
	console.warn = originalWarn;
}
assert.equal(warnings.length, 1);
assert.partialDeepStrictEqual(warnings[0], {
	event: "tedi.runtime.maintenance_effect_failed",
	task: "isolate-brain-digest",
	operationId: operation.operationId,
});

for (const canonical of [false, true]) {
	let resumed = 0;
	let poppyRecovered = 0;
	const maintenance = Promise.withResolvers<boolean>();
	const pending: Promise<unknown>[] = [];
	const agent = tediDo({
		async ensureIdentity() {},
		maintenance: { ensure: () => maintenance.promise },
		poppy: {
			async recover() {
				poppyRecovered++;
			},
		},
		eventOutbox: {
			ensureRedrive: async () => {
				resumed++;
			},
		},
		ctx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
		async nativeTelegram() {
			return null;
		},
	});
	await agent.onStart();
	assert.equal(
		poppyRecovered,
		0,
		"startup returns while maintenance is pending",
	);
	maintenance.resolve(canonical);
	while (pending.length) await Promise.all(pending.splice(0));
	assert.equal(poppyRecovered, 1, "startup recovers Company Agent work");
	assert.equal(
		resumed,
		canonical ? 1 : 0,
		"only the canonical runtime resumes queued evidence",
	);
}

// Unlike the prototype-only probe above, initialize the real Poppy collaborator.
const unconfigured = constructedTediDo();
const db = new Database(":memory:");
try {
	const queries: string[] = [];
	unconfigured.ctx.storage.sql.exec = (query: string) => {
		queries.push(query);
		return { toArray: () => db.query(query).all() };
	};
	unconfigured.ensureIdentity = async () => {};
	unconfigured.maintenance = { ensure: async () => false };
	unconfigured.nativeTelegram = async () => null;
	const pending: Promise<unknown>[] = [];
	unconfigured.ctx.waitUntil = (promise: Promise<unknown>) =>
		pending.push(promise);
	await Reflect.apply(AgentTediDO.prototype.onStart, unconfigured, []);
	while (pending.length) await Promise.all(pending.splice(0));
	assert.deepEqual(queries, [
		"SELECT name FROM sqlite_master WHERE name='poppy_requests'",
	]);
	assert.deepEqual(
		db.query("SELECT name FROM sqlite_master WHERE type='table'").all(),
		[],
		"startup without Company Agent configuration creates no Poppy tables",
	);
} finally {
	db.close();
}
