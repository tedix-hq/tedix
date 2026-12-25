import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import { chatTurnProbe } from "../test/tedi-do";

const answer = {
	async facetTurn(input: { onDelta: (text: string) => void }) {
		input.onDelta("the answer");
		return { assistantText: "the answer" };
	},
};

{
	// A failed assistant append must neither lose the answer nor log private text.
	const probe = chatTurnProbe(answer);
	probe.agent.sessionHarness.appendTurn = async (
		_sessionKey: string,
		turn: { role: string },
	) => {
		if (turn.role === "assistant") {
			throw new Error("private-transcript-detail", {
				cause: new TypeError("private-session-detail"),
			});
		}
		return true;
	};
	const logged: unknown[][] = [];
	const originalError = console.error;
	try {
		console.error = (...values) => logged.push(values);
		const { frames } = await probe.run({ text: "question" });
		const done = frames.at(-1);
		assert.equal(done?.kind, "done");
		assert.equal(done?.text, "the answer");
		assert.equal(done?.sessionKey, "main");
		assert.ok(!frames.some((frame) => frame.kind === "error"));
	} finally {
		console.error = originalError;
	}
	assert.deepEqual(logged, [
		[
			{
				event: "chat_stream.append_turn_failed",
				exception: { type: "Error", cause: { type: "TypeError" } },
			},
		],
	]);
}

{
	// A post-done failure must not send an error to the client.
	const probe = chatTurnProbe({
		...answer,
		fields: {
			enqueueCompaction() {
				throw new Error("compaction unavailable");
			},
		},
	});
	const { frames } = await probe.run({ text: "question" });
	assert.equal(frames.at(-1)?.kind, "done");
	assert.ok(!frames.some((frame) => frame.kind === "error"));
}

{
	const probe = chatTurnProbe({
		async facetTurn() {
			return {
				assistantText: "",
				turnError:
					"Model turn failed: Inference blocked by billing policy: tedi_monthly_credit_cap_reached",
			};
		},
	});
	const { frames } = await probe.run({ text: "question" });
	const terminal = frames.at(-1) as { kind: string; message: string };
	assert.equal(terminal.kind, "error");
	assert.match(terminal.message, /monthly credit cap/i);
}

{
	// The pump must wait for the ledger enqueue and key both rows for redelivery.
	const accepted: string[] = [];
	const probe = chatTurnProbe({
		...answer,
		fields: {
			async queue(callback: string) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				accepted.push(callback);
				return "queued";
			},
		},
	});
	const { frames } = await probe.run({
		text: "question",
		clientRequestId: "req-9",
	});
	assert.equal(frames.at(-1)?.kind, "done");
	assert.deepEqual(accepted, ["onLedgerMirror"]);
	assert.deepEqual(
		probe.appended.map((entry) => entry.key),
		[
			deriveIdempotencyKey("tedi-1:chat:req-9", "user"),
			deriveIdempotencyKey("tedi-1:chat:req-9", "assistant"),
		],
	);
}
