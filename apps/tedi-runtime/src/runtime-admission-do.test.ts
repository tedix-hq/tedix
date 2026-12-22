import { Database } from "bun:sqlite";
import { RuntimeAdmission } from "./runtime-admission";
import assert from "node:assert/strict";
import { RuntimeAdmissionDO } from "./runtime-admission-do";
import {
	assertStoredAgentToolDisposition,
	assertStoredTelegramDisposition,
} from "./runtime-admission-codec";

const deliveredChild = {
	run_id: "original-child",
	status: "completed",
	completed_at: 1,
	child_still_running: 0,
	detached: 1,
	finish_delivered_at: 2,
	give_up_delivered_at: 1,
	output_json: "null",
	error_message: null,
};
assertStoredAgentToolDisposition(deliveredChild);
for (const change of [
	{ status: "interrupted" },
	{ child_still_running: 1 },
	{ finish_delivered_at: null },
	{ output_json: null },
	{ detached: undefined },
])
	assert.throws(
		() => assertStoredAgentToolDisposition({ ...deliveredChild, ...change }),
		/unknown external effect receipt/,
	);
const telegramInput = {
	turn: { operationId: "reply", sessionKey: "session" },
	thread: { id: "thread" },
};
const telegramHash = Array.from(
	new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify(telegramInput)),
		),
	),
	(b) => b.toString(16).padStart(2, "0"),
).join("");
const reply = {
	version: 1,
	stage: "completed",
	...telegramInput,
	operation: {
		operationId: "reply",
		kind: "telegram",
		sessionKey: "session",
		requestHash: telegramHash,
		input: telegramInput,
	},
	claim: null,
	chunks: ["actual answer"],
	nextChunk: 1,
	messageIds: ["actual-message-id"],
};
await assertStoredTelegramDisposition("tedix:pi:telegram:reply:reply", reply);
for (const change of [
	{ stage: "uncertain" },
	{ messageIds: [] },
	{ nextChunk: 0 },
	{ error: "unknown send" },
])
	assert.throws(
		() =>
			assertStoredTelegramDisposition("tedix:pi:telegram:reply:reply", {
				...reply,
				...change,
			}),
		/unknown external effect receipt/,
	);

const wireDb = new Database(":memory:");
let wireTransactionDepth = 0;
const wireStorage = {
	sql: {
		exec(q: string, ...v: unknown[]) {
			const rows = wireDb.query(q).all(...(v as never[])) as object[];
			// raw() is the column-value cursor drizzle-orm/durable-sqlite reads.
			const values = rows.map((row) => Object.values(row));
			return {
				toArray: () => rows,
				raw: () =>
					Object.assign(values[Symbol.iterator](), {
						toArray: () => values,
					}),
			};
		},
	},
	transactionSync<T>(fn: () => T): T {
		if (wireTransactionDepth) return fn();
		wireDb.run("BEGIN");
		wireTransactionDepth++;
		try {
			const result = fn();
			wireDb.run("COMMIT");
			return result;
		} catch (error) {
			wireDb.run("ROLLBACK");
			throw error;
		} finally {
			wireTransactionDepth--;
		}
	},
} as unknown as DurableObjectStorage;
const wireOwner = { tediId: "tedi", orgId: "org", objectId: "physical" };
new RuntimeAdmission(wireStorage, wireOwner, () => ({
	owner: wireOwner,
	digest: "a".repeat(64),
	complete: true,
	unknown: 0,
	nonterminal: 0,
})).initialize({
	operationId: "init",
	state: "active",
	evidence: "a".repeat(64),
});
const wireAdmission = new RuntimeAdmissionDO(wireStorage, wireOwner);
const originalInput = { kind: "maintenance", nested: { text: "original" } };
const admitted = (
	await wireAdmission.beginAcceptedTurn({
		runId: "observer",
		sessionKey: "session",
		principalId: "service:maintenance",
		input: originalInput,
		expectedGeneration: 1,
	})
).accepted;
assert.deepEqual(
	await wireAdmission.assertAcceptedTurn({
		runId: "observer",
		input: originalInput,
	}),
	admitted,
);
assert.deepEqual(
	wireAdmission.assertAcceptedTurnSync({
		runId: "observer",
		expected: admitted,
	}),
	admitted,
);
for (const input of [
	{ ...originalInput, nested: { text: "changed" } },
	{ ...originalInput, kind: "telegram" },
	{ ...originalInput, extra: true },
	undefined,
]) {
	await assert.rejects(
		wireAdmission.assertOriginalClaim({ runId: "observer", input }),
	);
	await assert.rejects(
		wireAdmission.assertAcceptedTurn({ runId: "observer", input }),
	);
}
for (const field of [
	"sessionKey",
	"principalId",
	"inputHash",
	"requestHash",
	"generation",
] as const) {
	assert.throws(() =>
		wireAdmission.assertAcceptedTurnSync({
			runId: "observer",
			expected: {
				...admitted,
				[field]: field === "generation" ? 2 : "changed",
			},
		}),
	);
}
const saved = wireDb
	.query(
		"SELECT input FROM runtime_admission_identities WHERE run_id='observer'",
	)
	.all()[0] as { input: string };
wireDb.run(
	"UPDATE runtime_admission_identities SET input=? WHERE run_id='observer'",
	['{"kind":"maintenance","nested":{"text":"mutated"}}'],
);
assert.throws(
	() => wireAdmission.assertAcceptedTurnSync({ runId: "observer" }),
	/input hash mismatch/,
);
wireDb.run(
	"UPDATE runtime_admission_identities SET input=? WHERE run_id='observer'",
	[saved.input],
);
assert.deepEqual(
	await wireAdmission.assertOriginalClaim({
		runId: "observer",
		inputHash: admitted.inputHash,
	}),
	admitted,
);
wireDb.run("DELETE FROM runtime_admission_turns WHERE id='observer'");
assert.throws(
	() => wireAdmission.assertAcceptedTurnSync({ runId: "observer" }),
	/dispatch denied/,
);
